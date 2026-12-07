package core

import (
	"context"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"berth/internal/config"
	"berth/internal/docker"
	"berth/internal/monitor"
	"berth/internal/placement"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/supervisor"
	"berth/internal/telemetry"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/mem"
)

type HealthSource string

const (
	HealthRuntime   HealthSource = "进程与端口采集"
	HealthStorage   HealthSource = "磁盘与缓存扫描"
	HealthDocker    HealthSource = "Docker 引擎"
	HealthFleet     HealthSource = "项目仓库扫描"
	HealthSync      HealthSource = "跨端同步仓"
	HealthRemote    HealthSource = "远程主机监控"
	HealthOperation HealthSource = "用户变更操作"
)

type HealthIssue struct {
	Source     HealthSource `json:"source"`
	Message    string       `json:"message"`
	OccurredAt string       `json:"occurred_at"`
}

type VitalTrendPoint struct {
	Timestamp    int64   `json:"ts"`
	CPUPercent   float64 `json:"cpu_pct"`
	MemPercent   float64 `json:"mem_pct"`
	NetRecvBps   float64 `json:"net_rx_bps"`
	NetSentBps   float64 `json:"net_tx_bps"`
	DiskReadBps  float64 `json:"disk_read_bps"`
	DiskWriteBps float64 `json:"disk_write_bps"`
}

type StatusLayoutConfig struct {
	Version             int        `json:"version"`
	Enabled             bool       `json:"enabled"`
	ShowWhileWindowOpen bool       `json:"show_while_window_open"`
	ShowLogo            bool       `json:"show_logo"`
	BarOrder            []string   `json:"bar_order,omitempty"`
	Rows                [][]string `json:"rows"`
	EnabledMetrics      []string   `json:"enabled_metrics"`
	FloatRows           [][]string `json:"float_rows"`
	FloatEnabledMetrics []string   `json:"float_enabled_metrics"`
	FloatMetrics        []string   `json:"float_metrics,omitempty"`
	FloatHoverMetrics   []string   `json:"float_hover_metrics,omitempty"`
	CompressionMode     string     `json:"compression_mode"` // auto | standard | compact
	LabelMode           string     `json:"label_mode"`       // icon | text
	ColorMode           string     `json:"color_mode"`       // anomaly | always | mono
	SplitItems          bool       `json:"split_items"`
	Accent              string     `json:"accent"`
	Compact             bool       `json:"compact"`
}

type TrayPopoverSnapshot struct {
	Connected       bool                             `json:"connected"`
	CPUPercent      float64                          `json:"cpu_pct"`
	MemPercent      float64                          `json:"mem_pct"`
	VmmemWSLMB      float64                          `json:"vmmem_wsl_mb"`
	HotFreeGB       float64                          `json:"hot_free_gb"`
	RunningServices []supervisor.ManagedServiceView  `json:"running_services"`
	TopUnregistered []supervisor.UnregisteredService `json:"top_unregistered"`
	Trends          []VitalTrendPoint                `json:"trends"`
	PrimaryLine     string                           `json:"primary_line"`
	SecondaryLine   string                           `json:"secondary_line"`
	HealthIssues    []HealthIssue                    `json:"health_issues"`
}

type SamplingDemand struct {
	StatusBarVisible bool     `json:"status_bar_visible"`
	WindowVisible    bool     `json:"window_visible"`
	PopoverVisible   bool     `json:"popover_visible"`
	ActiveWorkspace  string   `json:"active_workspace"`
	ActiveWorkspaces []string `json:"active_workspaces,omitempty"`
	ProcessPaused    bool     `json:"process_paused"`
}

// HasWorkspace reports whether ws is active in any visible window.
func (d SamplingDemand) HasWorkspace(ws string) bool {
	if d.ActiveWorkspace == ws {
		return true
	}
	for _, item := range d.ActiveWorkspaces {
		if item == ws {
			return true
		}
	}
	return false
}

type inflightCall struct {
	wg  sync.WaitGroup
	val any
	err error
}

type SamplingCoordinator struct {
	taskMu   sync.Mutex
	taskAt   time.Time
	taskCPU  map[int32]taskCPU
	taskEMA  map[int32]taskEMAState
	taskMeta map[int32]taskProcMeta
	taskView *TaskManagerView
	eng      *Engine

	mu       sync.RWMutex
	inflight map[string]*inflightCall
	demand   SamplingDemand
	layout   StatusLayoutConfig
	issues   map[HealthSource]HealthIssue

	rtSnap               *supervisor.RuntimeSnapshot
	rtAt                 time.Time
	rtGen                uint64
	lastFleetServiceKey  string
	fleetServiceKeyKnown bool
	storageSnap          *StorageWorkspaceView
	storageAt            time.Time
	auditFallback        *placement.PlacementAudit
	auditFallbackLoaded  bool
	fleetProj            []projects.ProjectSummary
	fleetAgents          []config.AgentCommandSpec
	fleetAt              time.Time
	fleetGen             uint64
	syncSnap             *SyncWorkspaceView
	syncAt               time.Time
	memSnap              *placement.MemorySample
	memAt                time.Time
	// dockerSnap 只含容器列表（本机页用），storage 全量刷新时顺带更新。
	dockerSnap *docker.Inventory
	dockerAt   time.Time

	// vital is the latest raw sample; its history lives in Engine.History.
	vital           VitalTrendPoint
	lastNetBytes    uint64
	lastNetSent     uint64
	lastDiskRead    uint64
	lastDiskWrit    uint64
	batteryPct      *float64
	batteryCharging bool
	mon             monitorState
	lastVitalTs     time.Time
	lastTrayText string
	trayCb       func(primary, secondary, combined string, visible bool)

	stopCh               chan struct{}
	workspaceInvalidated func([]string)
	fleetComputeFn       func(context.Context) ([]projects.ProjectSummary, []config.AgentCommandSpec, error)
	persistMu            sync.Mutex
	persistTimer         *time.Timer

	staleMu     sync.Mutex
	staleTimer  *time.Timer
	staleScopes map[string]struct{}

	sshProbeBusy sync.Mutex
	sshProbing   bool
}

