//go:build berth_sandbox

package sandbox

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/shirou/gopsutil/v4/process"
)

// TestMain 让测试二进制自身兼任夹具进程：__fixture-serve 直接监听，
// __fixture-orphan-listener 拉起一个 detached 夹具后立即退出，用于制造父链断裂的“白名单外”监听进程。
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "__fixture-serve" {
		os.Exit(FixtureServeMain(os.Args[2:], os.Stdout, os.Stderr))
	}
	if len(os.Args) > 1 && os.Args[1] == "__fixture-orphan-listener" {
		if len(os.Args) != 3 {
			os.Exit(2)
		}
		port, err := strconv.Atoi(os.Args[2])
		if err != nil {
			os.Exit(2)
		}
		exe, err := os.Executable()
		if err != nil {
			os.Exit(2)
		}
		pid, err := startFixtureProcess(exe, os.TempDir(), port, "")
		if err != nil {
			os.Exit(1)
		}
		fmt.Println(pid)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func useTestBinaryAsFixtureCLI(t *testing.T) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	orig := fixtureCLIExecutableFn
	fixtureCLIExecutableFn = func() (string, error) { return exe, nil }
	t.Cleanup(func() { fixtureCLIExecutableFn = orig })
}

func testSandboxPaths(t *testing.T) Paths {
	t.Helper()
	dataDir := t.TempDir()
	home := filepath.Join(dataDir, "sandbox-home")
	p := Paths{
		DataDir:      dataDir,
		HomeDir:      home,
		StateDir:     filepath.Join(dataDir, "sandbox-state"),
		ProjectsRoot: filepath.Join(dataDir, "sandbox-projects"),
	}
	for _, dir := range []string{p.StateDir, p.ProjectsRoot, home} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return p
}

func freeTestPort(t *testing.T, start int) int {
	t.Helper()
	port, err := findFreePort(start, nil)
	if err != nil {
		t.Fatal(err)
	}
	return port
}

func waitPortFree(port int, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if firstListenerPID(port) == 0 {
			return true
		}
		time.Sleep(50 * time.Millisecond)
	}
	return false
}

