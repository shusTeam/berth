package desktop

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"berth/internal/actionrun"
	"berth/internal/buildinfo"
	"berth/internal/clipboard"
	"berth/internal/config"
	"berth/internal/core"
	"berth/internal/dbview"
	"berth/internal/docker"
	"berth/internal/extplugin"
	"berth/internal/i18n"
	"berth/internal/placement"
	"berth/internal/pluginrt"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/skills"
	"berth/internal/sshbroker"
	"berth/internal/supervisor"
	bsync "berth/internal/sync"
	"berth/internal/telemetry"
	"berth/internal/updaterext"

	"github.com/wailsapp/wails/v3/pkg/application"
	"go.opentelemetry.io/otel/attribute"
)

type HeaderSummary struct {
	Version        string             `json:"version"`
	Platform       string             `json:"platform"`
	RunningCount   int                `json:"running_count"`
	UnregCount     int                `json:"unreg_count"`
	ConflictCount  int                `json:"conflict_count"`
	HotFreeGB      float64            `json:"hot_free_gb"`
	MinFreeGB      float64            `json:"min_free_gb"`
	PlacementState string             `json:"placement_state"`
	SyncReady      bool               `json:"sync_ready"`
	SyncAhead      int                `json:"sync_ahead"`
	SyncBehind     int                `json:"sync_behind"`
	ConfigErrorCnt int                `json:"config_error_cnt"`
	HealthIssues   []core.HealthIssue `json:"health_issues"`
	PendingNav     string             `json:"pending_nav,omitempty"`
}

type FleetResponse struct {
	Projects  []projects.ProjectSummary `json:"projects"`
	Agents    []config.AgentCommandSpec `json:"agents"`
	ScanRoots []string                  `json:"scan_roots"`
}

type Service struct {
	engine *core.Engine

	mu                sync.RWMutex
	app               *application.App
	window            *application.WebviewWindow
	popover           *application.WebviewWindow
	strips            any
	lazy              lazyWindows
	quitting          bool
	bridgeAudit       sync.Once
	pendingNav        string
	pendingDockBack   *DockBackPayload
	activityMu        sync.Mutex
	activityNotified  map[string]bool
	taskManagerOwners map[string]struct{}
	themeLoaded       bool
	themeDark         bool

	rightPaneMu        sync.Mutex
	rightPaneAnimSeq   uint64
	rightPaneAnimating bool
	rightPaneExpanded  bool
	rightPaneAnchor    windowGeometry
	rightPaneDeltaW    int
	rightPaneShiftX    int

	onLocaleChange func()
	sandbox        bool

	updaterMu       sync.Mutex
	updaterState    UpdaterSnapshot
	updaterPrefs    UpdaterPrefs
	updaterCancel   context.CancelFunc
	updaterCanceled bool
	updaterStopAuto chan struct{}
	updaterProvider *updaterext.GitHubManifestProvider
}

func NewService(engine *core.Engine) *Service {
	s := &Service{engine: engine}
	s.SyncLocaleFromAppearance()
	return s
}

func (s *Service) IsQuitting() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.quitting
}

func (s *Service) MarkQuitting() {
	s.mu.Lock()
	s.quitting = true
	s.mu.Unlock()
}

func (s *Service) Shutdown() {
	s.MarkQuitting()
	s.stopUpdaterLoop()
	s.closeMonitorStrips()
}

func (s *Service) RequestQuit() {
	s.MarkQuitting()
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app != nil {
		app.Quit()
	}
}

func (s *Service) ShowMainWindow() {
	s.ShowMainWindowTarget("")
}

func (s *Service) ShowMainWindowTarget(navTarget string) {
	s.mu.Lock()
	if navTarget != "" {
		s.pendingNav = navTarget
	}
	s.mu.Unlock()
	defer func() {
		if navTarget != "" {
			s.emitAlways("nav:requested", navTarget)
		}
	}()
	win := s.mainWindow()

	s.HidePopover()
	dem := s.engine.Sampler.Demand()
	dem.WindowVisible = true
	dem.PopoverVisible = false
	s.engine.Sampler.SetDemand(dem)
	s.applyStrips(s.appearance())

	if win == nil {
		return
	}
	_, span := s.engine.Telemetry.StartFlow(context.Background(), "打开界面")
	win.Show()
	win.Focus()
	span.End()
}

func (s *Service) WindowMinimise() {
	s.mu.RLock()
	win := s.window
	s.mu.RUnlock()
	if win != nil {
		win.Minimise()
	}
	dem := s.engine.Sampler.Demand()
	dem.WindowVisible = false
	s.engine.Sampler.SetDemand(dem)
	s.applyStrips(s.appearance())
}

func (s *Service) WindowToggleMaximise() bool {
	s.mu.RLock()
	win := s.window
	s.mu.RUnlock()
	if win == nil {
		return false
	}
	win.ToggleMaximise()
	return win.IsMaximised()
}

func (s *Service) WindowIsMaximised() bool {
	s.mu.RLock()
	win := s.window
	s.mu.RUnlock()
	if win == nil {
		return false
	}
	return win.IsMaximised()
}

func (s *Service) CloseMainWindow() {
	s.closeMainWindow("control")
}

