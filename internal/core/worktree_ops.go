package core

import (
	"context"
	"strings"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
)

func (e *Engine) resolveProjectForWorktree(projectIDOrDir string) (string, string, config.EffectiveWorktreePolicy, config.ProjectWorktreeSpec, error) {
	snap, _ := e.Config.Snapshot()
	if snap == nil {
		return "", "", config.EffectiveWorktreePolicy{}, config.ProjectWorktreeSpec{}, safety.NewInvalidError("配置尚未就绪")
	}
	key := strings.TrimSpace(projectIDOrDir)
	if rp, ok := snap.Projects[key]; ok {
		return rp.Project.ID, rp.Project.LocalPath, snap.Worktree, rp.Project.Worktree, nil
	}
	for id, rp := range snap.Projects {
		if strings.EqualFold(strings.TrimRight(rp.Project.LocalPath, `\/`), strings.TrimRight(key, `\/`)) {
			return id, rp.Project.LocalPath, snap.Worktree, rp.Project.Worktree, nil
		}
	}
	if key != "" {
		return sanitizeFallbackID(key), key, snap.Worktree, config.ProjectWorktreeSpec{}, nil
	}
	return "", "", snap.Worktree, config.ProjectWorktreeSpec{}, safety.NewInvalidError("请提供有效的项目 ID 或目录")
}

func sanitizeFallbackID(dir string) string {
	base := strings.TrimSpace(dir)
	for _, sep := range []string{"/", `\`} {
		if idx := strings.LastIndex(base, sep); idx >= 0 && idx+1 < len(base) {
			base = base[idx+1:]
		}
	}
	if base == "" {
		return "project"
	}
	return strings.ToLower(base)
}

func (e *Engine) ListProjectWorktrees(ctx context.Context, projectIDOrDir string) ([]projects.WorktreeInfo, error) {
	id, dir, gCfg, pCfg, err := e.resolveProjectForWorktree(projectIDOrDir)
	if err != nil {
		return nil, err
	}
	return e.Projects.ListWorktrees(ctx, id, dir, gCfg, pCfg)
}

func (e *Engine) CreateProjectWorktree(ctx context.Context, projectIDOrDir string, opts projects.CreateWorktreeOptions, tok safety.ConfirmToken) (projects.WorktreeInfo, error) {
	id, dir, gCfg, pCfg, err := e.resolveProjectForWorktree(projectIDOrDir)
	if err != nil {
		return projects.WorktreeInfo{}, err
	}
	wt, err := e.Projects.CreateWorktree(ctx, id, dir, opts, gCfg, pCfg, tok)
	if err == nil {
		e.Sampler.Invalidate("fleet", "runtime")
	}
	return wt, err
}

func (e *Engine) RemoveProjectWorktree(ctx context.Context, projectIDOrDir, worktreePath string, deleteBranch, force bool, tok safety.ConfirmToken) error {
	id, dir, gCfg, pCfg, err := e.resolveProjectForWorktree(projectIDOrDir)
	if err != nil {
		return err
	}
	if err := e.Projects.RemoveWorktree(ctx, id, dir, worktreePath, deleteBranch, force, gCfg, pCfg, tok); err != nil {
		return err
	}
	e.Sampler.Invalidate("fleet", "runtime")
	return nil
}

func (e *Engine) DetachProjectWorktreeSharedDir(ctx context.Context, worktreePath, relDir string, tok safety.ConfirmToken) error {
	return e.Projects.DetachWorktreeSharedDir(ctx, worktreePath, relDir, tok)
}

func (e *Engine) PruneProjectWorktrees(ctx context.Context, projectIDOrDir string, tok safety.ConfirmToken) error {
	_, dir, _, _, err := e.resolveProjectForWorktree(projectIDOrDir)
	if err != nil {
		return err
	}
	return e.Projects.PruneWorktrees(ctx, dir, tok)
}