func killAndWait(t *testing.T, pid int32) {
	t.Helper()
	if proc, err := process.NewProcess(pid); err == nil {
		_ = proc.Kill()
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if !processMatches(int(pid), 0) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestEnsureWildFixtureKeepsLiveRegisteredPID(t *testing.T) {
	useTestBinaryAsFixtureCLI(t)
	p := testSandboxPaths(t)
	port := freeTestPort(t, 32101)
	exe, _ := os.Executable()
	pid, err := startVerifiedFixture(exe, p.HomeDir, port, "")
	if err != nil {
		t.Fatalf("startVerifiedFixture: %v", err)
	}
	t.Cleanup(func() { killAndWait(t, int32(pid)) })
	ct, err := processCreateTimeMS(int32(pid))
	if err != nil {
		t.Fatal(err)
	}
	st := fixtureState{Generated: true, ServicePort: freeTestPort(t, 33101), WildPort: port, WildPID: pid, WildCreateMS: ct}
	if err := saveFixtureState(p, st); err != nil {
		t.Fatal(err)
	}
	if err := ensureWildFixture(p, &st); err != nil {
		t.Fatal(err)
	}
	if st.WildPID != pid {
		t.Fatalf("存活且创建时间匹配的登记 PID 不应被替换: got %d want %d", st.WildPID, pid)
	}
	reloaded, err := loadFixtureState(p)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.WildPID != pid || reloaded.WildCreateMS != ct {
		t.Fatalf("fixtures.json 不应被重写: %+v", reloaded)
	}
}

func TestEnsureWildFixtureReplacesDeadPIDWithVerifiedListener(t *testing.T) {
	useTestBinaryAsFixtureCLI(t)
	p := testSandboxPaths(t)
	t.Setenv("BERTH_DATA_DIR", p.DataDir)
	if err := ensureFastScanFixture(p.DataDir); err != nil {
		t.Fatal(err)
	}
	port := freeTestPort(t, 34101)
	// 用一个真实存在过但已退出的 PID，模拟 fixtures.json 中的陈旧登记
	probe, err := startVerifiedFixture(mustExe(t), p.HomeDir, freeTestPort(t, 35101), "")
	if err != nil {
		t.Fatal(err)
	}
	killAndWait(t, int32(probe))
	st := fixtureState{Generated: true, ServicePort: freeTestPort(t, 36101), WildPort: port, WildPID: probe, WildCreateMS: 1}
	if err := saveFixtureState(p, st); err != nil {
		t.Fatal(err)
	}
	if err := ensureWildFixture(p, &st); err != nil {
		t.Fatal(err)
	}
	if st.WildPID == probe || st.WildPID <= 0 {
		t.Fatalf("陈旧 PID 应被替换为新的存活夹具: %+v", st)
	}
	t.Cleanup(func() { killAndWait(t, int32(st.WildPID)) })
	if !processMatches(st.WildPID, st.WildCreateMS) {
		t.Fatalf("新登记 PID %d 应存活且创建时间匹配", st.WildPID)
	}
	if got := firstListenerPID(port); got != int32(st.WildPID) {
		t.Fatalf("端口 %d 的监听者应为新夹具 PID %d，实际 %d", port, st.WildPID, got)
	}
	reloaded, err := loadFixtureState(p)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.WildPID != st.WildPID {
		t.Fatalf("fixtures.json 应登记核实监听成功的新 PID: %+v", reloaded)
	}
}

func TestEnsureWildFixtureRejectsForeignPortOccupant(t *testing.T) {
	useTestBinaryAsFixtureCLI(t)
	p := testSandboxPaths(t)
	port := freeTestPort(t, 37101)
	exe := mustExe(t)
	// 通过中间进程拉起 detached 监听者；中间进程退出后父链断裂，监听者不再是测试进程的后代。
	cmd := exec.Command(exe, "__fixture-orphan-listener", strconv.Itoa(port))
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("orphan listener spawn: %v", err)
	}
	orphanPID, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil || orphanPID <= 0 {
		t.Fatalf("orphan pid parse: %q err=%v", out, err)
	}
	t.Cleanup(func() { killAndWait(t, int32(orphanPID)) })
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && firstListenerPID(port) != int32(orphanPID) {
		time.Sleep(50 * time.Millisecond)
	}
	if firstListenerPID(port) != int32(orphanPID) {
		t.Fatalf("孤儿监听者未能在端口 %d 就绪", port)
	}
	if hasAncestor(int32(orphanPID), int32(os.Getpid())) {
		t.Skip("孤儿进程父链未断裂，无法构造白名单外占用场景")
	}
	st := fixtureState{Generated: true, ServicePort: freeTestPort(t, 38101), WildPort: port, WildPID: 99999999, WildCreateMS: 1}
	if err := saveFixtureState(p, st); err != nil {
		t.Fatal(err)
	}
	err = ensureWildFixture(p, &st)
	if err == nil || !strings.Contains(err.Error(), "白名单外") {
		t.Fatalf("端口被白名单外进程占用应报错，got %v", err)
	}
	reloaded, err := loadFixtureState(p)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.WildPID != 99999999 {
		t.Fatalf("报错路径不得改写 fixtures.json 中的 PID: %+v", reloaded)
	}
	if firstListenerPID(port) != int32(orphanPID) {
		t.Fatal("报错不得影响原占用进程")
	}
}

func mustExe(t *testing.T) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return exe
}

// spawnOrphanListener 经中间进程拉起 detached 监听者并等它就绪；中间进程退出后监听者父链断裂。
func spawnOrphanListener(t *testing.T, exe string, port int) int32 {
	t.Helper()
	cmd := exec.Command(exe, "__fixture-orphan-listener", strconv.Itoa(port))
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("orphan listener spawn: %v", err)
	}
	orphanPID, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil || orphanPID <= 0 {
		t.Fatalf("orphan pid parse: %q err=%v", out, err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && firstListenerPID(port) != int32(orphanPID) {
		time.Sleep(50 * time.Millisecond)
	}
	if firstListenerPID(port) != int32(orphanPID) {
		t.Fatalf("孤儿监听者未能在端口 %d 就绪", port)
	}
	return int32(orphanPID)
}
