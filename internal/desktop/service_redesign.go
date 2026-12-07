package desktop

import (
	"context"
	"errors"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"berth/internal/actionrun"
	"berth/internal/config"
	"berth/internal/core"
	"berth/internal/safety"
	"berth/internal/sshbroker"
	bsync "berth/internal/sync"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) CancelActionRun(runID string) error {
	return s.engine.Actions.Cancel(runID)
}

func (s *Service) ListPendingApprovals() []actionrun.ApprovalRequest {
	return s.engine.Actions.ListApprovals()
}

func (s *Service) ResolvePendingApproval(id string, approved bool, sessionMinutes int, confirmed bool) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "处理远程执行审批")
	defer func() { telemetry.EndSpan(span, err) }()
	req, ok := s.engine.Actions.ResolveApproval(id)
	if !ok {
		return actionrun.Run{}, safety.NewInvalidError("未找到待确认操作")
	}
	if !approved {
		s.emit("header:changed", s.headerSummary())
		return actionrun.Run{}, nil
	}
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if sessionMinutes > 0 {
		scope := "session"
		if req.HostID != "" {
			scope = "host:" + req.HostID
		}
		_, _ = s.engine.SSH.GrantSessionApproval(sessionMinutes, scope, tok)
	}
	return s.engine.RunRemoteRecipe(ctx, req.HostID, "", req.Command, nil, tok)
}

func (s *Service) StartDeepVolumeScan(mount string) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "深度扫描卷大文件目录", attribute.String("mount", mount))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.StartDeepVolumeScan(ctx, mount)
}

func (s *Service) GetSSHPoolStats() sshbroker.PoolStats {
	return s.engine.SSH.Stats()
}

func (s *Service) GetCachedSSHProbes() map[string]sshbroker.HostProbeSnapshot {
	return s.engine.SSH.CachedProbes()
}

func (s *Service) ProbeSSHHost(id string) (sshbroker.HostProbeSnapshot, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	return s.engine.SSH.ProbeHost(ctx, id)
}

