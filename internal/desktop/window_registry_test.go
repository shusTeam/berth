package desktop

import (
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"berth/internal/core"
	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestClampToolWindowSize(t *testing.T) {
	// 4K / 2K screen: keeps full requested odd dimensions
	w, h := clampToolWindowSize(1261, 821, 2560, 1400)
	if w != 1261 || h != 821 {
		t.Fatalf("expected 1261x821 on 2K screen, got %dx%d", w, h)
	}

	// Small laptop screen (1366x728 work area): clamps to 85% and stays odd
	w, h = clampToolWindowSize(1261, 821, 1366, 728)
	if w > 1161 || h > 619 || w%2 == 0 || h%2 == 0 {
		t.Fatalf("expected odd clamped dimensions <= 1161x619, got %dx%d", w, h)
	}

	// Zero defaults
	w, h = clampToolWindowSize(0, 0, 0, 0)
	if w != 561 || h != 621 {
		t.Fatalf("expected default 561x621, got %dx%d", w, h)
	}
}

func TestProjectWindowURLBuilders(t *testing.T) {
	raw := buildProjectWindowURL("berth", "git", "Berth")
	parsed, err := url.ParseRequestURI(raw)
	if err != nil {
		t.Fatalf("parse project url: %v", err)
	}
	q := parsed.Query()
	if q.Get("view") != "project" || q.Get("id") != "berth" || q.Get("tab") != "git" || q.Get("title") != "Berth" {
		t.Fatalf("unexpected query: %v", q)
	}

	gitRaw := buildGitWorkbenchWindowURL("berth", `C:\workspace\berth`, "main", "Berth")
	gitParsed, err := url.ParseRequestURI(gitRaw)
	if err != nil {
		t.Fatalf("parse git url: %v", err)
	}
	if gitParsed.Query().Get("view") != "git-workbench" || gitParsed.Query().Get("dir") != `C:\workspace\berth` {
		t.Fatalf("unexpected git query: %v", gitParsed.Query())
	}

	dbRaw := buildProjectDBWindowURL("berth", `C:\workspace\berth`, "Berth")
	dbParsed, err := url.ParseRequestURI(dbRaw)
	if err != nil {
		t.Fatalf("parse db url: %v", err)
	}
	if dbParsed.Query().Get("view") != "project-db" || dbParsed.Query().Get("dir") != `C:\workspace\berth` {
		t.Fatalf("unexpected db query: %v", dbParsed.Query())
	}
}

func TestResolveMainWindowMinWidth(t *testing.T) {
	if got := resolveMainWindowMinWidth(false, 1920); got != 699 {
		t.Fatalf("expected closed min width 699 on 1920 work area, got %d", got)
	}
	if got := resolveMainWindowMinWidth(true, 1920); got != 1079 {
		t.Fatalf("expected expanded min width 1079 on 1920 work area, got %d", got)
	}
	if got := resolveMainWindowMinWidth(true, 1024); got != 1023 || got%2 == 0 {
		t.Fatalf("expected odd clamped min width 1023 on 1024 work area, got %d", got)
	}
	if got := resolveMainWindowMinWidth(false, 1024); got != 699 {
		t.Fatalf("expected closed min width 699 on 1024 work area, got %d", got)
	}
}

func TestInterpolateRect(t *testing.T) {
	from := application.Rect{X: 555, Y: 341, Width: 699, Height: 1012}
	to := application.Rect{X: 555, Y: 341, Width: 1220, Height: 1012}

	if got := interpolateRect(from, to, 0); got != from {
		t.Fatalf("expected t=0 exact from %+v, got %+v", from, got)
	}
	if got := interpolateRect(from, to, 1); got != to {
		t.Fatalf("expected t=1 exact to %+v, got %+v", to, got)
	}
	mid := interpolateRect(from, to, 0.5)
	if mid.Width <= from.Width || mid.Width >= to.Width {
		t.Fatalf("expected monotonic mid width between %d and %d, got %d", from.Width, to.Width, mid.Width)
	}
}

func TestHostAndToolWindowURLBuilders(t *testing.T) {
	hostRaw := buildHostWindowURL("prod-hk-1", "docker", "香港生产节点")
	hostParsed, err := url.ParseRequestURI(hostRaw)
	if err != nil {
		t.Fatalf("parse host url: %v", err)
	}
	hq := hostParsed.Query()
	if hq.Get("view") != "host" || hq.Get("id") != "prod-hk-1" || hq.Get("tab") != "docker" || hq.Get("title") != "香港生产节点" {
		t.Fatalf("unexpected host query: %v", hq)
	}

	backupRaw := buildSSHBackupWindowURL("prod-hk-1")
	backupParsed, err := url.ParseRequestURI(backupRaw)
	if err != nil || backupParsed.Query().Get("view") != "ssh-backup" || backupParsed.Query().Get("host") != "prod-hk-1" {
		t.Fatalf("unexpected backup url: %q (%v)", backupRaw, err)
	}

	netRaw := buildSSHNetworkWindowURL("prod-hk-1")
	netParsed, err := url.ParseRequestURI(netRaw)
	if err != nil || netParsed.Query().Get("view") != "ssh-network" || netParsed.Query().Get("host") != "prod-hk-1" {
		t.Fatalf("unexpected network url: %q (%v)", netRaw, err)
	}

	spaceRaw := buildSpaceWindowURL("recycle")
	spaceParsed, err := url.ParseRequestURI(spaceRaw)
	if err != nil || spaceParsed.Query().Get("view") != "space" || spaceParsed.Query().Get("tab") != "recycle" {
		t.Fatalf("unexpected space url: %q (%v)", spaceRaw, err)
	}
}

func TestConsumePendingDockBack(t *testing.T) {
	svc := &Service{
		pendingDockBack: &DockBackPayload{
			Workspace:  "hosts",
			EntityType: "host",
			EntityID:   "hk-1",
			Tab:        "docker",
			Title:      "HK-1",
		},
	}
	first := svc.ConsumePendingDockBackForWindow("main")
	if first == nil || first.EntityID != "hk-1" || first.Tab != "docker" {
		t.Fatalf("expected pending dock-back payload on first consume, got %+v", first)
	}
	if second := svc.ConsumePendingDockBackForWindow("main"); second != nil {
		t.Fatalf("expected pendingDockBack to be cleared after consume, got %+v", second)
	}
}

func TestMainWindowUnloadGraceCancelAndToolWindowGuard(t *testing.T) {
	eng, err := core.NewEngine(core.EngineOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("new engine: %v", err)
	}
	defer func() { _ = eng.Close() }()

	svc := NewService(eng)
	svc.lazy.unloadDelay = 35 * time.Millisecond

	var unloaded atomic.Int32
	svc.lazy.unloadHook = func() bool {
		unloaded.Add(1)
		return true
	}

	// 1. 窗口隐身后在宽限期内重新显示，应取消卸载
	svc.SetSamplingDemand(false, "overview", false)
	svc.scheduleMainUnload()
	time.Sleep(10 * time.Millisecond)
	svc.cancelMainUnload()
	svc.SetSamplingDemand(true, "overview", false)
	time.Sleep(55 * time.Millisecond)
	if unloaded.Load() != 0 {
		t.Fatalf("expected cancelled unload not to fire, got %d", unloaded.Load())
	}

	// 2. 存在未关闭的独立工具窗时，即使主窗隐藏也暂缓卸载
	regMu.Lock()
	toolWindows["test-guard"] = &toolWindow{key: "test-guard", session: "guard-1"}
	regMu.Unlock()
	defer func() {
		regMu.Lock()
		delete(toolWindows, "test-guard")
		regMu.Unlock()
	}()

	svc.SetSamplingDemand(false, "overview", false)
	svc.scheduleMainUnload()
	time.Sleep(55 * time.Millisecond)
	if unloaded.Load() != 0 {
		t.Fatalf("expected unload deferred while tool window open, got %d", unloaded.Load())
	}

	// 3. 工具窗清空且主窗仍隐藏时，宽限期到达后触发卸载
	regMu.Lock()
	delete(toolWindows, "test-guard")
	regMu.Unlock()
	svc.scheduleMainUnload()
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) && unloaded.Load() == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	if unloaded.Load() != 1 {
		t.Fatalf("expected unload to fire once after grace period, got %d", unloaded.Load())
	}
}

