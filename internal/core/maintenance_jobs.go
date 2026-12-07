package core

import (
	"context"
	"strings"

	"berth/internal/actionrun"
	"berth/internal/placement"
	"berth/internal/safety"
)

func (e *Engine) maintenanceJob(ctx context.Context, source, category, id, title string, run func(context.Context) (any, string, bool, error)) (actionrun.Run, error) {
	return e.Actions.StartJob(ctx, actionrun.JobSpec{Source: source, Category: category, ActionID: id, Title: title, Steps: []string{title}},
		func(ctx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
			ctl.Step(0, "running", 5)
			ctl.Log("stdout", title)
			result, journal, undoable, err := run(ctx)
			if err != nil {
				ctl.Step(0, "failed", -1)
				ctl.Log("stderr", err.Error())
			}
			return result, journal, undoable, err
		})
}

func (e *Engine) StartRelocation(ctx context.Context, plan placement.RelocationPlan, tok safety.ConfirmToken, source string) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(tok, "迁移目录"); err != nil {
		return actionrun.Run{}, err
	}
	return e.maintenanceJob(ctx, source, "backup", "relocate", "迁移目录", func(ctx context.Context) (any, string, bool, error) {
		entry, err := e.Placement.ApplyRelocation(ctx, plan, tok)
		if err == nil {
			e.Sampler.Invalidate("storage")
		}
		if entry == nil {
			return nil, "", false, err
		}
		return entry, entry.OperationID, err == nil, err
	})
}

func (e *Engine) StartSync(ctx context.Context, direction, digest string, tok safety.ConfirmToken, source string) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(tok, "同步配置"); err != nil {
		return actionrun.Run{}, err
	}
	if (direction != "pull" && direction != "push") || strings.TrimSpace(digest) == "" {
		return actionrun.Run{}, safety.NewInvalidError("同步需要有效方向及预览摘要")
	}
	return e.maintenanceJob(ctx, source, "config", "sync_"+direction, "同步配置", func(ctx context.Context) (any, string, bool, error) {
		result, err := e.Sync.ApplySyncPreview(ctx, direction, digest, tok)
		if err == nil {
			e.Sampler.Invalidate("all")
		}
		return result, "", false, err
	})
}

func (e *Engine) StartRestore(ctx context.Context, tok safety.ConfirmToken, source string) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(tok, "恢复环境"); err != nil {
		return actionrun.Run{}, err
	}
	return e.maintenanceJob(ctx, source, "backup", "restore", "恢复环境", func(ctx context.Context) (any, string, bool, error) {
		result, err := e.Sync.Restore(ctx, true, tok, e.CheckRestorePlacement)
		e.Sampler.Invalidate("all")
		return result, "", false, err
	})
}

type RecycleItem struct {
	Kind   string `json:"kind"`
	Target string `json:"target"`
}

func (e *Engine) StartRecycle(ctx context.Context, items []RecycleItem, tok safety.ConfirmToken, source string) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(tok, "回收所选项"); err != nil {
		return actionrun.Run{}, err
	}
	steps := make([]string, 0, len(items))
	seen := make(map[RecycleItem]bool, len(items))
	var targets []RecycleItem
	for _, item := range items {
		switch item.Kind {
		case "artifact", "cache", "docker-image", "docker-volume", "docker-build-cache", "backup":
		default:
			return actionrun.Run{}, safety.NewInvalidError("未知回收类型")
		}
		if strings.TrimSpace(item.Target) == "" {
			return actionrun.Run{}, safety.NewInvalidError("回收目标不能为空")
		}
		if !seen[item] {
			seen[item] = true
			targets = append(targets, item)
			steps = append(steps, item.Target)
		}
	}
	if len(targets) == 0 {
		return actionrun.Run{}, safety.NewInvalidError("请选择回收项目")
	}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{Source: source, Category: "backup", ActionID: "recycle", Title: "回收所选项", Steps: steps},
		func(ctx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
			defer e.Sampler.Invalidate("storage", "fleet", "runtime")
			journals := make([]string, 0, len(targets))
			result := map[string]any{"journal_ids": journals, "completed": 0}
			for i, item := range targets {
				if err := ctx.Err(); err != nil {
					return result, "", false, err
				}
				ctl.Step(i, "running", i*100/len(targets))
				journal, err := e.recycleItem(ctx, item, tok)
				if err != nil {
					ctl.Step(i, "failed", -1)
					ctl.Log("stderr", err.Error())
					return result, "", false, err
				}
				if journal != "" {
					journals = append(journals, journal)
					result["journal_ids"] = journals
				}
				result["completed"] = i + 1
				ctl.Step(i, "succeeded", (i+1)*100/len(targets))
			}
			primaryJournal := ""
			if len(journals) > 0 {
				primaryJournal = journals[len(journals)-1]
			}
			undoable := primaryJournal != "" && safety.CanRollbackJournal(e.DataDir, primaryJournal)
			return result, primaryJournal, undoable, nil
		})
}

func (e *Engine) recycleItem(ctx context.Context, item RecycleItem, tok safety.ConfirmToken) (string, error) {
	switch item.Kind {
	case "artifact":
		runtime, err := e.Supervisor.RuntimeOverview(ctx)
		if err != nil {
			return "", err
		}
		running := map[string]int{}
		for _, service := range runtime.ManagedServices {
			if service.PID > 0 {
				running[service.ProjectID]++
			}
		}
		locked, err := e.Placement.ActiveLockedPaths()
		if err != nil {
			return "", err
		}
		entry, _, err := e.Projects.CleanArtifacts(ctx, []string{item.Target}, running, locked, tok)
		if entry != nil {
			return entry.OperationID, err
		}
		return "", err
	case "cache":
		plan, err := e.Placement.PlanToolCacheCleanup(ctx, item.Target)
		if err != nil {
			return "", err
		}
		tok.PlanID, tok.PlanDigest = plan.PlanID, plan.Digest
		result, err := e.Placement.ApplyToolCacheCleanup(ctx, plan, tok)
		id, _ := result["operation_id"].(string)
		return id, err
	case "backup":
		return e.Placement.TrashRelocationBackup(ctx, item.Target, tok)
	default:
		kind := strings.TrimPrefix(item.Kind, "docker-")
		plan, err := e.Docker.PlanCleanup(ctx, "", kind, []string{item.Target}, 168, tok.DisposableOK)
		if err != nil {
			return "", err
		}
		tok.PlanID, tok.PlanDigest = plan.PlanID, plan.Digest
		result, err := e.Docker.ApplyCleanup(ctx, "", plan, tok)
		e.Supervisor.InvalidateContainersCache()
		id, _ := result["operation_id"].(string)
		return id, err
	}
}