func (s *Service) GrantSSHSessionApproval(minutes int, confirmed bool) (sshbroker.PoolStats, error) {
	return s.engine.SSH.GrantSessionApproval(minutes, "session", safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) GrantSSHSessionApprovalScoped(minutes int, scope string, confirmed bool) (sshbroker.PoolStats, error) {
	return s.engine.SSH.GrantSessionApproval(minutes, scope, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) RevokeSSHSessionApproval() sshbroker.PoolStats {
	return s.engine.SSH.RevokeSessionApproval()
}

func (s *Service) RevokeSSHSessionApprovalScope(scope string) sshbroker.PoolStats {
	return s.engine.SSH.RevokeSessionApproval(scope)
}

func (s *Service) DeploySSHManagedKey(hostID string, confirmed bool) (sshbroker.HostView, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return s.engine.SSH.GenerateAndDeployEd25519(ctx, hostID, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) StartSSHTerminal(hostID string, cols int, rows int, confirmed bool) (sshbroker.TerminalSessionInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return s.engine.SSH.OpenTerminal(
		ctx,
		hostID,
		cols,
		rows,
		safety.ConfirmToken{Confirmed: confirmed},
		func(sid, data string) {
			s.emitAlways("ssh-term:data", map[string]any{"session_id": sid, "data": data})
		},
		func(sid, errMsg string) {
			s.emitAlways("ssh-term:exit", map[string]any{"session_id": sid, "error": errMsg})
		},
	)
}

func (s *Service) WriteSSHTerminal(sessionID string, data string) error {
	return s.engine.SSH.WriteTerminal(sessionID, data)
}

func (s *Service) ResizeSSHTerminal(sessionID string, cols int, rows int) error {
	return s.engine.SSH.ResizeTerminal(sessionID, cols, rows)
}

func (s *Service) CloseSSHTerminal(sessionID string) error {
	return s.engine.SSH.CloseTerminal(sessionID)
}

func (s *Service) OpenSSHTerminalWindow(hostID string) error {
	return s.OpenSSHWorkbenchWindow(hostID, "")
}

func (s *Service) InspectSSHHostOps(hostID string) (sshbroker.HostOpsSnapshot, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	return s.engine.SSH.InspectHostOps(ctx, hostID)
}

func (s *Service) ControlSSHHostUnit(hostID, kind, action, target string, confirmed bool) (sshbroker.ExecResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return s.engine.SSH.ControlHostUnit(ctx, hostID, kind, action, target, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) DiscoverSSHConfigHosts() ([]sshbroker.ConfigHostCandidate, error) {
	return s.engine.SSH.DiscoverConfigHosts()
}

func (s *Service) GetRemoteRecipes() []config.RemoteRecipeSpec {
	snap, _ := s.engine.Config.Snapshot()
	if snap == nil || snap.RemoteRecipes == nil {
		return []config.RemoteRecipeSpec{}
	}
	return snap.RemoteRecipes
}

func (s *Service) RunRemoteRecipe(hostID, recipeID, command string, params map[string]string, confirmed bool) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "执行远程运维配方", attribute.String("host.id", hostID), attribute.String("recipe.id", recipeID))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.RunRemoteRecipe(ctx, hostID, recipeID, command, params, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) RollbackRemoteRecipe(hostID, recipeID string, params map[string]string, confirmed bool) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "回滚远程运维配方", attribute.String("host.id", hostID), attribute.String("recipe.id", recipeID))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.RollbackRemoteRecipe(ctx, hostID, recipeID, params, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ListSSHRemoteDir(hostID, remotePath string) (sshbroker.RemoteDirListing, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	return s.engine.SSH.ListDir(ctx, hostID, remotePath)
}

func (s *Service) ReadSSHRemoteFile(hostID, remotePath string) (sshbroker.RemoteFileContent, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return s.engine.SSH.ReadRemoteFile(ctx, hostID, remotePath, 512*1024)
}

func (s *Service) WriteSSHRemoteFile(hostID, remotePath, content string, backup, confirmed bool) (res sshbroker.RemoteTransferResult, err error) {
	ctx, span := s.startFlow(context.Background(), "写入远程主机文件", attribute.String("host.id", hostID))
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	return s.engine.SSH.WriteRemoteFile(ctx, hostID, remotePath, []byte(content), backup, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) PickAndUploadSSHFile(hostID, remoteDir string, backup bool) (*sshbroker.RemoteTransferResult, error) {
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
		SetTitle("选择要上传至远端主机的文件")
	if win != nil {
		dlg.AttachToWindow(win)
	}
	picked, err := dlg.PromptForSingleSelection()
	if err != nil || picked == "" {
		return nil, nil
	}
	targetRemote := strings.TrimSpace(remoteDir)
	if targetRemote == "" {
		targetRemote = "."
	} else {
		targetRemote = path.Join(targetRemote, filepath.Base(picked))
	}
	res, uErr := s.engine.SSH.UploadFile(context.Background(), hostID, picked, targetRemote, backup, safety.ConfirmToken{Confirmed: true})
	if uErr != nil {
		return nil, uErr
	}
	return &res, nil
}

func (s *Service) PickAndDownloadSSHFile(hostID, remotePath string) (*sshbroker.RemoteTransferResult, error) {
	s.mu.RLock()
	app := s.app
	win := s.window
	s.mu.RUnlock()
	if app == nil {
		return nil, safety.NewInvalidError("当前未挂载桌面应用容器")
	}
	dlg := app.Dialog.SaveFile().
		SetFilename(path.Base(strings.TrimSpace(remotePath)))
	if home, hErr := os.UserHomeDir(); hErr == nil && home != "" {
		if runtime.GOOS == "darwin" {
			// On macOS, let NSSavePanel open without probing ~/Downloads via os.Stat beforehand.
			dlg.SetDirectory(home)
		} else {
			dlDir := filepath.Join(home, "Downloads")
			if st, sErr := os.Stat(dlDir); sErr == nil && st.IsDir() {
				dlg.SetDirectory(dlDir)
			}
		}
	}
	if win != nil {
		dlg.AttachToWindow(win)
	}
	picked, err := dlg.PromptForSingleSelection()
	if err != nil || picked == "" {
		return nil, nil
	}
	res, dErr := s.engine.SSH.DownloadFile(context.Background(), hostID, remotePath, picked, safety.ConfirmToken{Confirmed: true})
	if dErr != nil {
		return nil, dErr
	}
	return &res, nil
}

func (s *Service) GetOpenersOverview() core.OpenersOverview {
	views, pref := s.engine.Config.OpenersOverview()
	return core.OpenersOverview{Openers: views, Preference: pref}
}

func (s *Service) SaveOpenersPreference(pref config.OpenersPreference, custom []config.OpenerSpec, confirmed bool) (core.OpenersOverview, error) {
	const flow = "更新打开方式偏好"
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), flow,
		attribute.Int("openers.default_count", len(pref.Defaults)),
		attribute.Int("openers.project_override_count", len(pref.ProjectOverrides)),
		attribute.Bool("openers.custom_provided", custom != nil),
	)
	if err := s.engine.Config.SaveOpenersPreference(ctx, pref, custom, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		s.engine.Telemetry.Audit(ctx, flow, "saved", "openers", "error", nil)
		telemetry.EndSpan(span, errors.New("打开方式偏好保存失败"))
		return s.GetOpenersOverview(), err
	}
	s.engine.Telemetry.Audit(ctx, flow, "saved", "openers", "ok", nil)
	telemetry.EndSpan(span, nil)
	return s.GetOpenersOverview(), nil
}

func (s *Service) LaunchOpener(openerID, projectID, path string, line int, hostID, rawURL string) error {
	if strings.TrimSpace(hostID) != "" {
		chosen := strings.TrimSpace(openerID)
		if chosen == "" {
			_, pref := s.engine.Config.OpenersOverview()
			chosen = strings.TrimSpace(pref.Defaults["ssh"])
		}
		if chosen == "berth-ssh" {
			return s.OpenSSHTerminalWindow(hostID)
		}
	}
	return s.engine.LaunchOpener(openerID, projectID, path, line, hostID, rawURL)
}

func (s *Service) GetActivityPolicy() config.EffectiveActivityPolicy {
	snap, _ := s.engine.Config.Snapshot()
	if snap == nil {
		return config.EffectiveActivityPolicy{PopupByKind: map[string]string{}, CloseBehavior: "tray", PinToolWindows: true, RememberGeometry: true, MiddleClickNewWindow: true}
	}
	return snap.Activity
}

func (s *Service) SaveActivityPolicy(policy config.ActivityPolicySpec, confirmed bool) (_ config.EffectiveActivityPolicy, err error) {
	const flow = "更新活动窗口偏好"
	ctx, span := s.startFlow(context.Background(), flow)
	defer func() { telemetry.EndSpan(span, err) }()
	prior := s.GetActivityPolicy()
	if err = s.engine.Config.SaveActivityPolicy(ctx, policy, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return s.GetActivityPolicy(), err
	}
	effective := s.GetActivityPolicy()
	if prior.PinToolWindows != effective.PinToolWindows {
		s.syncToolWindowPinDefault(effective.PinToolWindows)
	}
	s.engine.Telemetry.Audit(ctx, flow, "saved", "tool-window-defaults", "ok", map[string]string{"pinned": strconv.FormatBool(effective.PinToolWindows)})
	return effective, nil
}

func (s *Service) GetIgnoredProcessPatterns() []string {
	snap, _ := s.engine.Config.Snapshot()
	if snap == nil || snap.Processes.IgnoredPatterns == nil {
		return []string{}
	}
	return snap.Processes.IgnoredPatterns
}

func (s *Service) SetIgnoredProcessPatterns(patterns []string, confirmed bool) (_ []string, err error) {
	ctx, span := s.startFlow(context.Background(), "更新忽略进程规则")
	defer func() { telemetry.EndSpan(span, err) }()
	if err = s.engine.Config.SetIgnoredPatterns(ctx, patterns, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return s.GetIgnoredProcessPatterns(), err
	}
	s.engine.Sampler.Invalidate("runtime")
	return s.GetIgnoredProcessPatterns(), nil
}

func (s *Service) SetProjectArchived(projectID string, archived bool, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "切换项目归档状态", attribute.String("project.id", projectID), attribute.Bool("archived", archived))
	defer func() { telemetry.EndSpan(span, err) }()
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if err = safety.RequireConfirmed(tok, "更新项目归档状态"); err != nil {
		return err
	}
	if _, err = s.engine.Projects.EnsureRegistered(ctx, projectID, "", tok); err != nil {
		return err
	}
	if archived {
		_ = s.engine.Supervisor.StopProject(ctx, projectID, tok)
	}
	if err = s.engine.Config.SetProjectArchived(ctx, projectID, archived, tok); err != nil {
		return err
	}
	s.engine.Sampler.Invalidate("fleet", "runtime")
	return nil
}

func (s *Service) DeleteProjectLifecycle(opts core.DeleteProjectOptions) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "删除项目生命周期资源", attribute.String("project.id", opts.ProjectID))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.DeleteProjectLifecycle(ctx, opts)
}

func (s *Service) ListManagedGitHubRepos(owner string, limit int) ([]bsync.GitHubRepoItem, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	return s.engine.Sync.ListManagedRepos(ctx, owner, limit)
}

func (s *Service) ListStarredGitHubRepos(limit int) ([]bsync.StarredRepoItem, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	return s.engine.Sync.ListStarredRepos(ctx, limit)
}

func (s *Service) GetGitHubRepoReadme(repo string) (bsync.GitHubRepoReadme, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	return s.engine.Sync.GetRepoReadme(ctx, repo)
}

func (s *Service) MutateRemoteGitHubRepo(repo, op, value string, confirmed bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return s.engine.Sync.MutateRemoteRepo(ctx, repo, op, value, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) CheckAllConfigs() ([]config.ConfigDiagnostic, error) {
	diags, err := s.engine.Config.Check(context.Background())
	if diags == nil {
		diags = []config.ConfigDiagnostic{}
	}
	return diags, err
}