func (s *Service) closeMainWindow(source string) {
	const flow = "关闭主窗口"
	policy := s.GetActivityPolicy().CloseBehavior
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), flow, attribute.String("window.source", source), attribute.String("window.close_behavior", policy))
	defer telemetry.EndSpan(span, nil)
	s.engine.Telemetry.Audit(ctx, flow, "requested", "main", "ok", map[string]string{"source": source, "close_behavior": policy})
	if policy == "quit" {
		s.RequestQuit()
		return
	}
	s.mu.RLock()
	win := s.window
	s.mu.RUnlock()
	if win != nil {
		win.Hide()
	}
	dem := s.engine.Sampler.Demand()
	dem.WindowVisible = false
	s.engine.Sampler.SetDemand(dem)
	s.applyStrips(s.appearance())
}

func (s *Service) SetSamplingDemand(windowVisible bool, activeWorkspace string, processPaused bool) {
	prior := s.engine.Sampler.Demand()
	s.engine.Sampler.SetDemand(core.SamplingDemand{
		StatusBarVisible: prior.StatusBarVisible,
		WindowVisible:    windowVisible,
		PopoverVisible:   prior.PopoverVisible,
		ActiveWorkspace:  activeWorkspace,
		ProcessPaused:    processPaused,
	})
	if prior.WindowVisible != windowVisible {
		s.applyStrips(s.appearance())
	}
}

func (s *Service) GetStatusLayout() core.StatusLayoutConfig {
	return s.engine.Sampler.StatusLayout()
}

