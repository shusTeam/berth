package core

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"berth/internal/ipc"
	"berth/internal/safety"
	bsync "berth/internal/sync"
)

// 回归：舰队列表的 running_count 必须来自当前受管运行态；CLI 走 IPC up/down 后不能继续吃旧快照。
func TestFleetRunningCountFollowsSupervisorAfterIPCStartStop(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	fakeHome := t.TempDir()
	fakeBin := filepath.Join(t.TempDir(), "bin")
	_ = os.MkdirAll(fakeBin, 0o755)
	eng, err := NewEngine(EngineOptions{
		DataDir:     dataDir,
		HomeDir:     fakeHome,
		BinDir:      fakeBin,
		SecretStore: bsync.NewMemorySecretStore(),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()
	if err := eng.StartIPC(); err != nil {
		t.Fatalf("StartIPC failed: %v", err)
	}
	client, err := ipc.NewClient(dataDir)
	if err != nil {
		t.Fatal(err)
	}

	projDir := filepath.Join(t.TempDir(), "fleet-running-demo")
	_ = os.MkdirAll(projDir, 0o755)
	sleepCmd := "Start-Sleep -Seconds 30"
	if runtime.GOOS != "windows" {
		sleepCmd = "sleep 30"
	}
	projTOML := `schema = 1
id = "fleet-running-demo"
name = "Fleet Running Demo"
local_path = ` + `"` + strings.ReplaceAll(filepath.ToSlash(projDir), `\`, `/`) + `"` + `

[services.dev]
command = ` + `"` + sleepCmd + `"` + `
shutdown_timeout = 2
`
	if _, _, err := client.Call(ctx, "projects.import", map[string]any{
		"layer":    "project",
		"raw_toml": projTOML,
		"confirm":  safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatalf("projects.import failed: %v", err)
	}

	fleetRunningCount := func() int {
		t.Helper()
		raw, _, err := client.Call(ctx, "projects.fleet", nil)
		if err != nil {
			t.Fatalf("projects.fleet failed: %v", err)
		}
		var res struct {
			Projects []struct {
				ID           string `json:"id"`
				RunningCount int    `json:"running_count"`
			} `json:"projects"`
		}
		if err := json.Unmarshal(raw, &res); err != nil {
			t.Fatalf("projects.fleet returned invalid JSON: %v (%s)", err, raw)
		}
		for _, p := range res.Projects {
			if p.ID == "fleet-running-demo" {
				return p.RunningCount
			}
		}
		t.Fatalf("projects.fleet missing imported project: %s", raw)
		return 0
	}

	// 先把停止态写进 fleet 缓存；后面的 up 若不失效，就会稳定复现 running_count=0。
	if got := fleetRunningCount(); got != 0 {
		t.Fatalf("prestart running_count = %d, want 0", got)
	}

	if _, _, err := client.Call(ctx, "service.start", map[string]any{
		"project_id": "fleet-running-demo",
		"confirm":    safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatalf("service.start failed: %v", err)
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		rt, _ := eng.Supervisor.RuntimeOverview(ctx)
		if rt.RunningCount > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("service did not reach Running state")
		}
		time.Sleep(120 * time.Millisecond)
	}
	if got := fleetRunningCount(); got != 1 {
		t.Fatalf("running_count after IPC service.start = %d, want 1", got)
	}

	if _, _, err := client.Call(ctx, "service.stop_project", map[string]any{
		"project_id": "fleet-running-demo",
		"confirm":    safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatalf("service.stop_project failed: %v", err)
	}
	deadline = time.Now().Add(8 * time.Second)
	for {
		rt, _ := eng.Supervisor.RuntimeOverview(ctx)
		if rt.RunningCount == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("service did not stop")
		}
		time.Sleep(120 * time.Millisecond)
	}
	if got := fleetRunningCount(); got != 0 {
		t.Fatalf("running_count after IPC service.stop_project = %d, want 0", got)
	}
}

// 运行态指纹从空到非空也是变化：初始采样后第一次启动成功必须立即使 runtime/fleet 失效。
func TestManagedRunningKeyTransitionMarksRuntimeAndFleetStale(t *testing.T) {
	sc := &SamplingCoordinator{}
	sc.rtAt = time.Now()
	sc.fleetAt = time.Now()
	sc.noteManagedRunningKey("")
	sc.rtAt = time.Now()
	sc.fleetAt = time.Now()
	sc.noteManagedRunningKey("demo/dev/123")
	if !sc.rtAt.IsZero() || !sc.fleetAt.IsZero() {
		t.Fatalf("running key transition did not stale runtime/fleet: rtAt=%v fleetAt=%v", sc.rtAt, sc.fleetAt)
	}
	sc.staleMu.Lock()
	if sc.staleTimer != nil {
		sc.staleTimer.Stop()
	}
	sc.staleMu.Unlock()
}
