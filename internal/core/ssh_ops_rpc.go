package core

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"berth/internal/actionrun"
	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func (e *Engine) StartSSHBackupRun(ctx context.Context, policyID string, tok safety.ConfirmToken) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(tok, "立即执行主机增量备份"); err != nil {
		return actionrun.Run{}, err
	}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category: "backup",
		ActionID: "ssh_backup_run",
		Title:    "主机增量备份 · " + policyID,
		Steps:    []string{"准备一致性数据库热导出", "同步增量快照与内容块", "更新保留策略与状态"},
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 15)
		res, err := e.SSH.RunBackupNow(jobCtx, policyID, tok, func(line string) {
			ctl.Log("stdout", line)
		})
		if e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		if err != nil {
			return nil, "", false, err
		}
		ctl.Step(0, "succeeded", 50)
		ctl.Step(1, "succeeded", 85)
		ctl.Step(2, "succeeded", 100)
		return res, "", false, nil
	})
}

func (e *Engine) StartSSHBackupRestore(ctx context.Context, policyID, snapshotID, targetHostID string, tok safety.ConfirmToken) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(tok, "恢复主机备份快照"); err != nil {
		return actionrun.Run{}, err
	}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category: "backup",
		ActionID: "ssh_backup_restore",
		Title:    fmt.Sprintf("恢复主机快照 · %s (%s)", policyID, snapshotID),
		Steps:    []string{"核对快照清单与目标主机", "流式恢复文件与配置", "重载目标主机服务与网关"},
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 20)
		err := e.SSH.RestoreBackupSnapshot(jobCtx, policyID, snapshotID, targetHostID, tok, func(line string) {
			ctl.Log("stdout", line)
		})
		if err != nil {
			return nil, "", false, err
		}
		ctl.Step(0, "succeeded", 40)
		ctl.Step(1, "succeeded", 85)
		ctl.Step(2, "succeeded", 100)
		return map[string]any{"restored": snapshotID, "policy_id": policyID, "target_host_id": targetHostID}, "", false, nil
	})
}

func (e *Engine) StartSSHMigration(ctx context.Context, spec sshbroker.MigrationSpec, tok safety.ConfirmToken) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(tok, "执行跨主机零停机迁移"); err != nil {
		return actionrun.Run{}, err
	}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category: "remote",
		ActionID: "ssh_host_migrate",
		Title:    fmt.Sprintf("零停机整机/站点迁移 · %s -> %s", spec.SourceHostID, spec.TargetHostID),
		Steps:    []string{"只读勘察源端资产", "无锁热导出数据库", "内存流管道跨机直传", "编排拉起与网关语法转译", "切流前本机回环冒烟"},
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 15)
		rep, err := e.SSH.RunHostMigration(jobCtx, spec, tok, func(line string) {
			ctl.Log("stdout", line)
			switch {
			case strings.HasPrefix(line, "步骤 2/5"):
				ctl.Step(0, "succeeded", 25)
				ctl.Step(1, "running", 30)
			case strings.HasPrefix(line, "步骤 3/5"):
				ctl.Step(1, "succeeded", 45)
				ctl.Step(2, "running", 55)
			case strings.HasPrefix(line, "步骤 4/5"):
				ctl.Step(2, "succeeded", 75)
				ctl.Step(3, "running", 80)
			case strings.HasPrefix(line, "步骤 5/5"):
				ctl.Step(3, "succeeded", 90)
				ctl.Step(4, "running", 95)
			}
		})
		if err != nil {
			return nil, "", false, err
		}
		return rep, "", false, nil
	})
}