// staleNotifyWindow 是 MarkStale 合并推送的固定窗口：窗口内多次标记只推送一次。
var staleNotifyWindow = time.Second

type persistedViewCache struct {
	Version int                       `json:"version"`
	SavedAt time.Time                 `json:"saved_at"`
	Storage *StorageWorkspaceView     `json:"storage,omitempty"`
	Fleet   []projects.ProjectSummary `json:"fleet,omitempty"`
	Agents  []config.AgentCommandSpec `json:"agents,omitempty"`
	Sync    *SyncWorkspaceView        `json:"sync,omitempty"`
	Memory  *placement.MemorySample   `json:"memory,omitempty"`
}

func DefaultStatusLayout() StatusLayoutConfig {
	all := append([]string(nil), monitor.Metrics...)
	defaultEnabled := monitor.DefaultEnabledForPlatform(runtime.GOOS)
	defaultRows := [][]string{
		append([]string(nil), monitor.DefaultRows[0]...),
		append([]string(nil), monitor.DefaultRows[1]...),
	}
	floatRows := [][]string{
		append([]string(nil), monitor.DefaultRows[0]...),
		append([]string(nil), monitor.DefaultRows[1]...),
	}
	return StatusLayoutConfig{
		Version:             3,
		Enabled:             true,
		ShowWhileWindowOpen: true,
		ShowLogo:            false,
		BarOrder:            monitor.NormalizeBarOrder(nil),
		Rows:                defaultRows,
		EnabledMetrics:      append([]string(nil), defaultEnabled...),
		FloatRows:           floatRows,
		FloatEnabledMetrics: append([]string(nil), defaultEnabled...),
		FloatMetrics:        append([]string(nil), all...),
		FloatHoverMetrics:   []string{},
		CompressionMode:     "auto",
		LabelMode:           "icon",
		ColorMode:           "anomaly",
		SplitItems:          false,
		Accent:              "blue",
		Compact:             false,
	}
}

func newSamplingCoordinator(eng *Engine) *SamplingCoordinator {
	sc := &SamplingCoordinator{
		eng:      eng,
		inflight: map[string]*inflightCall{},
		demand: SamplingDemand{
			WindowVisible:   true,
			ActiveWorkspace: "overview",
		},
		layout: DefaultStatusLayout(),
		issues: map[HealthSource]HealthIssue{},
		stopCh: make(chan struct{}),
	}
	sc.loadStatusLayout()
	sc.loadPersistedViewCache()
	go sc.vitalsLoop()
	// 后台单次非阻塞预热轻量运行态与磁盘审计缓存
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = sc.GetRuntime(ctx, false)
	}()
	return sc
}

func (sc *SamplingCoordinator) Close() {
	select {
	case <-sc.stopCh:
	default:
		close(sc.stopCh)
	}
	sc.staleMu.Lock()
	if sc.staleTimer != nil {
		sc.staleTimer.Stop()
		sc.staleTimer = nil
	}
	sc.staleMu.Unlock()
	sc.persistMu.Lock()
	if sc.persistTimer != nil {
		sc.persistTimer.Stop()
		sc.persistTimer = nil
	}
	sc.persistMu.Unlock()
}

func (sc *SamplingCoordinator) SetTrayUpdater(cb func(primary, secondary, combined string, visible bool)) {
	sc.mu.Lock()
	sc.trayCb = cb
	sc.lastTrayText = "\x00"
	sc.mu.Unlock()
	sc.pushTrayLabel()
}

func (sc *SamplingCoordinator) SetDemand(d SamplingDemand) {
	sc.mu.Lock()
	sc.demand = d
	sc.mu.Unlock()
	sc.pushTrayLabel()
}

func (sc *SamplingCoordinator) Demand() SamplingDemand {
	sc.mu.RLock()
	defer sc.mu.RUnlock()
	return sc.demand
}

func (sc *SamplingCoordinator) StatusLayout() StatusLayoutConfig {
	sc.mu.RLock()
	defer sc.mu.RUnlock()
	return sc.layout
}

func (sc *SamplingCoordinator) SaveStatusLayout(next StatusLayoutConfig) (StatusLayoutConfig, error) {
	defaults := DefaultStatusLayout()
	next.Version = 3
	if next.Accent == "" {
		next.Accent = "blue"
	}
	next.BarOrder = monitor.NormalizeBarOrder(next.BarOrder)
	if len(next.Rows) != 2 {
		next.Rows = defaults.Rows
	} else {
		next.Rows = monitor.Layout{Rows: next.Rows}.Normalized().Rows
	}
	if len(next.FloatRows) != 2 {
		next.FloatRows = defaults.FloatRows
	} else {
		next.FloatRows = monitor.Layout{Rows: next.FloatRows}.Normalized().Rows
	}
	if next.EnabledMetrics == nil {
		next.EnabledMetrics = defaults.EnabledMetrics
	}
	if next.FloatEnabledMetrics == nil {
		next.FloatEnabledMetrics = defaults.FloatEnabledMetrics
	}
	if next.CompressionMode == "" {
		next.CompressionMode = "auto"
	}
	if next.LabelMode == "" {
		next.LabelMode = "icon"
	}
	if next.ColorMode == "" {
		next.ColorMode = "anomaly"
	}
	p := filepath.Join(sc.eng.DataDir, "state", "status-layout.json")
	if err := safety.WriteJSONAtomic(p, &next); err != nil {
		return next, err
	}
	sc.mu.Lock()
	sc.layout = next
	sc.lastTrayText = "\x00"
	sc.mon.lastKey = ""
	sc.mu.Unlock()
	sc.pushTrayLabel()
	sc.notifyMonitor()
	return next, nil
}

