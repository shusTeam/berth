//go:build berth_sandbox

package sandbox

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"berth/internal/config"
	"berth/internal/safety"

	toml "github.com/pelletier/go-toml/v2"
	gopsnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
)

type fixtureState struct {
	Generated     bool  `json:"generated"`
	GitAvailable  bool  `json:"git_available"`
	ServicePort   int   `json:"service_port"`
	WildPort      int   `json:"wild_port"`
	WildPID       int   `json:"wild_pid"`
	WildCreateMS  int64 `json:"wild_create_ms"`
	SSHProdPort   int   `json:"ssh_prod_port,omitempty"`
	SSHTargetPort int   `json:"ssh_target_port,omitempty"`
}

func fixtureStatePath(p Paths) string {
	return filepath.Join(p.StateDir, "fixtures.json")
}

func loadFixtureState(p Paths) (fixtureState, error) {
	var st fixtureState
	if err := safety.ReadJSON(fixtureStatePath(p), &st); err != nil {
		if os.IsNotExist(err) {
			return fixtureState{}, nil
		}
		return fixtureState{}, err
	}
	return st, nil
}

func saveFixtureState(p Paths, st fixtureState) error {
	return safety.WriteJSONAtomic(fixtureStatePath(p), st)
}

func ensureFixtures(p Paths, envStore *envStore) error {
	st, err := loadFixtureState(p)
	if err != nil {
		return err
	}
	if err := ensurePlacementFixtures(p, envStore); err != nil {
		logLine(p, "生成放置迁移夹具失败: %v", err)
	}
	if err := ensureFastScanFixture(p.DataDir); err != nil {
		return err
	}
	if st.ServicePort == 0 {
		st.ServicePort, err = findFreePort(28111, nil)
		if err != nil {
			return err
		}
	}
	if st.WildPort == 0 {
		st.WildPort, err = findFreePort(28112, map[int]bool{st.ServicePort: true})
		if err != nil {
			return err
		}
	}
	if !st.Generated {
		empty, err := dirEmpty(p.ProjectsRoot)
		if err != nil {
			return err
		}
		if empty {
			gitOK := generateFixtures(p, st.ServicePort)
			st.Generated = true
			st.GitAvailable = gitOK
		} else {
			st.Generated = true
			logLine(p, "sandbox-projects 非空，跳过首次夹具生成")
		}
		if err := saveFixtureState(p, st); err != nil {
			return err
		}
	}
	if err := ensureSandboxSSH(p, &st); err != nil {
		logLine(p, "启动沙箱回环 SSH 服务失败: %v", err)
	}
	return ensureWildFixture(p, &st)
}

// ensurePlacementFixtures 在沙箱机械盘根下生成一个值得迁移的运行时目录，
// 并把对应环境变量写入注入的 EnvStore，使 placement audit 一定能扫出
// “高频运行时位于机械盘”的迁移场景（不依赖宿主机真实环境）。
func ensurePlacementFixtures(p Paths, envStore *envStore) error {
	if envStore == nil {
		return nil
	}
	uvDir := filepath.Join(p.HDDRoot, "uv-tools")
	if err := os.MkdirAll(filepath.Join(uvDir, "bin"), 0o700); err != nil {
		return err
	}
	marker := filepath.Join(uvDir, "bin", "uvx.exe")
	if _, err := os.Stat(marker); os.IsNotExist(err) {
		if err := os.WriteFile(marker, []byte("sandbox fixture\n"), 0o600); err != nil {
			return err
		}
	}
	cargoDir := filepath.Join(p.HDDRoot, "cargo-home")
	if err := os.MkdirAll(filepath.Join(cargoDir, "registry"), 0o700); err != nil {
		return err
	}
	if cur, ok, _ := envStore.GetUser("UV_TOOL_DIR"); !ok || cur == "" {
		if err := envStore.SetUser("UV_TOOL_DIR", uvDir); err != nil {
			return err
		}
	}
	if cur, ok, _ := envStore.GetUser("CARGO_HOME"); !ok || cur == "" {
		if err := envStore.SetUser("CARGO_HOME", cargoDir); err != nil {
			return err
		}
	}
	return nil
}