func (e *Engine) RollbackProjectRemoteRelease(ctx context.Context, projectID, hostID, prevPath, rollbackCmd string, tok safety.ConfirmToken) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(tok, "回滚远程主机发版至 .prev 上一版本"); err != nil {
		return actionrun.Run{}, err
	}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category:  "release",
		ActionID:  "release_rollback_prev",
		ProjectID: projectID,
		Title:     "一键回滚线上上一版本 · " + hostID,
		Steps:     []string{"核验远端 .prev 备份副本", "原子切换线上目录/二进制并重启"},
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 30)
		err := e.SSH.RollbackReleasePrev(jobCtx, hostID, prevPath, rollbackCmd, tok, func(line string) {
			ctl.Log("stdout", line)
		})
		if err != nil {
			return nil, "", false, err
		}
		ctl.Step(0, "succeeded", 65)
		ctl.Step(1, "succeeded", 100)
		return map[string]any{"rolled_back": true, "host_id": hostID}, "", false, nil
	})
}

// StartAgentHostAssetDiscovery collects deterministic read-only remote facts and invokes an external CLI Agent to write incremental ssh-assets.toml.
func (e *Engine) StartAgentHostAssetDiscovery(ctx context.Context, agentID, hostID string, tok safety.ConfirmToken) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(tok, "调起外部 Agent 勘察非标远程主机资产"); err != nil {
		return actionrun.Run{}, err
	}
	h, err := e.SSH.FindHost(hostID)
	if err != nil {
		return actionrun.Run{}, err
	}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category: "remote",
		ActionID: "ssh_agent_discover",
		Title:    "Agent 勘察非标资产 · " + h.Name,
		Steps:    []string{"只读采集远端进程、端口与目录事实", "调用外部 Agent 生成增量 ssh-assets.toml 建议"},
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 25)
		factCmd := `sh -c 'echo "=== PORTS ==="; ss -tulpn 2>/dev/null | head -n 40; echo "=== DIRS ==="; ls -ld /opt/* /srv/* /www/wwwroot/* /var/www/* 2>/dev/null | head -n 60; echo "=== DOCKER ==="; docker ps --format "{{.Names}}\t{{.Image}}\t{{.Ports}}" 2>/dev/null'`
		factRes, fErr := e.SSH.Exec(jobCtx, h.ID, factCmd, safety.ConfirmToken{Confirmed: true})
		if fErr != nil {
			return nil, "", false, fErr
		}
		ctl.Log("stdout", "已采集远端只读事实:\n"+factRes.Output)
		ctl.Step(0, "succeeded", 60)
		ctl.Step(1, "running", 75)

		prompt := fmt.Sprintf("请根据主机 %s (%s) 的只读探针事实，检查是否存在非标准目录的 Compose 栈、Nginx/Caddy 站点或 SQLite/Postgres 数据库，并在 %s/managed/ssh-assets.toml 增量补充 [hosts.%q]（严格遵守 schema = 1），最后运行 berth config check 校验。事实摘要：\n%s",
			h.Name, h.ID, e.DataDir, h.ID, factRes.Output)
		if strings.TrimSpace(agentID) != "" {
			out, aErr := e.Projects.InvokeAgent(jobCtx, agentID, e.DataDir, prompt, tok)
			if aErr != nil {
				ctl.Log("stderr", "外部 Agent 调用提示: "+aErr.Error())
			} else if strings.TrimSpace(out) != "" {
				ctl.Log("stdout", out)
			}
		} else {
			ctl.Log("stdout", "未指定自动执行的 CLI Agent，已生成只读事实供 Agent 读取写回。")
		}
		return map[string]any{"host_id": h.ID, "facts": factRes.Output}, "", false, nil
	})
}