func (s *Service) SetTaskManagerVisible(owner string, visible bool) {
	if owner != "main" {
		session, ok := strings.CutPrefix(owner, "tool/")
		if !ok || session == "" {
			return
		}
		regMu.Lock()
		defer regMu.Unlock()
		if visible {
			tool := toolWindowsBySession[session]
			if tool == nil || tool.closing {
				return
			}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !visible {
		delete(s.taskManagerOwners, owner)
		return
	}
	if s.taskManagerOwners == nil {
		s.taskManagerOwners = make(map[string]struct{})
	}
	s.taskManagerOwners[owner] = struct{}{}
}

func (s *Service) GetTaskManager() (core.TaskManagerView, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	return s.engine.TaskManager(ctx)
}

func (s *Service) RefreshTaskManager() error {
	snapshot, err := s.GetTaskManager()
	if err == nil {
		s.emitAlways("tasks:changed", snapshot)
	}
	return err
}

func (s *Service) SaveStatusLayout(cfg core.StatusLayoutConfig) (core.StatusLayoutConfig, error) {
	saved, err := s.engine.Sampler.SaveStatusLayout(cfg)
	if err == nil {
		s.applyStrips(s.appearance())
	}
	return saved, err
}

func localizePluginStates(states []pluginrt.State) []pluginrt.State {
	out := make([]pluginrt.State, len(states))
	for i, st := range states {
		cp := st
		switch cp.ID {
		case "sensors-nvidia":
			cp.Name = i18n.T("plugin.sensors-nvidia.name")
			cp.Description = i18n.T("plugin.sensors-nvidia.description")
			if strings.Contains(cp.Reason, "nvidia-smi") {
				cp.Reason = i18n.T("plugin.sensors-nvidia.missing")
			}
		case "sensors-lhm":
			cp.Name = i18n.T("plugin.sensors-lhm.name")
			cp.Description = i18n.T("plugin.sensors-lhm.description")
			if strings.Contains(cp.Reason, "berth-sensors-lhm.exe") {
				cp.Reason = i18n.T("plugin.sensors-lhm.missing")
			}
		case "sensors-darwin":
			cp.Name = i18n.T("plugin.sensors-darwin.name")
			cp.Description = i18n.T("plugin.sensors-darwin.description")
		}
		if cp.Status == pluginrt.Unsupported {
			cp.Reason = i18n.T("plugin.status.unsupported")
		} else if cp.Status == pluginrt.Pending && strings.HasPrefix(cp.Reason, "等待 ") {
			cp.Reason = i18n.T("plugin.status.waiting", strings.TrimPrefix(cp.Reason, "等待 "))
		}
		if len(cp.Settings) > 0 {
			settingsCopy := make([]pluginrt.Setting, len(cp.Settings))
			for j, setting := range cp.Settings {
				settingsCopy[j] = setting
				if setting.Key == "interval" && (cp.ID == "sensors-nvidia" || cp.ID == "sensors-lhm" || cp.ID == "sensors-darwin") {
					settingsCopy[j].Title = i18n.T("plugin." + cp.ID + ".interval")
				}
			}
			cp.Settings = settingsCopy
		}
		out[i] = cp
	}
	return out
}

func (s *Service) GetPlugins() []pluginrt.State { return localizePluginStates(s.engine.PluginStates()) }

// SetPlugin 开关插件或改它的设置；enabled 为 nil 表示只改设置。
func (s *Service) SetPlugin(id string, enabled *bool, config map[string]any) ([]pluginrt.State, error) {
	states, err := s.engine.SetPlugin(context.Background(), id, enabled, config, safety.ConfirmToken{Confirmed: true})
	return localizePluginStates(states), err
}

// GetMonitorSnapshot 读同一份设备监视数据；top 大于 0 时才遍历进程。
func (s *Service) GetMonitorSnapshot(top int) core.MonitorView {
	return s.engine.MonitorView(context.Background(), top)
}

func (s *Service) GetTrayPopover() core.TrayPopoverSnapshot {
	return s.engine.Sampler.TraySnapshot(context.Background())
}

// GetHeaderSummary 0ms 纯内存读取，绝不启动子进程或扫盘
func (s *Service) GetHeaderSummary() (HeaderSummary, error) {
	s.bridgeAudit.Do(func() {
		s.engine.Telemetry.Audit(context.Background(), "打开界面", "webview_bridge_ready", "desktop.Service.GetHeaderSummary", "ok", nil)
	})
	s.mu.Lock()
	nav := s.pendingNav
	s.pendingNav = ""
	s.mu.Unlock()
	summary := s.headerSummary()
	summary.PendingNav = nav
	return summary, nil
}

func (s *Service) headerSummary() HeaderSummary {
	runCnt, unregCnt, confCnt, hotFree, minFree, plState, syncReady, ahead, behind := s.engine.Sampler.FastCounts()
	_, diags := s.engine.Config.Snapshot()

	return HeaderSummary{
		Version:        buildinfo.Version,
		Platform:       runtime.GOOS,
		RunningCount:   runCnt,
		UnregCount:     unregCnt,
		ConflictCount:  confCnt,
		HotFreeGB:      hotFree,
		MinFreeGB:      minFree,
		PlacementState: plState,
		SyncReady:      syncReady,
		SyncAhead:      ahead,
		SyncBehind:     behind,
		ConfigErrorCnt: len(diags),
		HealthIssues:   s.engine.Sampler.HealthIssues(),
	}
}

func (s *Service) RetryHealthSource(source string) error {
	ctx := context.Background()
	switch core.HealthSource(source) {
	case core.HealthRuntime:
		_, err := s.engine.Sampler.GetRuntime(ctx, true)
		return err
	case core.HealthStorage, core.HealthDocker:
		_, err := s.engine.Sampler.GetStorage(ctx, true, true)
		return err
	case core.HealthFleet:
		_, _, err := s.engine.Sampler.GetFleet(ctx, true)
		return err
	case core.HealthSync:
		_, err := s.engine.Sampler.GetSync(ctx, true)
		return err
	default:
		s.engine.Sampler.RecoverSource(core.HealthSource(source))
		return nil
	}
}

func (s *Service) OpenLocalURL(port int) error {
	if port < 1 || port > 65535 {
		return safety.NewInvalidError("无效的本地端口号")
	}
	target := fmt.Sprintf("http://127.0.0.1:%d", port)
	return openBrowserTarget(target)
}

func (s *Service) OpenExternalURL(rawURL string) error {
	if len(rawURL) < 9 || rawURL[:8] != "https://" {
		return safety.NewInvalidError("仅支持打开 https:// 外部链接")
	}
	return openBrowserTarget(rawURL)
}

func openBrowserTarget(target string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", target)
	case "darwin":
		cmd = exec.Command("open", target)
	default:
		cmd = exec.Command("xdg-open", target)
	}
	return cmd.Start()
}

func (s *Service) OpenDirectory(dir string) error {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	st, err := os.Stat(abs)
	if err != nil || !st.IsDir() {
		return safety.NewInvalidError("目录不存在: " + abs)
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("explorer.exe", abs)
	case "darwin":
		cmd = exec.Command("open", abs)
	default:
		cmd = exec.Command("xdg-open", abs)
	}
	return cmd.Start()
}

func (s *Service) GetServiceStates() []supervisor.ManagedServiceView {
	return s.engine.Supervisor.ServiceStates(context.Background())
}

func (s *Service) GetRuntimeWorkspace(fresh bool) (supervisor.RuntimeSnapshot, error) {
	return s.engine.Sampler.GetRuntime(context.Background(), fresh)
}

// StartProject 由界面点击触发即视为确认启动；approveCommand 为真表示主人已在确认框里看过并批准未批准的启动命令。
func (s *Service) StartProject(projectID string, services []string, approveCommand bool) (supervisor.RuntimeSnapshot, error) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true, CommandApproved: approveCommand}
	if err := s.engine.StartProjectZeroConfig(ctx, projectID, services, tok); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime", "fleet")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) StopProject(projectID string) (supervisor.RuntimeSnapshot, error) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}
	if err := s.engine.Supervisor.StopProject(ctx, projectID, tok); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime", "fleet")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) StopService(projectID, serviceName string) (supervisor.RuntimeSnapshot, error) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}
	if err := s.engine.Supervisor.StopService(ctx, projectID, serviceName, tok); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime", "fleet")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) RestartService(projectID, serviceName string) (supervisor.RuntimeSnapshot, error) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}
	if err := s.engine.Supervisor.RestartService(ctx, projectID, serviceName, tok); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) GetServiceLogs(projectID, serviceName string, limit int) ([]string, error) {
	return s.engine.Supervisor.ServiceLogs(projectID, serviceName, limit)
}