func (sc *SamplingCoordinator) loadStatusLayout() {
	p := filepath.Join(sc.eng.DataDir, "state", "status-layout.json")
	var loaded StatusLayoutConfig
	if err := safety.ReadJSON(p, &loaded); err == nil && loaded.Version == 3 {
		defaults := DefaultStatusLayout()
		loaded.BarOrder = monitor.NormalizeBarOrder(loaded.BarOrder)
		if len(loaded.Rows) != 2 {
			loaded.Rows = defaults.Rows
		} else {
			loaded.Rows = monitor.Layout{Rows: loaded.Rows}.Normalized().Rows
		}
		if len(loaded.FloatRows) != 2 {
			loaded.FloatRows = defaults.FloatRows
		} else {
			loaded.FloatRows = monitor.Layout{Rows: loaded.FloatRows}.Normalized().Rows
		}
		if loaded.EnabledMetrics == nil {
			loaded.EnabledMetrics = defaults.EnabledMetrics
		}
		if loaded.FloatEnabledMetrics == nil {
			loaded.FloatEnabledMetrics = defaults.FloatEnabledMetrics
		}
		if loaded.CompressionMode == "" {
			loaded.CompressionMode = "auto"
		}
		if loaded.LabelMode == "" {
			loaded.LabelMode = "icon"
		}
		if loaded.ColorMode == "" {
			loaded.ColorMode = "anomaly"
		}
		if loaded.Accent == "" {
			loaded.Accent = "blue"
		}
		sc.layout = loaded
	}
}

func (sc *SamplingCoordinator) viewCachePath() string {
	if sc == nil || sc.eng == nil || sc.eng.DataDir == "" {
		return ""
	}
	return filepath.Join(sc.eng.DataDir, "state", "view-cache.json")
}

func (sc *SamplingCoordinator) loadPersistedViewCache() {
	cachePath := sc.viewCachePath()
	if cachePath == "" {
		return
	}
	var cached persistedViewCache
	if err := safety.ReadJSON(cachePath, &cached); err != nil || cached.Version != 1 {
		return
	}
	staleStamp := time.Now().Add(-10 * time.Minute)
	sc.mu.Lock()
	if cached.Storage != nil {
		sc.storageSnap = cached.Storage
		sc.storageAt = staleStamp
	}
	if cached.Fleet != nil {
		sc.fleetProj = cached.Fleet
		sc.fleetAgents = cached.Agents
		sc.fleetAt = staleStamp
	}
	if cached.Sync != nil {
		sc.syncSnap = cached.Sync
		sc.syncAt = staleStamp
	}
	if cached.Memory != nil {
		sc.memSnap = cached.Memory
		sc.memAt = staleStamp
	}
	sc.mu.Unlock()
}

func (sc *SamplingCoordinator) schedulePersistViewCache() {
	if sc == nil || sc.eng == nil || sc.eng.DataDir == "" {
		return
	}
	select {
	case <-sc.stopCh:
		return
	default:
	}
	sc.persistMu.Lock()
	defer sc.persistMu.Unlock()
	if sc.persistTimer != nil {
		sc.persistTimer.Stop()
	}
	sc.persistTimer = time.AfterFunc(450*time.Millisecond, func() {
		select {
		case <-sc.stopCh:
			return
		default:
		}
		cachePath := sc.viewCachePath()
		if cachePath == "" {
			return
		}
		sc.mu.RLock()
		snap := persistedViewCache{
			Version: 1,
			SavedAt: time.Now().UTC(),
			Storage: sc.storageSnap,
			Fleet:   sc.fleetProj,
			Agents:  sc.fleetAgents,
			Sync:    sc.syncSnap,
			Memory:  sc.memSnap,
		}
		sc.mu.RUnlock()
		_ = safety.WriteJSONAtomic(cachePath, &snap)
	})
}

func (sc *SamplingCoordinator) notifyInvalidated(scopes ...string) {
	sc.mu.RLock()
	notify := sc.workspaceInvalidated
	sc.mu.RUnlock()
	if notify != nil {
		notify(scopes)
	}
}

func (sc *SamplingCoordinator) RecordError(src HealthSource, err error) {
	if err == nil {
		sc.RecoverSource(src)
		return
	}
	sc.mu.Lock()
	defer sc.mu.Unlock()
	msg := err.Error()
	if prev, ok := sc.issues[src]; ok && prev.Message == msg {
		return
	}
	sc.issues[src] = HealthIssue{
		Source:     src,
		Message:    msg,
		OccurredAt: time.Now().Format("15:04:05"),
	}
}

func (sc *SamplingCoordinator) RecoverSource(src HealthSource) {
	sc.mu.Lock()
	delete(sc.issues, src)
	sc.mu.Unlock()
}

func (sc *SamplingCoordinator) HealthIssues() []HealthIssue {
	sc.mu.RLock()
	defer sc.mu.RUnlock()
	order := []HealthSource{HealthRuntime, HealthStorage, HealthDocker, HealthFleet, HealthSync, HealthRemote, HealthOperation}
	var out []HealthIssue
	for _, s := range order {
		if iss, ok := sc.issues[s]; ok {
			out = append(out, iss)
		}
	}
	return out
}

func (sc *SamplingCoordinator) OnWorkspaceInvalidated(callback func([]string)) {
	sc.mu.Lock()
	sc.workspaceInvalidated = callback
	sc.mu.Unlock()
}

func (sc *SamplingCoordinator) RefreshRemoteAlerts() {
	if sc == nil || sc.eng == nil || sc.eng.SSH == nil {
		return
	}
	alerts := sc.eng.SSH.HostAlertSummary()
	if len(alerts) > 0 {
		sc.RecordError(HealthRemote, fmt.Errorf("%s", strings.Join(alerts, "；")))
	} else {
		sc.RecoverSource(HealthRemote)
	}
}