func (e *Engine) handleSSHOpsAndReleaseRPC(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "ssh.group.rename":
		var p struct {
			OldGroup string              `json:"old_group"`
			NewGroup string              `json:"new_group"`
			Confirm  safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		n, err := e.SSH.RenameGroup(ctx, p.OldGroup, p.NewGroup, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return map[string]any{"updated": n}, err

	case "ssh.terminals.list":
		return e.SSH.ListTerminals(), nil

	case "ssh.workspace.get":
		return e.SSH.GetWorkspaceState()

	case "ssh.workspace.save":
		var p struct {
			State   sshbroker.SSHWorkspaceState `json:"state"`
			Confirm safety.ConfirmToken         `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.SaveWorkspaceState(ctx, p.State, p.Confirm)

	case "ssh.panel.inspect":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.InspectRemotePanel(ctx, p.ID)

	case "ssh.panel.control":
		var p struct {
			ID      string              `json:"id"`
			Action  string              `json:"action"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ControlRemotePanel(ctx, p.ID, p.Action, p.Confirm)

	case "ssh.assets.get":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.GetHostAssets(p.ID)

	case "ssh.assets.save":
		var p struct {
			ID      string                     `json:"id"`
			Profile sshbroker.HostAssetProfile `json:"profile"`
			Confirm safety.ConfirmToken        `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.SaveHostAssets(ctx, p.ID, p.Profile, p.Confirm)

	case "ssh.assets.discover_agent":
		var p struct {
			AgentID string              `json:"agent_id"`
			HostID  string              `json:"host_id"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.StartAgentHostAssetDiscovery(ctx, p.AgentID, p.HostID, p.Confirm)

	case "ssh.stacks.list":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ListComposeStacks(ctx, p.ID)

	case "ssh.stacks.files":
		var p struct {
			ID       string `json:"id"`
			StackDir string `json:"stack_dir"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ReadComposeStackFiles(ctx, p.ID, p.StackDir)

	case "ssh.stacks.save":
		var p struct {
			ID          string              `json:"id"`
			StackDir    string              `json:"stack_dir"`
			ComposePath string              `json:"compose_path"`
			ComposeYAML string              `json:"compose_yaml"`
			EnvContent  string              `json:"env_content"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.SaveComposeStackFiles(ctx, p.ID, p.StackDir, p.ComposePath, p.ComposeYAML, p.EnvContent, p.Confirm)

	case "ssh.stacks.control":
		var p struct {
			ID       string              `json:"id"`
			StackDir string              `json:"stack_dir"`
			Action   string              `json:"action"`
			Confirm  safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ControlComposeStack(ctx, p.ID, p.StackDir, p.Action, p.Confirm)

	case "ssh.stacks.create":
		var p struct {
			ID          string              `json:"id"`
			Name        string              `json:"name"`
			Dir         string              `json:"dir"`
			ComposeYAML string              `json:"compose_yaml"`
			EnvContent  string              `json:"env_content"`
			StartNow    bool                `json:"start_now"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.CreateComposeStack(ctx, p.ID, p.Name, p.Dir, p.ComposeYAML, p.EnvContent, p.StartNow, p.Confirm)

	case "ssh.docker.prune":
		var p struct {
			ID      string              `json:"id"`
			Mode    string              `json:"mode"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.PruneDockerResources(ctx, p.ID, p.Mode, p.Confirm)

	case "ssh.sites.list":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ListRemoteSites(ctx, p.ID)

	case "ssh.sites.save":
		var p struct {
			ID         string              `json:"id"`
			ConfigPath string              `json:"config_path"`
			Engine     string              `json:"engine"`
			Content    string              `json:"content"`
			Confirm    safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.SaveRemoteSiteConfig(ctx, p.ID, p.ConfigPath, p.Engine, p.Content, p.Confirm)

	case "ssh.sites.create_proxy":
		var p struct {
			ID      string                         `json:"id"`
			Spec    sshbroker.ReverseProxySiteSpec `json:"spec"`
			Confirm safety.ConfirmToken            `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.CreateReverseProxySite(ctx, p.ID, p.Spec, p.Confirm)

	case "ssh.procs.list":
		var p struct {
			ID     string `json:"id"`
			SortBy string `json:"sort_by"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ListRemoteProcesses(ctx, p.ID, p.SortBy)

	case "ssh.procs.kill":
		var p struct {
			ID      string              `json:"id"`
			PID     int                 `json:"pid"`
			Signal  string              `json:"signal"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.KillRemoteProcess(ctx, p.ID, p.PID, p.Signal, p.Confirm)

	case "ssh.firewall.inspect":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.InspectRemoteFirewall(ctx, p.ID)

	case "ssh.firewall.apply":
		var p struct {
			ID       string              `json:"id"`
			Op       string              `json:"op"`
			PortSpec string              `json:"port_spec"`
			Proto    string              `json:"proto"`
			RuleNum  int                 `json:"rule_num"`
			Confirm  safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ApplyFirewallRule(ctx, p.ID, p.Op, p.PortSpec, p.Proto, p.RuleNum, p.Confirm)

	case "ssh.system.tune":
		var p struct {
			ID      string              `json:"id"`
			Action  string              `json:"action"`
			Value   string              `json:"value"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ApplySystemTuning(ctx, p.ID, p.Action, p.Value, p.Confirm)

	case "ssh.sftp.search":
		var p struct {
			ID      string `json:"id"`
			RootDir string `json:"root_dir"`
			Keyword string `json:"keyword"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.SearchRemoteFiles(ctx, p.ID, p.RootDir, p.Keyword)

	case "ssh.cron.list":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ListRemoteCronJobs(ctx, p.ID)

	case "ssh.cron.mutate":
		var p struct {
			ID       string              `json:"id"`
			Op       string              `json:"op"`
			Index    int                 `json:"index"`
			Schedule string              `json:"schedule"`
			Command  string              `json:"command"`
			Confirm  safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.MutateRemoteCronJob(ctx, p.ID, p.Op, p.Index, p.Schedule, p.Command, p.Confirm)

	case "ssh.backup.list":
		return e.SSH.ListBackupPolicies()

	case "ssh.backup.save":
		var p struct {
			Policy  sshbroker.BackupPolicy `json:"policy"`
			Confirm safety.ConfirmToken    `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		saved, err := e.SSH.SaveBackupPolicy(ctx, p.Policy, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return saved, err

	case "ssh.backup.delete":
		var p struct {
			ID      string              `json:"id"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		err := e.SSH.DeleteBackupPolicy(ctx, p.ID, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return map[string]any{"deleted": p.ID}, err

	case "ssh.backup.snapshots":
		var p struct {
			PolicyID string `json:"policy_id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ListBackupSnapshots(ctx, p.PolicyID)

	case "ssh.backup.run":
		var p struct {
			PolicyID string              `json:"policy_id"`
			Confirm  safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.StartSSHBackupRun(ctx, p.PolicyID, p.Confirm)

	case "ssh.backup.restore":
		var p struct {
			PolicyID     string              `json:"policy_id"`
			SnapshotID   string              `json:"snapshot_id"`
			TargetHostID string              `json:"target_host_id"`
			Confirm      safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.StartSSHBackupRestore(ctx, p.PolicyID, p.SnapshotID, p.TargetHostID, p.Confirm)

	case "ssh.migrate.inspect":
		var p struct {
			SourceHostID string `json:"source_host_id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.InspectMigrationCandidate(ctx, p.SourceHostID)

	case "ssh.migrate.run":
		var p struct {
			Spec    sshbroker.MigrationSpec `json:"spec"`
			Confirm safety.ConfirmToken     `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.StartSSHMigration(ctx, p.Spec, p.Confirm)

	case "project.release.template":
		var p struct {
			ProjectID    string   `json:"project_id"`
			TemplateKind string   `json:"template_kind"`
			HostIDs      []string `json:"host_ids"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return map[string]string{"toml": actionrun.GenerateReleaseTemplate(p.TemplateKind, p.HostIDs, p.ProjectID)}, nil

	case "project.release.rollback":
		var p struct {
			ProjectID   string              `json:"project_id"`
			HostID      string              `json:"host_id"`
			PrevPath    string              `json:"prev_path"`
			RollbackCmd string              `json:"rollback_cmd"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.RollbackProjectRemoteRelease(ctx, p.ProjectID, p.HostID, p.PrevPath, p.RollbackCmd, p.Confirm)

	default:
		return nil, safety.NewInvalidError("未知远程主机操作: " + method)
	}
}
