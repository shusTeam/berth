package core

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/ipc"
	"berth/internal/projects"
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
	sleepCmd := "Start-Sleep -Seconds 180"
	if runtime.GOOS != "windows" {
		sleepCmd = "sleep 180"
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

// 扫描期间若发生 Invalidate("fleet")，旧扫描结果绝不能写回缓存，也不能把过期的旧快照返回给调用方。
func TestRefreshFleetNeverReturnsStaleSnapshotAfterInvalidation(t *testing.T) {
	ctx := context.Background()
	staleStarted := make(chan struct{})
	releaseStale := make(chan struct{})
	var calls atomic.Int32

	sc := &SamplingCoordinator{
		inflight: map[string]*inflightCall{},
		issues:   map[HealthSource]HealthIssue{},
		stopCh:   make(chan struct{}),
		fleetComputeFn: func(_ context.Context) ([]projects.ProjectSummary, []config.AgentCommandSpec, error) {
			n := calls.Add(1)
			if n == 1 {
				close(staleStarted)
				<-releaseStale
				return []projects.ProjectSummary{{
					ID: "demo", Name: "Stale Name",
				}}, nil, nil
			}
			return []projects.ProjectSummary{{
				ID: "demo", Name: "Fresh Name v2",
			}}, nil, nil
		},
	}

	type fleetOut struct {
		p   []projects.ProjectSummary
		err error
	}
	done := make(chan fleetOut, 1)
	go func() {
		p, _, err := sc.refreshFleet(ctx, false)
		done <- fleetOut{p: p, err: err}
	}()

	<-staleStarted
	// 在慢扫描进行中保存服务导致 fleet 缓存失效。
	sc.Invalidate("fleet")
	close(releaseStale)

	res := <-done
	if res.err != nil {
		t.Fatalf("refreshFleet after invalidation failed: %v", res.err)
	}
	if len(res.p) != 1 || res.p[0].Name != "Fresh Name v2" {
		t.Fatalf("expected caller to receive fresh v2 snapshot instead of pre-invalidation stale data, got %+v", res.p)
	}
	if calls.Load() != 2 {
		t.Fatalf("expected stale scan discarded and refreshed once under new generation, got calls=%d", calls.Load())
	}
	sc.mu.RLock()
	cached := sc.fleetProj
	sc.mu.RUnlock()
	if len(cached) != 1 || cached[0].Name != "Fresh Name v2" {
		t.Fatalf("expected coordinator cache updated with Fresh Name v2, got %+v", cached)
	}
	sc.staleMu.Lock()
	if sc.staleTimer != nil {
		sc.staleTimer.Stop()
	}
	sc.staleMu.Unlock()
}

// Invalidate("fleet") 必须使正在进行的旧 fleet 刷新无法污染新代数缓存，且新读取不会合流到旧代。
func TestFleetInvalidateSeparatesInflightCoalescing(t *testing.T) {
	sc := &SamplingCoordinator{}
	sc.inflight = map[string]*inflightCall{}
	genBefore := sc.fleetGen
	sc.Invalidate("fleet")
	if sc.fleetGen != genBefore+1 {
		t.Fatalf("Invalidate(\"fleet\") did not bump fleetGen: got %d, want %d", sc.fleetGen, genBefore+1)
	}
	sc.MarkStale("fleet")
	if sc.fleetGen != genBefore+2 {
		t.Fatalf("MarkStale(\"fleet\") did not bump fleetGen: got %d, want %d", sc.fleetGen, genBefore+2)
	}
	sc.staleMu.Lock()
	if sc.staleTimer != nil {
		sc.staleTimer.Stop()
	}
	sc.staleMu.Unlock()
}