func dirEmpty(dir string) (bool, error) {
	entries, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return len(entries) == 0, nil
}

func ensureFastScanFixture(dataDir string) error {
	root, err := os.OpenRoot(dataDir)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := root.MkdirAll(filepath.Join("sandbox-fast-scan", "nested"), 0o700); err != nil {
		return err
	}
	for _, fixture := range []struct {
		path string
		data []byte
	}{
		{filepath.Join("sandbox-fast-scan", "nested", "sample.txt"), bytes.Repeat([]byte("berth scan\n"), 1024)},
		{filepath.Join("sandbox-fast-scan", "locked.txt"), []byte("berth lock fixture\n")},
	} {
		file, err := root.OpenFile(fixture.path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if os.IsExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		_, err = file.Write(fixture.data)
		closeErr := file.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}

func findFreePort(start int, exclude map[int]bool) (int, error) {
	for port := start; port <= 39999; port++ {
		if exclude != nil && exclude[port] {
			continue
		}
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err == nil {
			_ = ln.Close()
			return port, nil
		}
	}
	return 0, fmt.Errorf("沙箱找不到可用夹具端口")
}

func generateFixtures(p Paths, servicePort int) bool {
	gitOK := true
	if _, err := exec.LookPath("git"); err != nil {
		gitOK = false
		logLine(p, "未找到 git，跳过 clean-app、dirty-app、unpushed-app 三个 Git 夹具")
	}
	cliExe, err := fixtureCLIExecutable()
	if err != nil {
		logLine(p, "未找到 berth-sandbox.com，plain-app 服务夹具无法启动: %v", err)
		cliExe = "berth-sandbox.com"
	}
	if gitOK {
		if err := generateGitFixtures(p); err != nil {
			logLine(p, "生成 Git 夹具失败: %v", err)
		}
	}
	plainDir := filepath.Join(p.ProjectsRoot, "plain-app")
	_ = os.MkdirAll(filepath.Join(plainDir, "dist"), 0o700)
	_ = os.WriteFile(filepath.Join(plainDir, "package.json"), []byte("{\n  \"name\": \"plain-app\",\n  \"private\": true,\n  \"scripts\": {\n    \"dev\": \"berth sandbox fixture\"\n  }\n}\n"), 0o600)
	_ = os.WriteFile(filepath.Join(plainDir, "dist", "sandbox-bundle.js"), bytes.Repeat([]byte("/* berth sandbox dist */\n"), 170), 0o600)
	cmd := fixtureServiceCommand(cliExe, servicePort)
	pf := config.ProjectFile{
		Schema: 1, ID: "plain-app", Name: "plain-app", LocalPath: plainDir, Kind: "node",
		Services: map[string]config.ServiceSpec{
			"dev": {
				Command: cmd, Port: servicePort, FixedPort: true, ShutdownTimeout: 1,
			},
		},
		Gate: config.ProjectGateSpec{
			PreviewURL:        fmt.Sprintf("http://127.0.0.1:%d/", servicePort),
			FixedPorts:        []int{servicePort},
			DisallowPortDrift: true,
			BoundContainers: []config.BoundContainerSpec{
				{Name: "sandbox-postgres", Role: "database", Port: 25432, Protected: true},
			},
		},
	}
	if err := writeFixtureProject(p, pf); err != nil {
		logLine(p, "写入 plain-app 项目配置失败: %v", err)
	}
	return gitOK
}

func generateGitFixtures(p Paths) error {
	remotes := filepath.Join(p.DataDir, "sandbox-remotes")
	if err := os.MkdirAll(remotes, 0o700); err != nil {
		return err
	}
	for _, spec := range []struct {
		id       string
		withPush bool
		dirty    bool
		unpushed bool
	}{
		{id: "clean-app", withPush: true},
		{id: "dirty-app", dirty: true},
		{id: "unpushed-app", withPush: true, unpushed: true},
	} {
		dir := filepath.Join(p.ProjectsRoot, spec.id)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		if err := gitRun(dir, "init"); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# "+spec.id+"\n"), 0o600); err != nil {
			return err
		}
		if err := gitCommitAll(dir, "initial fixture"); err != nil {
			return err
		}
		remoteURL := ""
		if spec.withPush {
			bare := filepath.Join(remotes, spec.id+".git")
			if err := gitRun(remotes, "init", "--bare", bare); err != nil {
				return err
			}
			if err := gitRun(dir, "remote", "add", "origin", bare); err != nil {
				return err
			}
			branch, err := gitOutput(dir, "rev-parse", "--abbrev-ref", "HEAD")
			if err != nil {
				return err
			}
			if err := gitRun(dir, "push", "-u", "origin", strings.TrimSpace(branch)); err != nil {
				return err
			}
			remoteURL = bare
		}
		if spec.unpushed {
			if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# "+spec.id+"\n\nunpushed fixture change\n"), 0o600); err != nil {
				return err
			}
			if err := gitCommitAll(dir, "unpushed fixture commit"); err != nil {
				return err
			}
		}
		if spec.dirty {
			if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# "+spec.id+"\n\ndirty fixture change\n"), 0o600); err != nil {
				return err
			}
		}
		pf := config.ProjectFile{Schema: 1, ID: spec.id, Name: spec.id, RemoteURL: remoteURL, LocalPath: dir, Kind: "git"}
		if err := writeFixtureProject(p, pf); err != nil {
			return err
		}
	}
	return nil
}

