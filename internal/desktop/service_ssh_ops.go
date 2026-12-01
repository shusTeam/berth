package desktop

import (
	"context"
	"time"

	"berth/internal/actionrun"
	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func (s *Service) RenameSSHGroup(oldGroup, newGroup string, confirmed bool) (int, error) {
	n, err := s.engine.SSH.RenameGroup(context.Background(), oldGroup, newGroup, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return n, err
}

func (s *Service) ListSSHTerminals() []sshbroker.TerminalSessionInfo {
	list := s.engine.SSH.ListTerminals()
	if list == nil {
		return []sshbroker.TerminalSessionInfo{}
	}
	return list
}

func (s *Service) AttachSSHTerminal(sessionID string, cols int, rows int) (sshbroker.TerminalAttachResult, error) {
	return s.engine.SSH.AttachTerminal(
		sessionID,
		cols,
		rows,
		func(sid, data string) {
			s.emitAlways("ssh-term:data", map[string]any{"session_id": sid, "data": data})
		},
		func(sid, errMsg string) {
			s.emitAlways("ssh-term:exit", map[string]any{"session_id": sid, "error": errMsg})
		},
	)
}

func (s *Service) StartSSHContainerTerminal(hostID, container string, cols int, rows int, confirmed bool) (sshbroker.TerminalSessionInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return s.engine.SSH.OpenContainerTerminal(
		ctx,
		hostID,
		container,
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

func (s *Service) GetSSHWorkspaceState() (sshbroker.SSHWorkspaceState, error) {
	return s.engine.SSH.GetWorkspaceState()
}

func (s *Service) SaveSSHWorkspaceState(state sshbroker.SSHWorkspaceState) (sshbroker.SSHWorkspaceState, error) {
	return s.engine.SSH.SaveWorkspaceState(context.Background(), state, safety.ConfirmToken{Confirmed: true})
}

func (s *Service) InspectSSHRemotePanel(hostID string) (sshbroker.RemotePanelDetail, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	return s.engine.SSH.InspectRemotePanel(ctx, hostID)
}

func (s *Service) ControlSSHRemotePanel(hostID, action string, confirmed bool) (sshbroker.RemotePanelDetail, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	return s.engine.SSH.ControlRemotePanel(ctx, hostID, action, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) GetSSHHostAssets(hostID string) (sshbroker.HostAssetProfile, error) {
	return s.engine.SSH.GetHostAssets(hostID)
}

func (s *Service) SaveSSHHostAssets(hostID string, profile sshbroker.HostAssetProfile, confirmed bool) (sshbroker.HostAssetProfile, error) {
	return s.engine.SSH.SaveHostAssets(context.Background(), hostID, profile, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) DiscoverSSHAssetsWithAgent(agentID, hostID string, confirmed bool) (actionrun.Run, error) {
	return s.engine.StartAgentHostAssetDiscovery(context.Background(), agentID, hostID, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ListSSHComposeStacks(hostID string) (sshbroker.RemoteStacksOverview, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	return s.engine.SSH.ListComposeStacks(ctx, hostID)
}

func (s *Service) ReadSSHComposeStackFiles(hostID, stackDir string) (sshbroker.ComposeStackFiles, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	return s.engine.SSH.ReadComposeStackFiles(ctx, hostID, stackDir)
}

func (s *Service) SaveSSHComposeStackFiles(hostID, stackDir, composePath, composeYAML, envContent string, confirmed bool) (sshbroker.ExecResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	return s.engine.SSH.SaveComposeStackFiles(ctx, hostID, stackDir, composePath, composeYAML, envContent, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ControlSSHComposeStack(hostID, stackDir, action string, confirmed bool) (sshbroker.ExecResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	return s.engine.SSH.ControlComposeStack(ctx, hostID, stackDir, action, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) CreateSSHComposeStack(hostID, name, dir, composeYAML, envContent string, startNow, confirmed bool) (sshbroker.ExecResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	return s.engine.SSH.CreateComposeStack(ctx, hostID, name, dir, composeYAML, envContent, startNow, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) PruneSSHDocker(hostID, mode string, confirmed bool) (sshbroker.ExecResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	return s.engine.SSH.PruneDockerResources(ctx, hostID, mode, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ListSSHRemoteSites(hostID string) (sshbroker.RemoteSitesOverview, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	return s.engine.SSH.ListRemoteSites(ctx, hostID)
}

func (s *Service) SaveSSHRemoteSiteConfig(hostID, configPath, engine, content string, confirmed bool) (sshbroker.ExecResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	return s.engine.SSH.SaveRemoteSiteConfig(ctx, hostID, configPath, engine, content, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) CreateSSHReverseProxySite(hostID string, spec sshbroker.ReverseProxySiteSpec, confirmed bool) (sshbroker.ExecResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	return s.engine.SSH.CreateReverseProxySite(ctx, hostID, spec, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ListSSHRemoteProcesses(hostID, sortBy string) ([]sshbroker.RemoteProcessItem, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	return s.engine.SSH.ListRemoteProcesses(ctx, hostID, sortBy)
}

func (s *Service) KillSSHRemoteProcess(hostID string, pid int, signal string, confirmed bool) (sshbroker.ExecResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return s.engine.SSH.KillRemoteProcess(ctx, hostID, pid, signal, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) InspectSSHRemoteFirewall(hostID string) (sshbroker.RemoteFirewallOverview, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return s.engine.SSH.InspectRemoteFirewall(ctx, hostID)
}

func (s *Service) ApplySSHFirewallRule(hostID, op, portSpec, proto string, ruleNum int, confirmed bool) (sshbroker.RemoteFirewallOverview, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	return s.engine.SSH.ApplyFirewallRule(ctx, hostID, op, portSpec, proto, ruleNum, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ApplySSHSystemTuning(hostID, action, value string, confirmed bool) (sshbroker.ExecResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	return s.engine.SSH.ApplySystemTuning(ctx, hostID, action, value, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) SearchSSHRemoteFiles(hostID, rootDir, keyword string) ([]sshbroker.RemoteFileEntry, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	return s.engine.SSH.SearchRemoteFiles(ctx, hostID, rootDir, keyword)
}

func (s *Service) ListSSHRemoteCronJobs(hostID string) ([]sshbroker.RemoteCronItem, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	return s.engine.SSH.ListRemoteCronJobs(ctx, hostID)
}

func (s *Service) MutateSSHRemoteCronJob(hostID, op string, index int, schedule, command string, confirmed bool) ([]sshbroker.RemoteCronItem, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return s.engine.SSH.MutateRemoteCronJob(ctx, hostID, op, index, schedule, command, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) ListSSHBackupPolicies() ([]sshbroker.BackupPolicy, error) {
	return s.engine.SSH.ListBackupPolicies()
}

func (s *Service) SaveSSHBackupPolicy(policy sshbroker.BackupPolicy, confirmed bool) (sshbroker.BackupPolicy, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	saved, err := s.engine.SSH.SaveBackupPolicy(ctx, policy, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return saved, err
}

func (s *Service) DeleteSSHBackupPolicy(policyID string, confirmed bool) error {
	err := s.engine.SSH.DeleteBackupPolicy(context.Background(), policyID, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("ssh")
	}
	return err
}

func (s *Service) ListSSHBackupSnapshots(policyID string) ([]sshbroker.BackupSnapshot, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return s.engine.SSH.ListBackupSnapshots(ctx, policyID)
}

func (s *Service) RunSSHBackupNow(policyID string, confirmed bool) (actionrun.Run, error) {
	return s.engine.StartSSHBackupRun(context.Background(), policyID, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) RestoreSSHBackupSnapshot(policyID, snapshotID, targetHostID string, confirmed bool) (actionrun.Run, error) {
	return s.engine.StartSSHBackupRestore(context.Background(), policyID, snapshotID, targetHostID, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) InspectSSHMigrationCandidate(sourceHostID string) (sshbroker.MigrationCandidate, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return s.engine.SSH.InspectMigrationCandidate(ctx, sourceHostID)
}

func (s *Service) RunSSHHostMigration(spec sshbroker.MigrationSpec, confirmed bool) (actionrun.Run, error) {
	return s.engine.StartSSHMigration(context.Background(), spec, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) GenerateProjectReleaseTemplate(projectID, templateKind string, hostIDs []string) string {
	return actionrun.GenerateReleaseTemplate(templateKind, hostIDs, projectID)
}

func (s *Service) RollbackProjectRemoteRelease(projectID, hostID, prevPath, rollbackCmd string, confirmed bool) (actionrun.Run, error) {
	return s.engine.RollbackProjectRemoteRelease(context.Background(), projectID, hostID, prevPath, rollbackCmd, safety.ConfirmToken{Confirmed: confirmed})
}
