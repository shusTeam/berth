package desktop

import (
	"context"
	"time"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func (s *Service) GetGitFileDiff(projectDir, relPath string, staged bool) (projects.GitFileDiffResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return s.engine.Projects.GetGitFileDiff(ctx, projectDir, relPath, staged)
}

func (s *Service) StageGitFiles(projectDir string, paths []string, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "暂存 Git 文件")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err = s.engine.Projects.StageGitFiles(ctx, projectDir, paths, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return err
	}
	s.engine.Sampler.Invalidate("fleet")
	return nil
}

func (s *Service) UnstageGitFiles(projectDir string, paths []string, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "取消暂存 Git 文件")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err = s.engine.Projects.UnstageGitFiles(ctx, projectDir, paths, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return err
	}
	s.engine.Sampler.Invalidate("fleet")
	return nil
}

func (s *Service) DiscardGitFiles(projectDir string, paths []string, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "丢弃 Git 工作区改动")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err = s.engine.Projects.DiscardGitFiles(ctx, projectDir, paths, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return err
	}
	s.engine.Sampler.Invalidate("fleet")
	return nil
}

func (s *Service) CommitStagedGit(projectDir, message string, amend, confirmed bool) (head string, err error) {
	ctx, span := s.startFlow(context.Background(), "提交暂存 Git 改动")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	head, err = s.engine.Projects.CommitStaged(ctx, projectDir, message, amend, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("fleet")
	}
	return head, err
}

func (s *Service) ListGitBranches(projectDir string) ([]projects.GitBranchInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return s.engine.Projects.ListGitBranches(ctx, projectDir)
}

func (s *Service) CheckoutGitBranch(projectDir, branch string, create bool, startPoint string, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "切换 Git 分支")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err = s.engine.Projects.CheckoutGitBranch(ctx, projectDir, branch, create, startPoint, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return err
	}
	s.engine.Sampler.Invalidate("fleet")
	return nil
}

func (s *Service) DeleteGitBranch(projectDir, branch string, force, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "删除 Git 分支")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err = s.engine.Projects.DeleteGitBranch(ctx, projectDir, branch, force, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return err
	}
	s.engine.Sampler.Invalidate("fleet")
	return nil
}

func (s *Service) ListGitStashes(projectDir string) ([]projects.GitStashEntry, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	return s.engine.Projects.ListGitStashes(ctx, projectDir)
}

func (s *Service) StashGitChanges(projectDir, message string, includeUntracked, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "贮藏 Git 工作区改动")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err = s.engine.Projects.StashGitChanges(ctx, projectDir, message, includeUntracked, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return err
	}
	s.engine.Sampler.Invalidate("fleet")
	return nil
}

func (s *Service) ApplyGitStash(projectDir, ref, op string, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "应用或清理 Git 贮藏")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err = s.engine.Projects.ApplyGitStash(ctx, projectDir, ref, op, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return err
	}
	s.engine.Sampler.Invalidate("fleet")
	return nil
}

func (s *Service) ListProjectWorktrees(projectIDOrDir string) ([]projects.WorktreeInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	return s.engine.ListProjectWorktrees(ctx, projectIDOrDir)
}

func (s *Service) CreateProjectWorktree(projectIDOrDir string, opts projects.CreateWorktreeOptions, confirmed bool) (info projects.WorktreeInfo, err error) {
	ctx, span := s.startFlow(context.Background(), "创建受管 Worktree")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	return s.engine.CreateProjectWorktree(ctx, projectIDOrDir, opts, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) RemoveProjectWorktree(projectIDOrDir, worktreePath string, deleteBranch, force, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "移除项目 Worktree")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	return s.engine.RemoveProjectWorktree(ctx, projectIDOrDir, worktreePath, deleteBranch, force, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) DetachWorktreeSharedDir(worktreePath, relDir string, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "脱离 Worktree 共享目录")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return s.engine.DetachProjectWorktreeSharedDir(ctx, worktreePath, relDir, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) PruneProjectWorktrees(projectIDOrDir string, confirmed bool) (err error) {
	ctx, span := s.startFlow(context.Background(), "清理失效 Worktree 记录")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return s.engine.PruneProjectWorktrees(ctx, projectIDOrDir, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) SaveWorktreePolicy(policy config.WorktreePolicySpec, confirmed bool) (eff config.EffectiveWorktreePolicy, err error) {
	ctx, span := s.startFlow(context.Background(), "保存全局 Worktree 策略")
	defer func() { telemetry.EndSpan(span, err) }()
	if err = s.engine.Config.SaveWorktreePolicy(ctx, policy, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return config.EffectiveWorktreePolicy{}, err
	}
	snap, _ := s.engine.Config.Snapshot()
	if snap == nil {
		return config.EffectiveWorktreePolicy{}, nil
	}
	return snap.Worktree, nil
}

func (s *Service) SaveGitHubPolicy(policy config.GitHubPolicySpec, confirmed bool) (eff config.EffectiveGitHubPolicy, err error) {
	ctx, span := s.startFlow(context.Background(), "保存 GitHub 策略")
	defer func() { telemetry.EndSpan(span, err) }()
	if err = s.engine.Config.SaveGitHubPolicy(ctx, policy, safety.ConfirmToken{Confirmed: confirmed}); err != nil {
		return config.EffectiveGitHubPolicy{}, err
	}
	snap, _ := s.engine.Config.Snapshot()
	if snap == nil {
		return config.EffectiveGitHubPolicy{}, nil
	}
	return snap.GitHub, nil
}

func (s *Service) SaveProjectWorktree(projectID string, spec config.ProjectWorktreeSpec, confirmed bool) (rp config.ResolvedProject, err error) {
	ctx, span := s.startFlow(context.Background(), "保存项目 Worktree 配置")
	defer func() { telemetry.EndSpan(span, err) }()
	rp, err = s.engine.Config.SaveProjectWorktree(ctx, projectID, spec, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("fleet")
	}
	return rp, err
}

func (s *Service) ReloadAllConfigs() ([]config.ConfigDiagnostic, error) {
	_, diags, err := s.engine.Config.Reload(context.Background())
	s.engine.Sampler.Invalidate("fleet", "runtime", "storage")
	if diags == nil {
		diags = []config.ConfigDiagnostic{}
	}
	return diags, err
}