func writeFixtureProject(p Paths, pf config.ProjectFile) error {
	raw, err := toml.Marshal(pf)
	if err != nil {
		return err
	}
	return safety.WriteFileAtomic(filepath.Join(p.DataDir, "managed", "projects", pf.ID+".toml"), raw, 0o600)
}

func gitCommitAll(dir, message string) error {
	if err := gitRun(dir, "add", "."); err != nil {
		return err
	}
	return gitRun(dir, "-c", "user.name=Berth Sandbox", "-c", "user.email=berth-sandbox@example.invalid", "commit", "-m", message)
}

func gitRun(dir string, args ...string) error {
	_, err := gitOutput(dir, args...)
	return err
}

func gitOutput(dir string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = safety.CleanGitEnv()
	safety.HideChildWindow(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("git %s: %w (%s)", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
}

func fixtureCLIExecutable() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if runtime.GOOS != "windows" {
		return exe, nil
	}
	if strings.EqualFold(filepath.Base(exe), "berth-sandbox.com") {
		return exe, nil
	}
	candidate := filepath.Join(filepath.Dir(exe), "berth-sandbox.com")
	if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
		return candidate, nil
	}
	return "", fmt.Errorf("缺少 %s", candidate)
}

func fixtureServiceCommand(exe string, port int) string {
	if runtime.GOOS == "windows" {
		return "& " + psQuote(exe) + " __fixture-serve " + fmt.Sprintf("%d", port)
	}
	return shellQuote(exe) + " __fixture-serve " + fmt.Sprintf("%d", port)
}

func psQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// fixtureCLIExecutableFn 解析夹具服务可执行文件；测试可覆盖为测试二进制自身。
var fixtureCLIExecutableFn = fixtureCLIExecutable