func (sc *SamplingCoordinator) Invalidate(scopes ...string) {
	refreshSSH := false
	sc.mu.Lock()
	for _, s := range scopes {
		switch s {
		case "runtime":
			sc.rtAt = time.Time{}
			sc.rtGen++
		case "storage":
			sc.storageAt = time.Time{}
			sc.dockerAt = time.Time{}
			sc.auditFallbackLoaded = false
		case "docker":
			sc.dockerAt = time.Time{}
		case "fleet":
			sc.fleetAt = time.Time{}
			sc.fleetGen++
			if sc.eng != nil && sc.eng.Projects != nil {
				sc.eng.Projects.ClearArtifactCache()
			}
		case "sync":
			sc.syncAt = time.Time{}
		case "memory":
			sc.memAt = time.Time{}
		case "ssh":
			refreshSSH = true
		case "all":
			sc.rtAt = time.Time{}
			sc.rtGen++
			sc.storageAt = time.Time{}
			sc.auditFallbackLoaded = false
			sc.fleetAt = time.Time{}
			sc.fleetGen++
			sc.syncAt = time.Time{}
			sc.memAt = time.Time{}
			sc.dockerAt = time.Time{}
			if sc.eng != nil && sc.eng.Projects != nil {
				sc.eng.Projects.ClearArtifactCache()
			}
			refreshSSH = true
		}
	}
	notify := sc.workspaceInvalidated
	sc.mu.Unlock()
	if refreshSSH {
		sc.RefreshRemoteAlerts()
	}
	if notify != nil {
		notify(scopes)
	}
}

// MarkStale 把视图标记为过期，并在 staleNotifyWindow 内合并成一次推送。
// 与 Invalidate 不同，它不清产物缓存，供后台异步结果（如产物大小测量完成）使用；
// 用户手动刷新和配置变更仍走 Invalidate。
func (sc *SamplingCoordinator) MarkStale(scopes ...string) {
	sc.mu.Lock()
	for _, s := range scopes {
		switch s {
		case "runtime":
			sc.rtAt = time.Time{}
			sc.rtGen++
		case "storage":
			sc.storageAt = time.Time{}
		case "fleet":
			sc.fleetAt = time.Time{}
			sc.fleetGen++
		case "sync":
			sc.syncAt = time.Time{}
		case "memory":
			sc.memAt = time.Time{}
		}
	}
	sc.mu.Unlock()

	sc.staleMu.Lock()
	defer sc.staleMu.Unlock()
	if sc.staleScopes == nil {
		sc.staleScopes = map[string]struct{}{}
	}
	for _, s := range scopes {
		sc.staleScopes[s] = struct{}{}
	}
	if sc.staleTimer != nil {
		return
	}
	sc.staleTimer = time.AfterFunc(staleNotifyWindow, sc.flushStale)
}

func (sc *SamplingCoordinator) flushStale() {
	sc.staleMu.Lock()
	scopes := make([]string, 0, len(sc.staleScopes))
	for s := range sc.staleScopes {
		scopes = append(scopes, s)
	}
	sc.staleScopes = nil
	sc.staleTimer = nil
	sc.staleMu.Unlock()
	select {
	case <-sc.stopCh:
		return
	default:
	}
	if len(scopes) > 0 {
		sc.notifyInvalidated(scopes...)
	}
}

func (sc *SamplingCoordinator) doCoalesced(key string, fn func() (any, error)) (any, error) {
	sc.mu.Lock()
	if c, ok := sc.inflight[key]; ok {
		sc.mu.Unlock()
		c.wg.Wait()
		return c.val, c.err
	}
	c := &inflightCall{}
	c.wg.Add(1)
	sc.inflight[key] = c
	sc.mu.Unlock()

	c.val, c.err = fn()
	c.wg.Done()

	sc.mu.Lock()
	delete(sc.inflight, key)
	sc.mu.Unlock()
	return c.val, c.err
}

func (sc *SamplingCoordinator) GetRuntime(ctx context.Context, fresh bool) (supervisor.RuntimeSnapshot, error) {
	sc.mu.RLock()
	cached := sc.rtSnap
	sampledAt := sc.rtAt
	age := time.Since(sc.rtAt)
	paused := sc.demand.ProcessPaused
	fg := sc.demand.WindowVisible || sc.demand.PopoverVisible || sc.demand.StatusBarVisible
	sc.mu.RUnlock()

	ttl := 2500 * time.Millisecond
	if !fg {
		ttl = 20 * time.Second
	}
	// rtAt 为零表示被显式失效（Invalidate/MarkStale）且尚未重扫：
	// 此时旧快照必须视为不可用（例如进程刚被结束、端口已释放），
	// 不能再走缓存或 stale-while-revalidate，否则失效语义被架空。
	invalidated := cached != nil && sampledAt.IsZero()
	if !fresh && cached != nil && !invalidated && (paused || age < ttl) {
		return *cached, nil
	}
	if !fresh && cached != nil && !invalidated && age >= ttl {
		// Stale-while-revalidate：立即返回旧快照，后台合并刷新；
		// 后台刷新完成后推送失效，让前端收敛到新数据（与 storage/docker 一致）。
		go func() {
			bgCtx, cancel := context.WithTimeout(telemetry.WithSilentPoll(context.Background()), 10*time.Second)
			defer cancel()
			if _, err := sc.refreshRuntime(bgCtx); err == nil {
				sc.notifyInvalidated("runtime")
			}
		}()
		return *cached, nil
	}
	return sc.refreshRuntime(ctx)
}

func (sc *SamplingCoordinator) noteManagedRunningKey(serviceKey string) {
	sc.mu.Lock()
	known := sc.fleetServiceKeyKnown
	changed := known && sc.lastFleetServiceKey != serviceKey
	sc.fleetServiceKeyKnown = true
	sc.lastFleetServiceKey = serviceKey
	sc.mu.Unlock()
	if changed {
		// 运行态来源已经变化（启动成功、停止、崩溃或被外部结束）：标记 runtime/舰队视图过期，由守护进程推送失效，不要求前端轮询。
		sc.MarkStale("runtime", "fleet")
	}
}