func (s *Service) StopUnregistered(id safety.ProcessIdentity) (supervisor.RuntimeSnapshot, error) {
	ctx := context.Background()
	if err := s.engine.Supervisor.StopUnregisteredProcess(ctx, id, safety.ConfirmToken{Confirmed: true}); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) AdoptUnregistered(projectName, localPath, serviceName, command string, port int) (config.ProjectFile, error) {
	pf, err := s.engine.Supervisor.AdoptUnregisteredService(context.Background(), projectName, localPath, serviceName, command, port, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("runtime", "fleet", "sync")
	}
	return pf, err
}

func (s *Service) GetVolumeOverview() []placement.DiskGauge {
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), "读取卷容量")
	defer span.End()
	return s.engine.Placement.VolumeOverview(ctx)
}

func (s *Service) GetStorageWorkspace(freshAudit, measureCaches bool) (core.StorageWorkspaceView, error) {
	return s.engine.Sampler.GetStorage(context.Background(), freshAudit, measureCaches)
}

func (s *Service) ApplyPlacement(acceptIDs, declineIDs []string, hotRoot string, minFreeGB float64) (placement.PlacementAudit, error) {
	aud, err := s.engine.Placement.Apply(context.Background(), acceptIDs, declineIDs, hotRoot, minFreeGB, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		placement.InvalidateToolchainCache()
		s.engine.Sampler.Invalidate("storage")
	}
	return aud, err
}

func (s *Service) ApplyPlacementWithMode(acceptIDs, declineIDs []string, hotRoot string, minFreeGB float64, oldCacheMode string) (placement.PlacementAudit, error) {
	aud, err := s.engine.Placement.ApplyWithMode(context.Background(), acceptIDs, declineIDs, hotRoot, minFreeGB, oldCacheMode, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		placement.InvalidateToolchainCache()
		s.engine.Sampler.Invalidate("storage")
	}
	return aud, err
}

func (s *Service) CleanUserPath() (map[string]any, error) {
	res, err := s.engine.Placement.CleanUserPath(context.Background(), safety.ConfirmToken{Confirmed: true})
	if err == nil {
		placement.InvalidateToolchainCache()
		s.engine.Sampler.Invalidate("storage")
	}
	return res, err
}

func (s *Service) CleanUserEnvDuplicates() (map[string]any, error) {
	res, err := s.engine.Placement.CleanUserEnvDuplicates(context.Background(), safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("storage")
	}
	return res, err
}

func (s *Service) FixWSLConfig() (map[string]any, error) {
	res, err := s.engine.Placement.FixWSLConfig(context.Background(), safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("storage", "memory")
	}
	return res, err
}

func (s *Service) SampleMemory(fresh bool) (placement.MemorySample, error) {
	return s.engine.Sampler.GetMemory(context.Background(), fresh)
}

// GetDockerContainers 是本机页的轻量读取：只列容器，不连带存储审计与项目扫描。
func (s *Service) GetDockerContainers(fresh bool) (docker.Inventory, error) {
	return s.engine.Sampler.GetDocker(context.Background(), fresh)
}

func (s *Service) StartRecycle(items []core.RecycleItem, confirmed, idleConfirmed, disposableConfirmed bool) (actionrun.Run, error) {
	return s.engine.StartRecycle(context.Background(), items, safety.ConfirmToken{
		Confirmed: confirmed, IdleConfirmed: idleConfirmed, DisposableOK: disposableConfirmed,
	}, "桌面")
}

func (s *Service) ControlDockerContainer(ref, action string) (supervisor.RuntimeSnapshot, error) {
	ctx := context.Background()
	if _, err := s.engine.Docker.ControlContainer(ctx, "", ref, action, safety.ConfirmToken{Confirmed: true}); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Supervisor.InvalidateContainersCache()
	s.engine.Sampler.Invalidate("runtime", "storage", "fleet")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) GetDockerContainerLogs(ref string, limit int, sinceStart bool) ([]string, error) {
	res, err := s.engine.Docker.ContainerLogs(context.Background(), "", ref, limit, sinceStart)
	if err != nil {
		return nil, err
	}
	if lines, ok := res["lines"].([]string); ok {
		return lines, nil
	}
	return []string{}, nil
}

func (s *Service) GetProjectGate(target string, strict bool) (supervisor.GateCheckResponse, error) {
	rep, err := s.engine.Supervisor.GateCheck(context.Background(), target, strict)
	if err != nil && len(rep.Reports) > 0 {
		return rep, nil
	}
	return rep, err
}

func (s *Service) SaveProjectGate(in supervisor.AdoptGateInput) (config.ProjectFile, error) {
	pf, err := s.engine.Supervisor.AdoptGateContract(context.Background(), in, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("runtime", "fleet", "sync")
	}
	return pf, err
}

func (s *Service) GetFleetWorkspace(fresh bool) (FleetResponse, error) {
	proj, agents, err := s.engine.Sampler.GetFleet(context.Background(), fresh)
	if err != nil {
		return FleetResponse{}, err
	}
	snap, _ := s.engine.Config.Snapshot()
	return FleetResponse{
		Projects:  proj,
		Agents:    agents,
		ScanRoots: config.EffectiveScanRoots(snap),
	}, nil
}

