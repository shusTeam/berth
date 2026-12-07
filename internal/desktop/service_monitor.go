package desktop

import (
	"context"
	"runtime"
	"strings"
	"time"

	"berth/internal/buildinfo"
	"berth/internal/core"
	"berth/internal/i18n"
	"berth/internal/monitor"
	"berth/internal/pluginrt"
	"berth/internal/safety"
)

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
	if !visible {
		delete(s.taskManagerOwners, owner)
		s.mu.Unlock()
		return
	}
	if s.taskManagerOwners == nil {
		s.taskManagerOwners = make(map[string]struct{})
	}
	s.taskManagerOwners[owner] = struct{}{}
	s.mu.Unlock()
	s.wakePushLoop()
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

func (s *Service) GetMonitorThresholds() monitor.Thresholds {
	base := monitor.DefaultThresholds()
	if s.engine == nil || s.engine.Config == nil {
		return base
	}
	if snap, _ := s.engine.Config.Snapshot(); snap != nil {
		return base.Merge(snap.Monitor)
	}
	return base
}

func (s *Service) SaveMonitorThresholds(next monitor.Thresholds) (monitor.Thresholds, error) {
	saved, err := s.engine.Config.SaveMonitorThresholds(context.Background(), next, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		return s.GetMonitorThresholds(), err
	}
	s.engine.Sampler.RefreshMonitor()
	s.applyStrips(s.appearance())
	s.emitMonitor()
	return saved, nil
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

// GetMonitorHistory 按窗口（10m/1h/24h）读 RingStore 历史；keys 为空读全部序列，
// 以 "*" 结尾按前缀匹配（如 "host:*"）。断档的值为 null。
func (s *Service) GetMonitorHistory(window string, keys []string) (monitor.HistoryView, error) {
	return s.engine.MonitorHistory(window, keys)
}

func (s *Service) GetTrayPopover() core.TrayPopoverSnapshot {
	return s.engine.Sampler.TraySnapshot(context.Background())
}

// GetHeaderSummaryForWindow 0ms 纯内存读取，仅主窗消费 PendingNav，副窗与托盘浮层只读状态不误清空待跳转目标
func (s *Service) GetHeaderSummaryForWindow(sessionKey string) (HeaderSummary, error) {
	s.bridgeAudit.Do(func() {
		if s.engine != nil {
			s.engine.Telemetry.Audit(context.Background(), "打开界面", "webview_bridge_ready", "desktop.Service.GetHeaderSummary", "ok", nil)
		}
	})
	isMain := normalizeDemandSessionKey(sessionKey) == "main"
	var nav string
	if isMain {
		s.mu.Lock()
		nav = s.pendingNav
		s.pendingNav = ""
		s.mu.Unlock()
	}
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