func (sc *SamplingCoordinator) refreshRuntime(ctx context.Context) (supervisor.RuntimeSnapshot, error) {
	// 合流键携带失效代数：Invalidate 之前启动的扫描读的是变更前的系统状态
	// （如进程尚未结束时的连接表），fresh 读取绝不能合流进去，
	// 否则 StopUnregistered 这类写操作的返回快照本身就带着已死端口。
	sc.mu.RLock()
	gen := sc.rtGen
	sc.mu.RUnlock()
	v, err := sc.doCoalesced(fmt.Sprintf("runtime/%d", gen), func() (any, error) {
		return sc.eng.Supervisor.RuntimeOverview(ctx)
	})
	if err != nil {
		sc.RecordError(HealthRuntime, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	sc.RecoverSource(HealthRuntime)
	snap := v.(supervisor.RuntimeSnapshot)
	runningKeys := make([]string, 0, len(snap.ManagedServices))
	for _, svc := range snap.ManagedServices {
		if svc.Running {
			runningKeys = append(runningKeys, fmt.Sprintf("%s/%s/%d", svc.ProjectID, svc.Name, svc.PID))
		}
	}
	serviceKey := strings.Join(runningKeys, ";")
	sc.mu.Lock()
	if sc.rtGen == gen {
		// 扫描期间未发生新的失效才装填缓存；否则结果已经过期，丢弃并保留零时间戳，
		// 让下一次读取同步重扫。
		sc.rtSnap = &snap
		sc.rtAt = time.Now()
	}
	sc.mu.Unlock()
	sc.noteManagedRunningKey(serviceKey)
	sc.pushTrayLabel()
	return snap, nil
}

func (sc *SamplingCoordinator) GetStorage(ctx context.Context, fresh, measureCaches bool) (StorageWorkspaceView, error) {
	sc.mu.RLock()
	cached := sc.storageSnap
	sampledAt := sc.storageAt
	sc.mu.RUnlock()

	if !fresh && cached != nil && !sampledAt.IsZero() {
		if time.Since(sampledAt) >= 45*time.Second {
			go func() {
				bgCtx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
				defer cancel()
				if _, err := sc.refreshStorage(bgCtx, false, measureCaches); err == nil {
					sc.notifyInvalidated("storage")
				}
			}()
		}
		// 快照里的归类结果可以沿用，剩余空间每次现读（一次系统调用），
		// 否则 Berth 之外的删改要等下一轮后台重检才反映出来。
		view := *cached
		view.Placement.Disks = placement.RefreshDiskFree(ctx, view.Placement.Disks)
		if live, ok := placement.LiveFreeGB(view.Placement.HotRoot); ok {
			view.Placement.HotFreeGB = float64(int(live*10+0.5)) / 10
		}
		return view, nil
	}
	return sc.refreshStorage(ctx, fresh, measureCaches)
}

func (sc *SamplingCoordinator) refreshStorage(ctx context.Context, freshAudit, measureCaches bool) (StorageWorkspaceView, error) {
	v, err := sc.doCoalesced("storage", func() (any, error) {
		return sc.eng.computeStorageWorkspace(ctx, freshAudit, measureCaches)
	})
	if err != nil {
		sc.RecordError(HealthStorage, err)
		return StorageWorkspaceView{}, err
	}
	sc.RecoverSource(HealthStorage)
	res := v.(StorageWorkspaceView)
	if !res.Docker.Available && res.Docker.UnavailableReason != "" {
		sc.RecordError(HealthDocker, fmt.Errorf("%s", res.Docker.UnavailableReason))
	} else {
		sc.RecoverSource(HealthDocker)
	}
	dk := docker.Inventory{
		Available:         res.Docker.Available,
		UnavailableReason: res.Docker.UnavailableReason,
		Identity:          res.Docker.Identity,
		Containers:        res.Docker.Containers,
	}
	sc.mu.Lock()
	sc.storageSnap = &res
	sc.storageAt = time.Now()
	sc.dockerSnap = &dk
	sc.dockerAt = sc.storageAt
	sc.mu.Unlock()
	sc.schedulePersistViewCache()
	sc.pushTrayLabel()
	return res, nil
}

// GetDocker 只读容器列表，供本机页使用；不触发磁盘审计、项目扫描和工具缓存测量。
func (sc *SamplingCoordinator) GetDocker(ctx context.Context, fresh bool) (docker.Inventory, error) {
	sc.mu.RLock()
	cached := sc.dockerSnap
	sampledAt := sc.dockerAt
	sc.mu.RUnlock()

	if !fresh && cached != nil && !sampledAt.IsZero() {
		if time.Since(sampledAt) >= 15*time.Second {
			go func() {
				bgCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				if _, err := sc.refreshDocker(bgCtx); err == nil {
					sc.notifyInvalidated("docker")
				}
			}()
		}
		return *cached, nil
	}
	return sc.refreshDocker(ctx)
}

func (sc *SamplingCoordinator) refreshDocker(ctx context.Context) (docker.Inventory, error) {
	v, err := sc.doCoalesced("docker", func() (any, error) {
		return sc.eng.Docker.Containers(ctx, "")
	})
	if err != nil {
		sc.RecordError(HealthDocker, err)
		return docker.Inventory{}, err
	}
	inv := v.(docker.Inventory)
	if !inv.Available && inv.UnavailableReason != "" {
		sc.RecordError(HealthDocker, fmt.Errorf("%s", inv.UnavailableReason))
	} else {
		sc.RecoverSource(HealthDocker)
	}
	sc.mu.Lock()
	sc.dockerSnap = &inv
	sc.dockerAt = time.Now()
	sc.mu.Unlock()
	return inv, nil
}

func (sc *SamplingCoordinator) GetFleet(ctx context.Context, fresh bool) ([]projects.ProjectSummary, []config.AgentCommandSpec, error) {
	sc.mu.RLock()
	hasCached := sc.fleetProj != nil
	proj := sc.fleetProj
	agents := sc.fleetAgents
	sampledAt := sc.fleetAt
	sc.mu.RUnlock()

	if !fresh && hasCached && !sampledAt.IsZero() {
		if time.Since(sampledAt) >= 30*time.Second {
			go func() {
				bgCtx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
				defer cancel()
				if _, _, err := sc.refreshFleet(bgCtx, false); err == nil {
					sc.notifyInvalidated("fleet")
				}
			}()
		}
		return proj, agents, nil
	}
	return sc.refreshFleet(ctx, fresh)
}

func (sc *SamplingCoordinator) refreshFleet(ctx context.Context, clearArt bool) ([]projects.ProjectSummary, []config.AgentCommandSpec, error) {
	if clearArt && sc.eng != nil && sc.eng.Projects != nil {
		sc.eng.Projects.ClearArtifactCache()
	}
	type fleetPair struct {
		p []projects.ProjectSummary
		a []config.AgentCommandSpec
	}
	compute := sc.fleetComputeFn
	if compute == nil {
		compute = sc.eng.computeFleetWorkspace
	}
	const maxAttempts = 4
	for attempt := 0; attempt < maxAttempts; attempt++ {
		sc.mu.RLock()
		gen := sc.fleetGen
		sc.mu.RUnlock()

		v, err := sc.doCoalesced(fmt.Sprintf("fleet/%d", gen), func() (any, error) {
			p, a, e := compute(ctx)
			return fleetPair{p: p, a: a}, e
		})
		if err != nil {
			sc.RecordError(HealthFleet, err)
			return nil, nil, err
		}
		sc.RecoverSource(HealthFleet)
		fp := v.(fleetPair)

		sc.mu.Lock()
		if sc.fleetGen == gen {
			sc.fleetProj = fp.p
			sc.fleetAgents = fp.a
			sc.fleetAt = time.Now()
			sc.mu.Unlock()
			sc.schedulePersistViewCache()
			return fp.p, fp.a, nil
		}
		if !sc.fleetAt.IsZero() && sc.fleetProj != nil {
			latestP := append([]projects.ProjectSummary(nil), sc.fleetProj...)
			latestA := append([]config.AgentCommandSpec(nil), sc.fleetAgents...)
			sc.mu.Unlock()
			return latestP, latestA, nil
		}
		sc.mu.Unlock()
		if ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
	}
	staleErr := fmt.Errorf("项目列表在连续扫描期间发生并发变更，请重试")
	sc.RecordError(HealthFleet, staleErr)
	return nil, nil, staleErr
}

func (sc *SamplingCoordinator) GetSync(ctx context.Context, fresh bool) (SyncWorkspaceView, error) {
	sc.mu.RLock()
	cached := sc.syncSnap
	sampledAt := sc.syncAt
	sc.mu.RUnlock()

	if !fresh && cached != nil && !sampledAt.IsZero() {
		if time.Since(sampledAt) >= 25*time.Second {
			go func() {
				bgCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				if _, err := sc.refreshSync(bgCtx); err == nil {
					sc.notifyInvalidated("sync")
				}
			}()
		}
		return *cached, nil
	}
	return sc.refreshSync(ctx)
}

func (sc *SamplingCoordinator) refreshSync(ctx context.Context) (SyncWorkspaceView, error) {
	v, err := sc.doCoalesced("sync", func() (any, error) {
		return sc.eng.computeSyncWorkspace(ctx)
	})
	if err != nil {
		sc.RecordError(HealthSync, err)
		return SyncWorkspaceView{}, err
	}
	sc.RecoverSource(HealthSync)
	res := v.(SyncWorkspaceView)
	sc.mu.Lock()
	sc.syncSnap = &res
	sc.syncAt = time.Now()
	sc.mu.Unlock()
	sc.schedulePersistViewCache()
	return res, nil
}

func (sc *SamplingCoordinator) GetMemory(ctx context.Context, fresh bool) (placement.MemorySample, error) {
	sc.mu.RLock()
	cached := sc.memSnap
	age := time.Since(sc.memAt)
	sc.mu.RUnlock()

	if !fresh && cached != nil {
		if age >= 20*time.Second {
			go func() {
				bgCtx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
				defer cancel()
				if _, err := sc.refreshMemory(bgCtx); err == nil {
					sc.notifyInvalidated("memory")
				}
			}()
		}
		return *cached, nil
	}
	return sc.refreshMemory(ctx)
}

func (sc *SamplingCoordinator) refreshMemory(ctx context.Context) (placement.MemorySample, error) {
	v, err := sc.doCoalesced("memory", func() (any, error) {
		return sc.eng.Placement.SampleMemory(ctx)
	})
	if err != nil {
		return placement.MemorySample{}, err
	}
	ms := v.(placement.MemorySample)
	sc.mu.Lock()
	sc.memSnap = &ms
	sc.memAt = time.Now()
	sc.mu.Unlock()
	sc.schedulePersistViewCache()
	return ms, nil
}

// FastCounts 纯内存 0ms 读取顶栏与状态栏摘要，绝不阻塞或拉起子进程
func (sc *SamplingCoordinator) FastCounts() (runningCnt, unregCnt, conflictCnt int, hotFreeGB, minFreeGB float64, placeState string, syncReady bool, ahead, behind int) {
	sc.mu.RLock()
	rt := sc.rtSnap
	st := sc.storageSnap
	sy := sc.syncSnap
	cachedAud := sc.auditFallback
	audLoaded := sc.auditFallbackLoaded
	sc.mu.RUnlock()

	hotFreeGB = -1
	minFreeGB = 200
	placeState = "ok"
	if rt != nil {
		runningCnt = rt.RunningCount
		unregCnt = len(rt.Unregistered)
		conflictCnt = len(rt.ConflictPorts)
	}
	hotRoot := ""
	if st != nil {
		hotRoot = st.Placement.HotRoot
		hotFreeGB = st.Placement.HotFreeGB
		minFreeGB = st.Placement.MinFreeGB
		placeState = st.Placement.Status
	} else {
		if !audLoaded {
			// 冷启动时读一次磁盘检查缓存拿热盘位置与状态并记住，避免每次采样重复读 JSON
			var loaded placement.PlacementAudit
			err := safety.ReadJSON(filepath.Join(sc.eng.DataDir, "state", "placement-audit.json"), &loaded)
			sc.mu.Lock()
			if !sc.auditFallbackLoaded {
				if err == nil {
					cp := loaded
					sc.auditFallback = &cp
				} else {
					sc.auditFallback = nil
				}
				sc.auditFallbackLoaded = true
			}
			cachedAud = sc.auditFallback
			sc.mu.Unlock()
		}
		if cachedAud != nil {
			hotRoot = cachedAud.HotRoot
			hotFreeGB = cachedAud.HotFreeGB
			minFreeGB = cachedAud.MinFreeGB
			placeState = cachedAud.Status
		}
	}
	// 剩余空间不信快照或缓存里的旧数，每次现读（一次系统调用）；冷启动尚无 hot_root 时兜底系统根盘
	if strings.TrimSpace(hotRoot) == "" {
		if runtime.GOOS == "windows" {
			if sd := strings.TrimSpace(os.Getenv("SystemDrive")); sd != "" {
				hotRoot = sd + `\`
			} else {
				hotRoot = `C:\`
			}
		} else {
			hotRoot = "/"
		}
	}
	if live, ok := placement.LiveFreeGB(hotRoot); ok {
		hotFreeGB = float64(int(live*10+0.5)) / 10
	}
	if sy != nil {
		syncReady = sy.Sync.Initialized && !sy.Sync.HasConflict
		ahead = sy.Sync.Ahead
		behind = sy.Sync.Behind
	}
	return
}

func (sc *SamplingCoordinator) TraySnapshot(ctx context.Context) TrayPopoverSnapshot {
	rt, _ := sc.GetRuntime(ctx, false)
	var running []supervisor.ManagedServiceView
	for _, s := range rt.ManagedServices {
		if s.Running {
			running = append(running, s)
		}
	}
	unreg := rt.Unregistered
	if len(unreg) > 4 {
		unreg = unreg[:4]
	}

	trends := sc.recentTrends()
	sc.mu.RLock()
	cpuPct, memPct := sc.vital.CPUPercent, sc.vital.MemPercent
	var wslMB float64
	if sc.memSnap != nil {
		wslMB = sc.memSnap.VmmemWSLMB
	}
	sc.mu.RUnlock()

	_, _, _, hotFree, _, _, _, _, _ := sc.FastCounts()
	pLine, sLine := sc.StatusLines()

	return TrayPopoverSnapshot{
		Connected:       true,
		CPUPercent:      cpuPct,
		MemPercent:      memPct,
		VmmemWSLMB:      wslMB,
		HotFreeGB:       hotFree,
		RunningServices: running,
		TopUnregistered: unreg,
		Trends:          trends,
		PrimaryLine:     pLine,
		SecondaryLine:   sLine,
		HealthIssues:    sc.HealthIssues(),
	}
}

func (sc *SamplingCoordinator) vitalsLoop() {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()

	sc.sampleVitalOnce()
	tick := 0
	for {
		select {
		case <-sc.stopCh:
			return
		case <-ticker.C:
			if sc.eng != nil && sc.eng.Supervisor != nil {
				sc.noteManagedRunningKey(sc.eng.Supervisor.ManagedRunningKey())
			}
			sc.mu.RLock()
			interactive := sc.demand.WindowVisible || sc.demand.PopoverVisible
			active := interactive || sc.demand.StatusBarVisible
			popOpen := sc.demand.PopoverVisible
			sc.mu.RUnlock()
			if !active {
				continue
			}
			tick++
			skip := sc.sampleEvery()
			if skip == 0 {
				continue
			}
			if !interactive {
				// Strip-only mode can sample at lower frequency while keeping readouts live.
				skip = max(skip, 3)
			}
			if tick%skip != 0 {
				continue
			}
			needDiskIO := interactive || sc.hasEnabledMetric("disk")
			sc.sampleVitalOnceWith(needDiskIO)
			sc.maybeSampleRemoteHosts(tick)
			if popOpen {
				bgCtx, cancel := context.WithTimeout(telemetry.WithSilentPoll(context.Background()), 4*time.Second)
				_, _ = sc.GetRuntime(bgCtx, false)
				cancel()
			}
		}
	}
}

func (sc *SamplingCoordinator) maybeSampleRemoteHosts(tick int) {
	if sc.eng == nil || sc.eng.SSH == nil {
		return
	}
	sc.mu.RLock()
	dem := sc.demand
	sc.mu.RUnlock()

	viewingHosts := dem.WindowVisible && dem.HasWorkspace("hosts")
	maxAge := 60 * time.Second
	if viewingHosts {
		maxAge = 5 * time.Second
	} else if tick%30 != 0 {
		return
	} else if tick%3 != 0 {
		// unreachable branch guard
	}
	if viewingHosts && tick%3 != 0 {
		return
	}

	sc.sshProbeBusy.Lock()
	if sc.sshProbing {
		sc.sshProbeBusy.Unlock()
		return
	}
	sc.sshProbing = true
	sc.sshProbeBusy.Unlock()

	go func() {
		defer func() {
			sc.sshProbeBusy.Lock()
			sc.sshProbing = false
			sc.sshProbeBusy.Unlock()
		}()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		sc.eng.SSH.ProbeDueHosts(ctx, maxAge, true)
		alerts := sc.eng.SSH.HostAlertSummary()
		if len(alerts) > 0 {
			sc.RecordError(HealthRemote, fmt.Errorf("%s", strings.Join(alerts, "；")))
		} else {
			sc.RecoverSource(HealthRemote)
		}
	}()
}

func (sc *SamplingCoordinator) hasEnabledMetric(metric string) bool {
	sc.mu.RLock()
	defer sc.mu.RUnlock()
	for _, m := range sc.layout.EnabledMetrics {
		if m == metric {
			return true
		}
	}
	for _, m := range sc.layout.FloatEnabledMetrics {
		if m == metric {
			return true
		}
	}
	return false
}

func (sc *SamplingCoordinator) sampleVitalOnce() {
	sc.sampleVitalOnceWith(true)
}

func (sc *SamplingCoordinator) sampleVitalOnceWith(sampleDisk bool) {
	now := time.Now()
	var cpuVal, memVal float64

	if pcts, err := cpu.Percent(0, false); err == nil && len(pcts) > 0 {
		cpuVal = pcts[0]
	}
	if vm, err := mem.VirtualMemory(); err == nil && vm != nil {
		memVal = vm.UsedPercent
	}
	var curNet, curSent uint64
	if rx, tx, ok := readNetIOBytes(); ok {
		curNet, curSent = rx, tx
	}
	var curDisk, curWrite uint64
	var diskSampled bool
	if sampleDisk {
		if dio, err := disk.IOCounters(); err == nil {
			for _, v := range dio {
				curDisk += v.ReadBytes
				curWrite += v.WriteBytes
			}
			diskSampled = true
		}
	}
	batPct, batCharging := readBattery()

	sc.mu.Lock()
	pt := VitalTrendPoint{Timestamp: now.Unix(), CPUPercent: cpuVal, MemPercent: memVal}
	// Rates need a previous counter; until then (and for unsampled disk IO)
	// the history stores null instead of a fake 0.
	values := []float64{cpuVal, memVal, math.NaN(), math.NaN(), math.NaN(), math.NaN()}
	if !sc.lastVitalTs.IsZero() {
		dt := now.Sub(sc.lastVitalTs).Seconds()
		pt.NetRecvBps = monitor.Rate(sc.lastNetBytes, curNet, dt)
		pt.NetSentBps = monitor.Rate(sc.lastNetSent, curSent, dt)
		values[monitor.LocalNetRxBps], values[monitor.LocalNetTxBps] = pt.NetRecvBps, pt.NetSentBps
		if diskSampled {
			pt.DiskReadBps = monitor.Rate(sc.lastDiskRead, curDisk, dt)
			pt.DiskWriteBps = monitor.Rate(sc.lastDiskWrit, curWrite, dt)
			values[monitor.LocalDiskReadBps], values[monitor.LocalDiskWriteBps] = pt.DiskReadBps, pt.DiskWriteBps
		}
	}
	sc.lastNetBytes, sc.lastNetSent = curNet, curSent
	if diskSampled {
		sc.lastDiskRead, sc.lastDiskWrit = curDisk, curWrite
	}
	sc.lastVitalTs = now
	sc.batteryPct = batPct
	sc.batteryCharging = batCharging

	sc.vital = pt
	sc.mu.Unlock()
	sc.history().Record(monitor.HistoryLocalKey, monitor.LocalVitalsSpec, now, values...)

	budget := monitor.DefaultThresholds().SelfCPUMaxPct
	if snap, _ := sc.eng.Config.Snapshot(); snap != nil && snap.Monitor.SelfCPUMaxPct > 0 {
		budget = snap.Monitor.SelfCPUMaxPct
	}
	sc.sampleSelf(now, budget)
	monSnap := sc.MonitorSnapshot()
	sc.pushTrayLabelWith(&monSnap)
	sc.notifyMonitorWith(monSnap)
}

// StatusLines joins the two monitor rows; the brand name stands in when
// nothing is enabled.
func (sc *SamplingCoordinator) StatusLines() (string, string) {
	return sc.statusLinesFrom(sc.MonitorSnapshot())
}

func (sc *SamplingCoordinator) statusLinesFrom(monSnap monitor.Snapshot) (string, string) {
	lines := sc.MonitorLinesFrom(monSnap)
	first, second := monitor.JoinSegments(lines[0]), monitor.JoinSegments(lines[1])
	sc.mu.RLock()
	logo := sc.layout.ShowLogo
	sc.mu.RUnlock()
	if logo || (first == "" && second == "") {
		first = joinNonEmpty([]string{"Berth", first}, monitor.Separator)
	}
	return first, second
}

func (sc *SamplingCoordinator) pushTrayLabel() {
	sc.pushTrayLabelWith(nil)
}

func (sc *SamplingCoordinator) pushTrayLabelWith(monSnap *monitor.Snapshot) {
	sc.mu.RLock()
	cb := sc.trayCb
	ly := sc.layout
	dem := sc.demand
	sc.mu.RUnlock()
	if cb == nil {
		return
	}
	var p, s string
	if monSnap != nil {
		p, s = sc.statusLinesFrom(*monSnap)
	} else {
		p, s = sc.StatusLines()
	}
	visible := ly.Enabled && (ly.ShowWhileWindowOpen || !dem.WindowVisible)
	combined := p
	if s != "" {
		combined = p + " · " + s
	}
	key := fmt.Sprintf("%v|%s|%s", visible, p, s)

	sc.mu.Lock()
	if sc.lastTrayText == key {
		sc.mu.Unlock()
		return
	}
	sc.lastTrayText = key
	sc.mu.Unlock()

	cb(p, s, combined, visible)
}

func joinNonEmpty(parts []string, sep string) string {
	var out []string
	for _, p := range parts {
		if p != "" {
			out = append(out, p)
		}
	}
	if len(out) == 0 {
		return ""
	}
	res := out[0]
	for i := 1; i < len(out); i++ {
		res += sep + out[i]
	}
	return res
}

func isSafeLocalPort(port int) bool {
	return port >= 1 && port <= 65535
}

func dirExists(dir string) bool {
	st, err := os.Stat(dir)
	return err == nil && st.IsDir()
}