func (s *Service) PickDirectory(title, defaultDir string) (string, error) {
	s.mu.RLock()
	app := s.app
	win := s.window
	s.mu.RUnlock()
	if app == nil {
		return "", safety.NewInvalidError("当前未挂载桌面应用容器")
	}
	dlg := app.Dialog.OpenFile().CanChooseDirectories(true).CanChooseFiles(false)
	if title != "" {
		dlg.SetTitle(title)
	}
	if defaultDir != "" {
		if st, err := os.Stat(defaultDir); err == nil && st.IsDir() {
			dlg.SetDirectory(defaultDir)
		}
	}
	if win != nil {
		dlg.AttachToWindow(win)
	}
	picked, err := dlg.PromptForSingleSelection()
	if err != nil {
		// 用户取消原生目录选择框时返回空字符串，不作异常处理
		return "", nil
	}
	return picked, nil
}

func (s *Service) PickExecutable(title string) (string, error) {
	s.mu.RLock()
	app := s.app
	win := s.window
	s.mu.RUnlock()
	if app == nil {
		return "", safety.NewInvalidError("当前未挂载桌面应用容器")
	}
	dlg := app.Dialog.OpenFile().CanChooseDirectories(false).CanChooseFiles(true)
	if title != "" {
		dlg.SetTitle(title)
	}
	if win != nil {
		dlg.AttachToWindow(win)
	}
	picked, err := dlg.PromptForSingleSelection()
	if err != nil {
		return "", nil
	}
	return picked, nil
}

func (s *Service) ScanProjectFolder(dir string) (projects.FolderScanResult, error) {
	return s.engine.Projects.ScanFolder(context.Background(), dir, 3)
}

func (s *Service) ImportProjectDirs(req projects.ImportDirsRequest) ([]config.ProjectFile, error) {
	saved, err := s.engine.Projects.ImportDirectories(context.Background(), req, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("fleet", "runtime", "storage", "sync")
	}
	return saved, err
}

func (s *Service) ManageScanRoot(action, dir string) ([]string, error) {
	var addRoot, rmRoot string
	switch action {
	case "add":
		addRoot = dir
	case "remove":
		rmRoot = dir
	default:
		return nil, safety.NewInvalidError("未知扫描目录操作: " + action)
	}
	roots, err := s.engine.Config.UpdateScanRoots(context.Background(), addRoot, rmRoot, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Projects.RefreshIndex(context.Background())
		s.engine.Sampler.Invalidate("fleet", "storage", "sync")
	}
	return roots, err
}

func (s *Service) GetDetectedAgents() []projects.DetectedAgentPreset {
	return projects.DetectLocalAgentPresets()
}

// StartGitHubDeviceFlow 按用途（login | delete_scope）启动设备码授权，返回含验证码的会话。
func (s *Service) StartGitHubDeviceFlow(purpose string) (bsync.DeviceFlowSession, error) {
	return s.engine.Sync.StartGitHubDeviceFlow(context.Background(), purpose, safety.ConfirmToken{Confirmed: true})
}

// RevokeGitHubDeleteScope 收回 gh 令牌的 delete_repo 权限。
func (s *Service) RevokeGitHubDeleteScope() error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return s.engine.Sync.RevokeDeleteScope(ctx, safety.ConfirmToken{Confirmed: true})
}

// CopyToClipboard 写入系统剪贴板，供前端在拿到设备码时优先调用。
func (s *Service) CopyToClipboard(text string) error {
	return clipboard.Copy(text)
}

func (s *Service) CancelGitHubDeviceFlow() {
	s.engine.Sync.CancelGitHubDeviceFlow()
}

func (s *Service) GetExtPlugins() extplugin.MarketOverview {
	return s.engine.ExtPlugins.Overview()
}

func (s *Service) RefreshExtPluginMarket(customURL string, useMirror *bool) (extplugin.MarketOverview, error) {
	ctx := context.Background()
	if useMirror != nil {
		if _, err := s.engine.ExtPlugins.SetUseMirror(ctx, *useMirror, safety.ConfirmToken{Confirmed: true}); err != nil {
			return s.engine.ExtPlugins.Overview(), err
		}
	}
	tok := safety.ConfirmToken{Confirmed: customURL != ""}
	return s.engine.ExtPlugins.RefreshMarket(ctx, customURL, tok)
}

func (s *Service) SetExtPlugin(idOrSource string, enabled *bool, customBin string, downloadPortable bool) (extplugin.MarketOverview, error) {
	return s.engine.ExtPlugins.InstallOrToggle(context.Background(), idOrSource, enabled, customBin, downloadPortable, safety.ConfirmToken{Confirmed: true})
}

func (s *Service) RemoveExtPlugin(id string) (extplugin.MarketOverview, error) {
	return s.engine.ExtPlugins.Remove(context.Background(), id, safety.ConfirmToken{Confirmed: true})
}

func (s *Service) InvokeExtPluginAction(pluginID, actionID string, params map[string]string) error {
	return s.engine.ExtPlugins.InvokeAction(context.Background(), pluginID, actionID, params)
}

