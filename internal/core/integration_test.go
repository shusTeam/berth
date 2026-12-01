package core

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"berth/internal/actionrun"
	"berth/internal/cli"
	"berth/internal/ipc"
	"berth/internal/safety"
	"berth/internal/supervisor"
	bsync "berth/internal/sync"

	gopsnet "github.com/shirou/gopsutil/v4/net"
)

func TestFullIPCSyncSkillsAndSupervisorLifecycle(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	fakeHome := t.TempDir()
	fakeBin := filepath.Join(t.TempDir(), "bin")
	_ = os.MkdirAll(fakeBin, 0o755)
	safety.SetTestTrashSink(filepath.Join(t.TempDir(), "trash-sink"))
	defer safety.SetTestTrashSink("")

	secretStore := bsync.NewMemorySecretStore()
	eng, err := NewEngine(EngineOptions{
		DataDir:     dataDir,
		HomeDir:     fakeHome,
		BinDir:      fakeBin,
		SecretStore: secretStore,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()

	if err := eng.StartIPC(); err != nil {
		t.Fatalf("StartIPC failed: %v", err)
	}

	// 1. IPC 错误令牌拒绝 (ExitBlocked)
	badClient := ipc.NewClientWithToken(dataDir, "wrong-token")
	if _, _, err := badClient.Call(ctx, "ping", nil); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected wrong IPC token to return ExitBlocked, got %v", err)
	}

	// 2. 有效 IPC 客户端调用并生成本地 OTel Trace JSON
	goodClient, err := ipc.NewClient(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	_, traceID, err := goodClient.Call(ctx, "ping", nil)
	if err != nil || traceID == "" {
		t.Fatalf("expected ping ok with traceID, got trace=%q err=%v", traceID, err)
	}
	if _, err := os.Stat(eng.Telemetry.TraceFilePath(traceID)); err != nil {
		t.Fatalf("expected OTLP trace JSON written at %s: %v", eng.Telemetry.TraceFilePath(traceID), err)
	}

	// 3. 手动技能注入（ego 模式）与冲突拦截、卸载
	conflictDir := filepath.Join(fakeHome, ".codex", "skills", "berth")
	_ = os.MkdirAll(conflictDir, 0o755)
	_ = os.WriteFile(filepath.Join(conflictDir, "custom.txt"), []byte("user"), 0o644)
	if _, _, err := goodClient.Call(ctx, "skills.inject", map[string]any{
		"targets": []string{"codex"},
		"confirm": safety.ConfirmToken{Confirmed: true},
	}); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected non-Berth directory conflict to return ExitBlocked, got %v", err)
	}

	if _, _, err := goodClient.Call(ctx, "skills.inject", map[string]any{
		"targets": []string{"agents", "claude"},
		"confirm": safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatalf("skills.inject failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(fakeHome, ".agents", "skills", "berth", "SKILL.md")); err != nil {
		t.Fatalf("expected injected SKILL.md via junction/symlink: %v", err)
	}
	stAfterInject, err := eng.Skills.Status()
	if err != nil || stAfterInject.Targets[0].State != "injected" {
		t.Fatalf("expected agents target state=injected, got %+v err=%v", stAfterInject.Targets, err)
	}
	if _, _, err := goodClient.Call(ctx, "skills.eject", map[string]any{
		"targets": []string{"agents"},
		"confirm": safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatalf("skills.eject failed: %v", err)
	}
	stAfterEject, _ := eng.Skills.Status()
	if stAfterEject.Targets[0].State != "not_injected" {
		t.Fatalf("expected agents target state=not_injected after eject, got %+v", stAfterEject.Targets)
	}

	// 4. 导入受控测试项目并验证嵌入式 process-compose 启停
	demoProjDir := filepath.Join(t.TempDir(), "demo-service")
	_ = os.MkdirAll(demoProjDir, 0o755)
	sleepCmd := "Start-Sleep -Seconds 30"
	if runtime.GOOS != "windows" {
		sleepCmd = "sleep 30"
	}
	projTOML := `schema = 1
id = "demo-svc"
name = "Demo Service"
remote_url = "https://github.com/shusfun/demo-svc"
local_path = ` + `"` + strings.ReplaceAll(demoProjDir, `\`, `\\`) + `"` + `

[services.worker]
command = ` + `"` + sleepCmd + `"` + `
shutdown_timeout = 2

[services.worker.env]
NORMAL_FLAG = "enabled"
API_SECRET_TOKEN = "never-sync-me"
`
	if _, _, err := goodClient.Call(ctx, "projects.import", map[string]any{
		"layer":    "project",
		"raw_toml": projTOML,
		"confirm":  safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatalf("projects.import failed: %v", err)
	}

	if _, _, err := goodClient.Call(ctx, "service.start", map[string]any{
		"project_id": "demo-svc",
		"confirm":    safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatalf("service.start failed: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	started := false
	for time.Now().Before(deadline) {
		rt, _ := eng.Supervisor.RuntimeOverview(ctx)
		if rt.RunningCount > 0 {
			started = true
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if !started {
		t.Fatal("expected embedded process-compose worker to reach Running state")
	}
	if _, _, err := goodClient.Call(ctx, "service.stop_project", map[string]any{
		"project_id": "demo-svc",
		"confirm":    safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatalf("service.stop_project failed: %v", err)
	}

	// 5. 本地裸 Git 仓 sync init + push（验证剥离 local_path 与敏感 env）
	bareRepo := filepath.Join(t.TempDir(), "berth-state.git")
	initCmd := exec.Command("git", "init", "--bare", bareRepo)
	initCmd.Env = safety.CleanGitEnv()
	if out, err := initCmd.CombinedOutput(); err != nil {
		t.Fatalf("git init --bare failed: %v (%s)", err, string(out))
	}
	if _, _, err := goodClient.Call(ctx, "sync.init", map[string]any{
		"remote":  bareRepo,
		"confirm": safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatalf("sync.init failed: %v", err)
	}
	previewRaw, _, err := goodClient.Call(ctx, "sync.preview", map[string]any{"direction": "push"})
	if err != nil {
		t.Fatalf("sync preview: %v", err)
	}
	var preview bsync.SyncPreview
	if err := json.Unmarshal(previewRaw, &preview); err != nil || preview.Digest == "" || len(preview.Changes) == 0 {
		t.Fatalf("invalid sync preview: %+v (%v)", preview, err)
	}
	awaitSync := func(method, digest, expected string) {
		t.Helper()
		raw, _, err := goodClient.Call(ctx, method, map[string]any{"digest": digest, "confirm": safety.ConfirmToken{Confirmed: true}})
		var run actionrun.Run
		if err != nil || json.Unmarshal(raw, &run) != nil || run.ID == "" {
			t.Fatalf("%s did not return a task: %s (%v)", method, raw, err)
		}
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			raw, _, err = goodClient.Call(ctx, "project.action.get", map[string]any{"run_id": run.ID})
			if err != nil || json.Unmarshal(raw, &run) != nil {
				t.Fatalf("could not read sync task: %s (%v)", raw, err)
			}
			if run.Status != "running" {
				if run.Status != expected {
					t.Fatalf("%s finished as %s, want %s: %s", method, run.Status, expected, run.Error)
				}
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("%s did not finish", method)
	}
	awaitSync("sync.push", "stale", "failed")
	if _, _, err := goodClient.Call(ctx, "sync.push", map[string]any{"digest": preview.Digest}); err == nil {
		t.Fatal("sync job accepted a request without confirmation")
	}
	awaitSync("sync.push", preview.Digest, "succeeded")
	syncedTOMLBytes, err := os.ReadFile(filepath.Join(dataDir, "sync", "projects", "demo-svc.toml"))
	if err != nil {
		t.Fatalf("expected exported portable project TOML: %v", err)
	}
	syncedTOML := string(syncedTOMLBytes)
	if strings.Contains(syncedTOML, "demo-service") || strings.Contains(syncedTOML, "never-sync-me") {
		t.Fatalf("sync exported machine local_path or secret env: %s", syncedTOML)
	}

	clone := filepath.Join(t.TempDir(), "second-device")
	git := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = safety.CleanGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v (%s)", args, err, out)
		}
	}
	git(dataDir, "clone", bareRepo, clone)
	git(clone, "config", "user.name", "Second device")
	git(clone, "config", "user.email", "second@example.invalid")
	stagedRules := filepath.Join(clone, "rules.toml")
	remoteRules := []byte("schema = 1\n\n# Written on the second device\n")
	if err := os.WriteFile(stagedRules, remoteRules, 0o600); err != nil {
		t.Fatal(err)
	}
	git(clone, "add", "rules.toml")
	git(clone, "commit", "-m", "Change rules on another device")
	git(clone, "push")
	previewRaw, _, err = goodClient.Call(ctx, "sync.preview", map[string]any{"direction": "pull"})
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(previewRaw, &preview); err != nil || len(preview.Changes) != 1 || preview.Changes[0].Path != "rules.toml" {
		t.Fatalf("unexpected pull preview: %+v, %v", preview, err)
	}
	awaitSync("sync.pull", preview.Digest, "succeeded")
	ruleFile := filepath.Join(dataDir, "sync", "rules.toml")
	if raw, err := os.ReadFile(ruleFile); err != nil || !strings.Contains(string(raw), "Written on the second device") {
		t.Fatalf("pull did not update rules (%v)", err)
	}
	if err = os.WriteFile(ruleFile, []byte("schema = 1\n# Subsequent local edit\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err = goodClient.Call(ctx, "sync.undo", map[string]any{"confirm": safety.ConfirmToken{Confirmed: true}}); err == nil {
		t.Fatal("undo overwrote a subsequent edit")
	}
	git(filepath.Join(dataDir, "sync"), "restore", "rules.toml")
	if _, _, err = goodClient.Call(ctx, "sync.undo", map[string]any{"confirm": safety.ConfirmToken{Confirmed: true}}); err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(ruleFile); err != nil || strings.Contains(string(raw), "Written on the second device") {
		t.Fatalf("undo did not restore previous rules (%v)", err)
	}

}

type integrationDockerSim struct {
	mu      sync.Mutex
	exe     string
	workDir string
	items   map[string]map[string]any
	logs    map[string]string
}

func (d *integrationDockerSim) LookPath() (string, error) { return d.exe, nil }

func (d *integrationDockerSim) Exec(_ context.Context, _ string, args []string, _ time.Duration) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()

	if args[0] == "context" && args[1] == "show" {
		return "default\n", nil
	}
	if args[0] == "context" && args[1] == "inspect" {
		return `{"Host":"npipe:////./pipe/docker_engine"}`, nil
	}
	sub := args[2:]
	switch {
	case sub[0] == "info":
		return `{"id":"daemon-sub2api","root":"/var/lib/docker","os":"linux"}`, nil
	case sub[0] == "ps":
		var ids []string
		for id := range d.items {
			ids = append(ids, id)
		}
		return strings.Join(ids, "\n") + "\n", nil
	case sub[0] == "container" && sub[1] == "inspect":
		var out []map[string]any
		for _, id := range sub[2:] {
			if c, ok := d.items[id]; ok {
				out = append(out, c)
			}
		}
		b, _ := json.Marshal(out)
		return string(b), nil
	case sub[0] == "container" && sub[1] == "stop":
		if c, ok := d.items[sub[2]]; ok {
			st := c["State"].(map[string]any)
			st["Running"] = false
			st["Status"] = "exited"
		}
		return sub[2] + "\n", nil
	case sub[0] == "container" && (sub[1] == "start" || sub[1] == "restart"):
		if c, ok := d.items[sub[2]]; ok {
			st := c["State"].(map[string]any)
			st["Running"] = true
			st["Status"] = "running"
			st["StartedAt"] = time.Now().UTC().Add(5 * time.Second).Format(time.RFC3339Nano)
		}
		return sub[2] + "\n", nil
	case sub[0] == "container" && sub[1] == "rm":
		delete(d.items, sub[2])
		return sub[2] + "\n", nil
	case sub[0] == "image" && sub[1] == "ls":
		return "", nil
	case sub[0] == "volume" && sub[1] == "ls":
		return "", nil
	case sub[0] == "logs":
		cid := sub[len(sub)-1]
		return d.logs[cid], nil
	}
	return "", nil
}

// occupiedByRunningContainer 模拟 docker 转发进程占用宿主机端口：运行中的容器已发布的 HostPort 不可绑定。
func (d *integrationDockerSim) occupiedByRunningContainer(port int) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, c := range d.items {
		st, _ := c["State"].(map[string]any)
		if running, _ := st["Running"].(bool); !running {
			continue
		}
		ns, _ := c["NetworkSettings"].(map[string]any)
		ports, _ := ns["Ports"].(map[string]any)
		for _, binds := range ports {
			list, _ := binds.([]any)
			for _, b := range list {
				bm, _ := b.(map[string]any)
				if hp, _ := bm["HostPort"].(string); hp == fmt.Sprintf("%d", port) {
					return true
				}
			}
		}
	}
	return false
}

func TestGatekeeperSub2APIPreviewScenariosAndCLIRollout(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	safety.SetTestTrashSink(filepath.Join(t.TempDir(), "trash-sink"))
	defer safety.SetTestTrashSink("")

	projDir := filepath.Join(t.TempDir(), "sub2api-panel")
	_ = os.MkdirAll(filepath.Join(projDir, "bin"), 0o755)
	_ = os.MkdirAll(filepath.Join(projDir, "build"), 0o755)
	_ = os.WriteFile(filepath.Join(projDir, "AGENTS.md"), []byte("## 本地预览\n统一使用 http://127.0.0.1:28741/ 进行验收。\n"), 0o644)
	_ = os.WriteFile(filepath.Join(projDir, "compose.yaml"), []byte("services:\n  panel:\n    container_name: sub2api-panel-preview-interactions\n    image: sub2api-panel:dev\n    ports:\n      - \"127.0.0.1:28741:8080\"\n  postgres:\n    container_name: sub2api-panel-takeover-pg\n    image: postgres:16\n    ports:\n      - \"127.0.0.1:5432:5432\"\n"), 0o644)
	_ = os.WriteFile(filepath.Join(projDir, "bin", "panel"), []byte("panel-v1-old"), 0o755)
	_ = os.WriteFile(filepath.Join(projDir, "build", "panel-v2"), []byte("panel-v2-real-models"), 0o755)

	fakeExe := filepath.Join(dataDir, "fake-docker.exe")
	_ = os.WriteFile(fakeExe, []byte("bin"), 0o600)

	const (
		idPreview   = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
		idPG        = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
		idTest28750 = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
		idShadowPG  = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
	)
	oldStarted := time.Now().UTC().Add(-2 * time.Hour).Format(time.RFC3339)
	sim := &integrationDockerSim{
		exe:     fakeExe,
		workDir: projDir,
		items: map[string]map[string]any{
			idPreview: {
				"Id": idPreview, "Name": "/sub2api-panel-preview-interactions", "Image": "sha256:" + idPreview, "Created": oldStarted,
				"Config":          map[string]any{"Image": "sub2api-panel:dev", "Labels": map[string]any{"com.docker.compose.project.working_dir": projDir}},
				"State":           map[string]any{"Status": "running", "Running": true, "StartedAt": oldStarted},
				"NetworkSettings": map[string]any{"Ports": map[string]any{"8080/tcp": []any{map[string]any{"HostIp": "127.0.0.1", "HostPort": "28741"}}}},
			},
			idPG: {
				"Id": idPG, "Name": "/sub2api-panel-takeover-pg", "Image": "sha256:" + idPG, "Created": oldStarted,
				"Config":          map[string]any{"Image": "postgres:16", "Labels": map[string]any{"com.docker.compose.project.working_dir": projDir}},
				"State":           map[string]any{"Status": "running", "Running": true, "StartedAt": oldStarted},
				"NetworkSettings": map[string]any{"Ports": map[string]any{"5432/tcp": []any{map[string]any{"HostIp": "127.0.0.1", "HostPort": "5432"}}}},
			},
			idTest28750: {
				"Id": idTest28750, "Name": "/sub2api-panel-official-test", "Image": "sha256:" + idTest28750, "Created": oldStarted,
				"Config":          map[string]any{"Image": "sub2api:test", "Labels": map[string]any{"com.docker.compose.project.working_dir": projDir}},
				"State":           map[string]any{"Status": "running", "Running": true, "StartedAt": oldStarted},
				"NetworkSettings": map[string]any{"Ports": map[string]any{"8080/tcp": []any{map[string]any{"HostIp": "127.0.0.1", "HostPort": "28750"}}}},
			},
			idShadowPG: {
				"Id": idShadowPG, "Name": "/sub2api-panel-temp-pg", "Image": "sha256:" + idShadowPG, "Created": oldStarted,
				"Config":          map[string]any{"Image": "postgres:16-alpine", "Labels": map[string]any{"com.docker.compose.project.working_dir": projDir}},
				"State":           map[string]any{"Status": "running", "Running": true, "StartedAt": oldStarted},
				"NetworkSettings": map[string]any{"Ports": map[string]any{}},
			},
		},
		logs: map[string]string{
			idPreview: "loaded 89995 real-models-v1 samples\nready on 127.0.0.1:28741\n",
		},
	}

	eng, err := NewEngine(EngineOptions{
		DataDir:   dataDir,
		HomeDir:   t.TempDir(),
		DockerRun: sim,
		// 端口视图完全由假 Docker 容器数据补齐，不扫描本机真实 TCP 连接表。
		PortScan: func(context.Context) ([]gopsnet.ConnectionStat, error) {
			return nil, nil
		},
		PortProbe:   func(port int) bool { return !sim.occupiedByRunningContainer(port) },
		SecretStore: bsync.NewMemorySecretStore(),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()
	if err := eng.StartIPC(); err != nil {
		t.Fatal(err)
	}

	runCLI := func(args ...string) (int, cli.Envelope) {
		t.Helper()
		var out, errBuf bytes.Buffer
		code := cli.RunWithIO(args, &out, &errBuf)
		var env cli.Envelope
		if uErr := json.Unmarshal(out.Bytes(), &env); uErr != nil {
			t.Fatalf("CLI %v output not valid JSON (%v): %s", args, uErr, out.String())
		}
		return code, env
	}

	// 1. 未收编前：gate check 只读输出 AGENTS.md 预览地址与 Compose 线索
	code, preEnv := runCLI("gate", "check", projDir)
	if code != safety.ExitOK {
		t.Fatalf("expected pre-contract gate check to return ExitOK advisory, got %d (%s)", code, preEnv.Error)
	}
	rawPre, _ := json.Marshal(preEnv.Result)
	var preGate supervisor.GateCheckResponse
	_ = json.Unmarshal(rawPre, &preGate)
	if len(preGate.Reports) != 1 || preGate.Reports[0].Clues == nil || len(preGate.Reports[0].Clues.PreviewClues) == 0 {
		t.Fatalf("expected preview clues from AGENTS.md, got %+v", preGate)
	}

	// 2. 通过 CLI 收编门禁契约
	code, adoptEnv := runCLI(
		"gate", "adopt", projDir,
		"--preview-url", "http://127.0.0.1:28741/",
		"--watch-build", "bin/panel",
		"--bind", "sub2api-panel-preview-interactions:preview:28741",
		"--bind", "sub2api-panel-takeover-pg:database:5432",
		"--confirmed",
	)
	if code != safety.ExitOK {
		t.Fatalf("gate adopt failed (%d): %s", code, adoptEnv.Error)
	}

	// 3. 收编后执行 --strict 门禁：同时捕获 28750 越界端口、平行 PG 容器与旧构建 stale_instance，返回 ExitBlocked(3) 且保留完整 Result
	code, strictEnv := runCLI("gate", "check", projDir, "--strict")
	if code != safety.ExitBlocked || strictEnv.Result == nil {
		t.Fatalf("expected strict gate to block with exit=3 and preserve Result payload, got code=%d res=%v err=%s", code, strictEnv.Result, strictEnv.Error)
	}
	rawStrict, _ := json.Marshal(strictEnv.Result)
	var blockedGate supervisor.GateCheckResponse
	_ = json.Unmarshal(rawStrict, &blockedGate)
	seenCodes := map[string]bool{}
	for _, v := range blockedGate.Reports[0].Violations {
		seenCodes[v.Code] = true
	}
	for _, expected := range []string{"port_drift", "duplicate_instance", "stale_instance"} {
		if !seenCodes[expected] {
			t.Fatalf("expected violation %q in %+v", expected, blockedGate.Reports[0].Violations)
		}
	}

	// 4. 常驻数据库容器尝试停止时被硬拦截
	if stopPGCode, _ := runCLI("docker", "stop", "--id", "sub2api-panel-takeover-pg", "--confirmed"); stopPGCode != safety.ExitBlocked {
		t.Fatalf("expected stopping protected takeover-pg to return ExitBlocked, got %d", stopPGCode)
	}

	// 5. 分步清理越界测试容器与平行库，并完成单步备份替换更新闭环
	for _, rogue := range []struct{ name, id string }{
		{"sub2api-panel-official-test", idTest28750},
		{"sub2api-panel-temp-pg", idShadowPG},
	} {
		if c, e := runCLI("docker", "stop", "--id", rogue.name, "--confirmed"); c != safety.ExitOK {
			t.Fatalf("stop %s failed: %s", rogue.name, e.Error)
		}
		_, planEnv := runCLI("docker", "plan", "--kind", "container", "--id", rogue.id, "--disposable-confirmed")
		planMap := planEnv.Result.(map[string]any)
		if c, e := runCLI("docker", "apply", "--plan", planMap["plan_id"].(string), "--confirmed", "--idle-confirmed"); c != safety.ExitOK {
			t.Fatalf("rm %s failed: %s", rogue.name, e.Error)
		}
	}

	if c, e := runCLI("docker", "stop", "--id", "sub2api-panel-preview-interactions", "--confirmed"); c != safety.ExitOK {
		t.Fatalf("stop preview failed: %s", e.Error)
	}
	c, repEnv := runCLI("gate", "replace-file", "--dir", projDir, "--src", "build/panel-v2", "--dst", "bin/panel", "--confirmed")
	if c != safety.ExitOK {
		t.Fatalf("replace-file failed: %s", repEnv.Error)
	}
	repOpID := repEnv.Result.(map[string]any)["operation_id"].(string)

	// 验证一键回滚能恢复旧构建文件，再重新应用新构建
	if rbCode, rbEnv := runCLI("rollback", "--op", repOpID, "--confirmed"); rbCode != safety.ExitOK {
		t.Fatalf("rollback replace-file failed: %s", rbEnv.Error)
	}
	if gotBytes, _ := os.ReadFile(filepath.Join(projDir, "bin", "panel")); string(gotBytes) != "panel-v1-old" {
		t.Fatalf("expected rollback to restore panel-v1-old, got %q", string(gotBytes))
	}
	if c, e := runCLI("gate", "replace-file", "--dir", projDir, "--src", "build/panel-v2", "--dst", "bin/panel", "--confirmed"); c != safety.ExitOK {
		t.Fatalf("re-apply replace-file failed: %s", e.Error)
	}

	if c, e := runCLI("docker", "start", "--id", "sub2api-panel-preview-interactions", "--confirmed"); c != safety.ExitOK {
		t.Fatalf("start preview failed: %s", e.Error)
	}
	c, logEnv := runCLI("docker", "logs", "sub2api-panel-preview-interactions", "--since-start")
	if c != safety.ExitOK || !strings.Contains(mustJSON(logEnv.Result), "real-models-v1") {
		t.Fatalf("expected container logs to confirm real-models-v1, got code=%d res=%v", c, logEnv.Result)
	}

	// 6. 收口门禁最终核验通过 (exit 0) 且写入 OTel trace
	finalCode, finalEnv := runCLI("gate", "check", projDir, "--strict")
	if finalCode != safety.ExitOK || finalEnv.TraceID == "" {
		t.Fatalf("expected final strict gate check to pass with traceID, got code=%d err=%s res=%s", finalCode, finalEnv.Error, mustJSON(finalEnv.Result))
	}
	if _, err := os.Stat(eng.Telemetry.TraceFilePath(finalEnv.TraceID)); err != nil {
		t.Fatalf("expected gate check OTel trace written: %v", err)
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestDaemonPingBinaryFingerprintAndHandover(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := NewEngine(EngineOptions{
		DataDir: dataDir,
		HomeDir: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()
	if err := eng.StartIPC(); err != nil {
		t.Fatal(err)
	}

	shownCh := make(chan string, 1)
	handoverCh := make(chan struct{}, 1)
	eng.SetWindowHooks(
		func(target string) { shownCh <- target },
		func() { handoverCh <- struct{}{} },
	)

	client, err := ipc.NewClient(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	raw, _, err := client.Call(ctx, "ping", nil)
	if err != nil {
		t.Fatal(err)
	}
	var ping map[string]any
	if err := json.Unmarshal(raw, &ping); err != nil {
		t.Fatal(err)
	}
	if ping["binary_sha256"] == "" || ping["pid"] == nil {
		t.Fatalf("expected binary_sha256 and pid in ping payload, got %+v", ping)
	}

	if _, _, err := client.Call(ctx, "daemon.show_window", map[string]any{"target": "runtime"}); err != nil {
		t.Fatalf("show_window failed: %v", err)
	}
	select {
	case got := <-shownCh:
		if got != "runtime" {
			t.Fatalf("expected target runtime, got %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for show_window hook")
	}

	if _, _, err := client.Call(ctx, "daemon.handover", nil); err != nil {
		t.Fatalf("handover failed: %v", err)
	}
	select {
	case <-handoverCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for handover hook")
	}
}