func ensureWildFixture(p Paths, st *fixtureState) error {
	if st.WildPID > 0 && st.WildCreateMS > 0 && processMatches(st.WildPID, st.WildCreateMS) {
		if err := registerFixtureProcess(int32(st.WildPID)); err != nil {
			return err
		}
		return nil
	}
	cliExe, err := fixtureCLIExecutableFn()
	if err != nil {
		return err
	}
	cwd := filepath.Join(p.ProjectsRoot, "plain-app")
	if info, err := os.Stat(cwd); err != nil || !info.IsDir() {
		cwd = p.HomeDir
	}
	if occ := firstListenerPID(st.WildPort); occ > 0 {
		switch {
		case isRegisteredFixturePID(occ) || hasRegisteredFixtureAncestor(occ):
			ct, err := processCreateTimeMS(occ)
			if err != nil || ct <= 0 {
				if err == nil {
					err = fmt.Errorf("夹具进程 PID %d 创建时间无效: %d", occ, ct)
				}
				return err
			}
			if err := registerFixtureProcess(occ); err != nil {
				return err
			}
			st.WildPID = int(occ)
			st.WildCreateMS = ct
			return saveFixtureState(p, *st)
		case !hasAncestor(occ, int32(os.Getpid())):
			return fmt.Errorf("野进程夹具端口 %d 被白名单外进程 PID %d 占用，已拒绝覆盖登记；请先核实占用者", st.WildPort, occ)
		default:
			next, ferr := findFreePort(st.WildPort+1, map[int]bool{st.ServicePort: true})
			if ferr != nil {
				return fmt.Errorf("野进程夹具端口 %d 被守护进程后代 PID %d 占用，且找不到替代端口: %w", st.WildPort, occ, ferr)
			}
			st.WildPort = next
		}
	}
	lockPath := filepath.Join(p.DataDir, "sandbox-fast-scan", "locked.txt")
	pid, err := startVerifiedFixture(cliExe, cwd, st.WildPort, lockPath)
	if err != nil {
		next, portErr := findFreePort(st.WildPort+1, map[int]bool{st.ServicePort: true})
		if portErr != nil {
			return err
		}
		st.WildPort = next
		pid, err = startVerifiedFixture(cliExe, cwd, st.WildPort, lockPath)
		if err != nil {
			return err
		}
	}
	createMS, err := processCreateTimeMS(int32(pid))
	if err != nil || createMS <= 0 {
		killFixtureProcess(int32(pid))
		if err == nil {
			err = fmt.Errorf("夹具进程 PID %d 创建时间无效: %d", pid, createMS)
		}
		return err
	}
	if err := registerFixtureProcess(int32(pid)); err != nil {
		killFixtureProcess(int32(pid))
		return err
	}
	st.WildPID = pid
	st.WildCreateMS = createMS
	return saveFixtureState(p, *st)
}

// startVerifiedFixture 拉起野进程夹具并确认它确实在目标端口监听；只有监听核对通过才返回 PID，
// 否则结束残留进程并报错，避免把已退出或未占住端口的进程登记进 fixtures.json。
func startVerifiedFixture(exe, cwd string, port int, lockPath string) (int, error) {
	pid, err := startFixtureProcess(exe, cwd, port, lockPath)
	if err != nil {
		return 0, err
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		alive := processMatches(pid, 0)
		listener := firstListenerPID(port)
		if listener == int32(pid) {
			return pid, nil
		}
		if listener > 0 && listener != int32(pid) {
			killFixtureProcess(int32(pid))
			return 0, fmt.Errorf("野进程夹具端口 %d 已被进程 PID %d 占用，新拉起的夹具无法接管", port, listener)
		}
		if !alive {
			return 0, fmt.Errorf("野进程夹具 PID %d 启动后未存活，未能监听端口 %d", pid, port)
		}
		time.Sleep(50 * time.Millisecond)
	}
	killFixtureProcess(int32(pid))
	return 0, fmt.Errorf("野进程夹具 PID %d 在 5 秒内未能监听端口 %d", pid, port)
}

func killFixtureProcess(pid int32) {
	if proc, err := process.NewProcess(pid); err == nil {
		_ = proc.Kill()
	}
}

// firstListenerPID 返回在指定端口处于 LISTEN 状态的第一个进程 PID，无监听返回 0。
func firstListenerPID(port int) int32 {
	if port <= 0 {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conns, err := gopsnet.ConnectionsWithContext(ctx, "tcp")
	if err != nil {
		return 0
	}
	for _, c := range conns {
		if c.Status == "LISTEN" && int(c.Laddr.Port) == port && c.Pid > 0 {
			return c.Pid
		}
	}
	return 0
}

func processMatches(pid int, createMS int64) bool {
	if pid <= 0 {
		return false
	}
	p, err := process.NewProcess(int32(pid))
	if err != nil {
		return false
	}
	running, err := p.IsRunning()
	if err != nil || !running {
		return false
	}
	if createMS <= 0 {
		return true
	}
	ct, err := processCreateTimeMS(int32(pid))
	return err == nil && ct > 0 && absDiffMS(ct, createMS) <= 1000
}

var processCreateTimeMSFn = func(pid int32) (int64, error) {
	p, err := process.NewProcess(pid)
	if err != nil {
		return 0, err
	}
	return p.CreateTime()
}

func processCreateTimeMS(pid int32) (int64, error) {
	return processCreateTimeMSFn(pid)
}
