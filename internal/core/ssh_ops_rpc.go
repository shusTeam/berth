package core

import (
	"context"
	"fmt"
	"strings"

	"berth/internal/actionrun"
	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func (e *Engine) StartSSHBackupRun(ctx context.Context, policyID string, tok safety.ConfirmToken) (actionrun.Run, error) {
	if err := e.SSH.CheckBackupRunConfirm(policyID, tok); err != nil {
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
	if err := e.SSH.CheckBackupRestoreConfirm(policyID, targetHostID, tok); err != nil {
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
	if err := e.SSH.CheckMigrationConfirm(spec, tok); err != nil {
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