func TestMainWindowDoomedTracking(t *testing.T) {
	svc := &Service{}
	win1 := &application.WebviewWindow{}
	win2 := &application.WebviewWindow{}

	svc.markMainWindowDoomed(win1)

	// New replacement window instance must not match doomed win1.
	if svc.consumeMainWindowDoomed(win2) {
		t.Fatal("expected replacement window not to be marked doomed")
	}

	// Doomed flag survives asynchronous handoff until the matching WindowClosing hook consumes it once.
	if !svc.consumeMainWindowDoomed(win1) {
		t.Fatal("expected doomed win1 to be consumed on async close hook")
	}
	if svc.consumeMainWindowDoomed(win1) {
		t.Fatal("expected doomed win1 to be removed after first consume")
	}
}

func TestMultiWindowSamplingDemandUnion(t *testing.T) {
	eng, err := core.NewEngine(core.EngineOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer func() { _ = eng.Close() }()

	svc := NewService(eng)
	svc.SetSamplingDemand(true, "overview", false)
	svc.SetWindowSamplingDemand("tool/1", true, "hosts", false)

	dem := eng.Sampler.Demand()
	if !dem.WindowVisible || !dem.HasWorkspace("overview") || !dem.HasWorkspace("hosts") {
		t.Fatalf("expected union demand visible with overview+hosts, got %+v", dem)
	}

	svc.WindowMinimise()
	dem = eng.Sampler.Demand()
	if !dem.WindowVisible || dem.HasWorkspace("overview") || !dem.HasWorkspace("hosts") {
		t.Fatalf("expected open tool window to keep hosts visible after main minimise, got %+v", dem)
	}

	svc.clearWindowSamplingDemand("tool/1")
	dem = eng.Sampler.Demand()
	if dem.WindowVisible {
		t.Fatalf("expected WindowVisible false once all windows hidden/closed, got %+v", dem)
	}

	svc.SetSamplingDemand(true, "machine", true)
	dem = eng.Sampler.Demand()
	if !dem.ProcessPaused || !dem.HasWorkspace("machine") {
		t.Fatalf("expected single paused machine window to pause runtime sampling, got %+v", dem)
	}

	svc.SetWindowSamplingDemand("tool/2", true, "machine", false)
	dem = eng.Sampler.Demand()
	if dem.ProcessPaused {
		t.Fatalf("expected unpaused second machine window to clear ProcessPaused, got %+v", dem)
	}
}

func TestWindowScopedHeaderSummaryAndDockBackIsolation(t *testing.T) {
	eng, err := core.NewEngine(core.EngineOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer func() { _ = eng.Close() }()

	svc := NewService(eng)
	svc.ShowMainWindowTarget("storage")
	svc.mu.Lock()
	svc.pendingDockBack = &DockBackPayload{
		Workspace:  "projects",
		EntityType: "project",
		EntityID:   "p-1",
		Tab:        "git",
		Title:      "P1",
	}
	svc.mu.Unlock()

	toolHeader, err := svc.GetHeaderSummaryForWindow("tool/1")
	if err != nil {
		t.Fatalf("GetHeaderSummaryForWindow(tool/1): %v", err)
	}
	if toolHeader.PendingNav != "" {
		t.Fatalf("expected secondary window header summary not to consume pendingNav, got %q", toolHeader.PendingNav)
	}
	if dock := svc.ConsumePendingDockBackForWindow("tool/1"); dock != nil {
		t.Fatalf("expected secondary window not to consume pendingDockBack, got %+v", dock)
	}

	mainHeader, err := svc.GetHeaderSummaryForWindow("main")
	if err != nil {
		t.Fatalf("GetHeaderSummaryForWindow(main): %v", err)
	}
	if mainHeader.PendingNav != "storage" {
		t.Fatalf("expected main window to receive pendingNav storage, got %q", mainHeader.PendingNav)
	}
	secondMain, err := svc.GetHeaderSummaryForWindow("main")
	if err != nil || secondMain.PendingNav != "" {
		t.Fatalf("expected pendingNav to be cleared after main consume, got %q (err=%v)", secondMain.PendingNav, err)
	}

	dock := svc.ConsumePendingDockBackForWindow("main")
	if dock == nil || dock.EntityID != "p-1" || dock.Tab != "git" {
		t.Fatalf("expected main window to consume pendingDockBack, got %+v", dock)
	}
	if svc.ConsumePendingDockBackForWindow("main") != nil {
		t.Fatalf("expected pendingDockBack to be cleared after main consume")
	}
}

func TestSamplingDemandSynchronizationConcurrentAndStartupPreservation(t *testing.T) {
	eng, err := core.NewEngine(core.EngineOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer func() { _ = eng.Close() }()

	svc := NewService(eng)

	// Before any window demand is registered, popover/status-bar toggles must preserve startup WindowVisible/ActiveWorkspace.
	initial := eng.Sampler.Demand()
	svc.setStatusBarVisible(true)
	svc.setPopoverVisible(true)
	dem := eng.Sampler.Demand()
	if dem.WindowVisible != initial.WindowVisible || dem.ActiveWorkspace != initial.ActiveWorkspace || !dem.StatusBarVisible || !dem.PopoverVisible {
		t.Fatalf("expected startup demand preserved alongside status/popover flags, initial=%+v got=%+v", initial, dem)
	}

	// Concurrent window, popover, and status bar updates must never race or overwrite each other's final state.
	const workers = 12
	const iters = 60
	var wg sync.WaitGroup
	wg.Add(3)

	go func() {
		defer wg.Done()
		for i := 0; i < iters; i++ {
			svc.SetSamplingDemand(i%2 == 0, "hosts", false)
			svc.SetWindowSamplingDemand("tool/race", i%3 == 0, "overview", false)
		}
		svc.SetSamplingDemand(true, "projects", false)
		svc.clearWindowSamplingDemand("tool/race")
	}()

	go func() {
		defer wg.Done()
		for i := 0; i < iters; i++ {
			svc.setPopoverVisible(i%2 == 1)
		}
		svc.setPopoverVisible(true)
	}()

	go func() {
		defer wg.Done()
		for i := 0; i < iters*workers/4; i++ {
			svc.setStatusBarVisible(i%2 == 0)
		}
		svc.setStatusBarVisible(true)
	}()

	wg.Wait()
	final := eng.Sampler.Demand()
	if !final.WindowVisible || final.ActiveWorkspace != "projects" || !final.PopoverVisible || !final.StatusBarVisible {
		t.Fatalf("expected atomic convergence across window/popover/statusbar, got %+v", final)
	}
}