func (s *Service) LoadExtPluginPage(pluginID, theme string) (extplugin.SandboxedPageBundle, error) {
	return s.engine.ExtPlugins.LoadSandboxedPage(pluginID, theme)
}

func (s *Service) ListSSHHosts() ([]sshbroker.HostView, error) {
	return s.engine.SSH.List()
}

func (s *Service) SaveSSHHost(entry sshbroker.HostEntry, secret string) (sshbroker.HostView, error) {
	hv, err := s.engine.SSH.SaveHost(context.Background(), entry, secret, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return hv, err
}

func (s *Service) DeleteSSHHost(id string) error {
	err := s.engine.SSH.DeleteHost(context.Background(), id, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return err
}

func (s *Service) TestSSHHost(id string) (sshbroker.TestResult, error) {
	return s.engine.SSH.TestConnection(context.Background(), id)
}

// TrustSSHHostKey 核对指纹后信任服务器当前主机密钥；planID/planDigest 来自 TestSSHHost 返回的 host_key。
func (s *Service) TrustSSHHostKey(id, planID, planDigest string) error {
	return s.engine.SSH.TrustHostKey(context.Background(), id, safety.ConfirmToken{Confirmed: true, PlanID: planID, PlanDigest: planDigest})
}

func (s *Service) ExecSSHHost(id, command string, confirmed bool) (sshbroker.ExecResult, error) {
	return s.engine.SSH.Exec(context.Background(), id, command, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) OpenSSHHostTerminal(id string) error {
	_, pref := s.engine.Config.OpenersOverview()
	defSSH := strings.TrimSpace(pref.Defaults["ssh"])
	if defSSH == "" || defSSH == "berth-ssh" {
		return s.OpenSSHWorkbenchWindow(id, "")
	}
	return s.engine.SSH.OpenInteractive(id)
}

func (s *Service) OpenSSHHostSystemTerminal(id string) error {
	return s.engine.SSH.OpenInteractive(id)
}

func (s *Service) PickAndImportSSHKey(hostHint string) (*sshbroker.ImportedKeyResult, error) {
	s.mu.RLock()
	app := s.app
	win := s.window
	s.mu.RUnlock()
	if app == nil {
		return nil, safety.NewInvalidError("当前未挂载桌面应用容器")
	}
	dlg := app.Dialog.OpenFile().
		CanChooseDirectories(false).
		CanChooseFiles(true).
		SetTitle("选择要托管导入的 SSH 私钥 (.pem / .key / id_*)").
		AddFilter("SSH 私钥文件 (*.pem, *.key, id_*)", "*.pem;*.key;*.cer;id_ed25519;id_rsa;id_ecdsa;*")
	if home, err := os.UserHomeDir(); err == nil {
		sshDir := filepath.Join(home, ".ssh")
		if st, sErr := os.Stat(sshDir); sErr == nil && st.IsDir() {
			dlg.SetDirectory(sshDir)
		}
	}
	if win != nil {
		dlg.AttachToWindow(win)
	}
	picked, err := dlg.PromptForSingleSelection()
	if err != nil || picked == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(picked)
	if err != nil {
		return nil, fmt.Errorf("读取所选私钥文件失败: %w", err)
	}
	res, err := s.engine.SSH.ImportKey(context.Background(), filepath.Base(picked), raw, hostHint, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		return nil, err
	}
	return &res, nil
}

func (s *Service) ImportSSHKeyContent(fileName, rawContent, hostHint string) (sshbroker.ImportedKeyResult, error) {
	return s.engine.SSH.ImportKey(context.Background(), fileName, []byte(rawContent), hostHint, safety.ConfirmToken{Confirmed: true})
}

func (s *Service) InspectProject(dir string) (projects.InspectFacts, error) {
	return s.engine.Projects.InspectDirectory(context.Background(), dir)
}

func (s *Service) ImportProjectService(projectName, localPath, serviceName, command string, port int) (config.ProjectFile, error) {
	pf, err := s.engine.Supervisor.AdoptUnregisteredService(context.Background(), projectName, localPath, serviceName, command, port, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("runtime", "fleet", "sync")
	}
	return pf, err
}

func (s *Service) TrashProject(dir string) (*safety.JournalEntry, error) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}
	je, err := s.engine.Projects.TrashProject(ctx, dir, func(c context.Context, pid string) error {
		return s.engine.Supervisor.StopProject(c, pid, tok)
	}, tok)
	if err == nil {
		s.engine.Sampler.Invalidate("fleet", "storage", "runtime", "sync")
	}
	return je, err
}

func (s *Service) InvokeExternalAgent(agentID, dir, reason string) (string, error) {
	out, err := s.engine.Projects.InvokeAgent(context.Background(), agentID, dir, reason, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("fleet", "runtime", "sync")
	}
	return out, err
}

func (s *Service) GetSyncWorkspace(fresh bool) (core.SyncWorkspaceView, error) {
	return s.engine.Sampler.GetSync(context.Background(), fresh)
}

func (s *Service) InspectGitHubAuth() bsync.GitHubDeviceAuth {
	return s.engine.Sync.InspectGitHubAuth(context.Background())
}

func (s *Service) InspectGitWorkspace(dir string) (projects.GitWindowsByteHealth, error) {
	return s.engine.Projects.InspectGitWorkspace(context.Background(), dir)
}

func (s *Service) RepairGitFiles(dir string, paths []string) (projects.GitWindowsByteHealth, error) {
	return s.engine.Projects.FixWindowsGitIssues(context.Background(), dir, paths, safety.ConfirmToken{Confirmed: true})
}

func (s *Service) CommitProject(dir string, paths []string, message string) (string, error) {
	head, err := s.engine.Projects.CommitGitChanges(context.Background(), dir, paths, message, safety.ConfirmToken{Confirmed: true})
	s.engine.Sampler.Invalidate("fleet")
	return head, err
}

func (s *Service) SyncProjectGit(dir, mode string) (string, error) {
	result, err := s.engine.Projects.SyncGitRemote(context.Background(), dir, mode, safety.ConfirmToken{Confirmed: true})
	s.engine.Sampler.Invalidate("fleet")
	return result, err
}

func (s *Service) ImportRules(filename, raw string) error {
	_, err := s.engine.Config.ImportRules(context.Background(), config.LayerManaged, filename, []byte(raw), safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("all")
	}
	return err
}

func (s *Service) ExportSchema(kind string) (string, error) {
	raw, err := config.ExportJSONSchema(kind)
	return string(raw), err
}

func (s *Service) SyncInit(remote string) (bsync.SyncStatus, error) {
	st, err := s.engine.Sync.Init(context.Background(), remote, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("sync")
	}
	return st, err
}

func (s *Service) PreviewSync(direction string) (bsync.SyncPreview, error) {
	return s.engine.Sync.PreviewSync(context.Background(), direction)
}

func (s *Service) StartSync(direction, digest string, confirmed bool) (actionrun.Run, error) {
	return s.engine.StartSync(context.Background(), direction, digest, safety.ConfirmToken{Confirmed: confirmed}, "桌面")
}

func (s *Service) UndoSyncPull() (bsync.SyncStatus, error) {
	result, err := s.engine.Sync.UndoLastPull(context.Background(), safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("all")
	}
	return result, err
}

func (s *Service) CloneRepository(remote, root string) (string, error) {
	dest, err := s.engine.Projects.CloneRepository(context.Background(), remote, root, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("fleet")
	}
	return dest, err
}

func (s *Service) SetKeyringSecret(name, value string) error {
	err := s.engine.Sync.SetSecret(context.Background(), name, value, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("sync")
	}
	return err
}

func (s *Service) StartRestore(confirmed bool) (actionrun.Run, error) {
	return s.engine.StartRestore(context.Background(), safety.ConfirmToken{Confirmed: confirmed}, "桌面")
}

func (s *Service) InjectSkill(targets []string, includePath bool) (skills.SkillStatus, error) {
	st, err := s.engine.Skills.Inject(context.Background(), targets, includePath, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("sync")
	}
	return st, err
}

func (s *Service) EjectSkill(targets []string) (skills.SkillStatus, error) {
	st, err := s.engine.Skills.Eject(context.Background(), targets, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("sync")
	}
	return st, err
}

func (s *Service) RollbackJournal(opID string) (*safety.JournalEntry, error) {
	je, err := safety.RollbackJournal(context.Background(), s.engine.DataDir, opID, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("all")
	}
	return je, err
}

// ListJournals 返回最近的预写式 Journal 记录，供“历史与回滚”页直接读取，
// 不再依赖同步工作区视图的顺带加载。
func (s *Service) ListJournals() ([]safety.JournalEntry, error) {
	return safety.ListJournals(s.engine.DataDir, 30)
}

func (s *Service) PlanRelocation(src, dst string) (placement.RelocationPlan, error) {
	return s.engine.Placement.PlanRelocation(context.Background(), src, dst)
}

func (s *Service) StartRelocation(plan placement.RelocationPlan, confirmed bool) (actionrun.Run, error) {
	return s.engine.StartRelocation(context.Background(), plan, safety.ConfirmToken{Confirmed: confirmed}, "桌面")
}

func (s *Service) TrashRelocationBackup(operation string) error {
	return s.engine.Placement.TrashRelocationBackup(context.Background(), operation, safety.ConfirmToken{Confirmed: true})
}

func (s *Service) MiseInstall(spec string) (string, error) {
	version, err := s.engine.Placement.MiseInstall(context.Background(), spec, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("storage")
	}
	return version, err
}

func (s *Service) MiseUse(spec string, confirmed bool) (string, error) {
	if os.Getenv("BERTH_DATA_DIR") != "" {
		return "", safety.NewBlockedError("isolated_data", "隔离实例不能改动 mise 全局版本")
	}
	version, err := s.engine.Placement.MiseUse(context.Background(), spec, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("storage")
	}
	return version, err
}

func RenderTrayIconPNG(dark bool) []byte {
	const sz = 32
	img := image.NewNRGBA(image.Rect(0, 0, sz, sz))
	fg := color.NRGBA{R: 0, G: 122, B: 255, A: 255}
	accent := color.NRGBA{R: 52, G: 199, B: 89, A: 255}
	if dark {
		fg = color.NRGBA{R: 10, G: 132, B: 255, A: 255}
		accent = color.NRGBA{R: 48, G: 209, B: 88, A: 255}
	}
	for y := 5; y < 27; y++ {
		for x := 5; x < 27; x++ {
			if (y >= 6 && y <= 10 && x <= 21) || (y >= 14 && y <= 18 && x <= 18) || (y >= 22 && y <= 25 && x <= 15) {
				img.SetNRGBA(x, y, fg)
			}
			if (x-23)*(x-23)+(y-22)*(y-22) <= 9 {
				img.SetNRGBA(x, y, accent)
			}
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

// RenderTemplateTrayIconPNG 为 macOS 状态栏生成单色 Alpha 模板图标，由 AppKit 自动适配亮/暗菜单栏
func RenderTemplateTrayIconPNG() []byte {
	const sz = 32
	img := image.NewNRGBA(image.Rect(0, 0, sz, sz))
	ink := color.NRGBA{R: 0, G: 0, B: 0, A: 255}
	for y := 6; y < 26; y++ {
		for x := 5; x < 27; x++ {
			if (y >= 7 && y <= 10 && x <= 22) || (y >= 14 && y <= 17 && x <= 19) || (y >= 21 && y <= 24 && x <= 16) {
				img.SetNRGBA(x, y, ink)
			}
			if (x-23)*(x-23)+(y-22)*(y-22) <= 8 {
				img.SetNRGBA(x, y, ink)
			}
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

func (s *Service) SuggestProjectServices(dir string) ([]projects.ServiceCandidate, error) {
	return s.engine.SuggestProjectServices(context.Background(), dir)
}

func (s *Service) SaveProjectService(projectID, localPath, serviceName string, spec config.ServiceSpec, confirmed bool) (config.ResolvedProject, error) {
	return s.engine.SaveProjectService(context.Background(), projectID, localPath, serviceName, spec, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) DeleteProjectService(projectID, serviceName string, confirmed bool) (config.ResolvedProject, error) {
	return s.engine.DeleteProjectService(context.Background(), projectID, serviceName, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) AdoptAndRestartService(id safety.ProcessIdentity, projectName, localPath, serviceName, command string, port int, confirmed bool) (supervisor.RuntimeSnapshot, error) {
	ctx := context.Background()
	snap, err := s.engine.AdoptAndRestartService(ctx, id, projectName, localPath, serviceName, command, port, safety.ConfirmToken{Confirmed: confirmed})
	if err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	return snap, nil
}

func (s *Service) StartProjectWithOverrides(projectID string, services []string, portOverrides map[string]int, confirmed bool) (supervisor.RuntimeSnapshot, error) {
	ctx := context.Background()
	snap, err := s.engine.StartProjectWithOverrides(ctx, projectID, services, portOverrides, safety.ConfirmToken{Confirmed: confirmed})
	if err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	return snap, nil
}

func (s *Service) GetProjectGitGraph(projectDir string, branch string, limit int) ([]projects.GitCommitNode, error) {
	return s.engine.InspectProjectGitGraph(context.Background(), projectDir, branch, limit)
}

func (s *Service) GetProjectGitGraphPage(projectDir string, branch string, limit int, skip int) ([]projects.GitCommitNode, error) {
	return s.engine.InspectProjectGitGraphPage(context.Background(), projectDir, branch, limit, skip)
}

func (s *Service) GetProjectGitCommit(projectDir string, hash string) (projects.GitCommitDetail, error) {
	return s.engine.InspectProjectGitCommit(context.Background(), projectDir, hash)
}

func (s *Service) OpenGitDiffWindow(projectDir string, hash string, title string) error {
	trimmedHash := strings.TrimSpace(hash)
	if !projects.ValidateGitHash(trimmedHash) {
		return safety.NewInvalidError("提交哈希格式无效")
	}
	if strings.TrimSpace(projectDir) == "" {
		return safety.NewInvalidError("请提供项目目录")
	}
	shortHash := trimmedHash
	if len(shortHash) > 7 {
		shortHash = shortHash[:7]
	}
	winTitle := i18n.T("win.git_diff", shortHash)
	if t := strings.TrimSpace(title); t != "" {
		winTitle = i18n.T("win.git_diff_title", shortHash, t)
	}
	return s.OpenToolWindow(
		"git-diff-"+shortHash,
		"/?view=git-diff&dir="+url.QueryEscape(projectDir)+"&hash="+url.QueryEscape(trimmedHash)+"&title="+url.QueryEscape(title),
		winTitle,
		925,
		655,
		true,
	)
}

func (s *Service) InspectProjectDatabase(projectDir string) (dbview.Overview, error) {
	return s.engine.InspectProjectDatabase(context.Background(), projectDir)
}

func (s *Service) PreviewProjectDatabaseTable(projectDir string, schemaName string, tableName string, limit int) (dbview.TablePreview, error) {
	return s.engine.PreviewProjectDatabaseTable(context.Background(), projectDir, schemaName, tableName, limit)
}

func (s *Service) PreviewProjectDatabaseTablePage(projectDir string, schemaName string, tableName string, limit int, offset int) (dbview.TablePreview, error) {
	return s.engine.PreviewProjectDatabaseTablePage(context.Background(), projectDir, schemaName, tableName, limit, offset)
}
