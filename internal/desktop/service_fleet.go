package desktop

import (
	"context"
	"os"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/supervisor"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) GetProjectGate(target string, strict bool) (supervisor.GateCheckResponse, error) {
	rep, err := s.engine.Supervisor.GateCheck(context.Background(), target, strict)
	if err != nil && len(rep.Reports) > 0 {
		return rep, nil
	}
	return rep, err
}

func (s *Service) SaveProjectGate(in supervisor.AdoptGateInput) (pf config.ProjectFile, err error) {
	ctx, span := s.startFlow(context.Background(), "保存项目门禁契约", attribute.String("project.id", in.ProjectID))
	defer func() { telemetry.EndSpan(span, err) }()
	pf, err = s.engine.Supervisor.AdoptGateContract(ctx, in, safety.ConfirmToken{Confirmed: true})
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

func (s *Service) ImportProjectDirs(req projects.ImportDirsRequest) (saved []config.ProjectFile, err error) {
	ctx, span := s.startFlow(context.Background(), "批量导入项目目录")
	defer func() { telemetry.EndSpan(span, err) }()
	saved, err = s.engine.Projects.ImportDirectories(ctx, req, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("fleet", "runtime", "storage", "sync")
	}
	return saved, err
}

func (s *Service) ManageScanRoot(action, dir string) (roots []string, err error) {
	ctx, span := s.startFlow(context.Background(), "更新项目扫描根目录", attribute.String("action", action))
	defer func() { telemetry.EndSpan(span, err) }()
	var addRoot, rmRoot string
	switch action {
	case "add":
		addRoot = dir
	case "remove":
		rmRoot = dir
	default:
		return nil, safety.NewInvalidError("未知扫描目录操作: " + action)
	}
	roots, err = s.engine.Config.UpdateScanRoots(ctx, addRoot, rmRoot, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Projects.RefreshIndex(ctx)
		s.engine.Sampler.Invalidate("fleet", "storage", "sync")
	}
	return roots, err
}

func (s *Service) GetDetectedAgents() []projects.DetectedAgentPreset {
	snap, _ := s.engine.Config.Snapshot()
	return projects.DetectLocalAgentPresets(snap.AgentPresets)
}

// StartGitHubDeviceFlow 按用途（login | delete_scope）启动设备码授权，返回含验证码的会话。
