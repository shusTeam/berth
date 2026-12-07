package desktop

import (
	"context"
	"time"

	"berth/internal/core"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func (s *Service) InspectWorktreeReap(target string, req projects.ReapRequest) (result []projects.ReapCandidate, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	return s.engine.InspectWorktreeReap(ctx, target, req)
}

func (s *Service) PlanWorktreeReap(target string, req projects.ReapRequest) (result projects.ReapPlanResult, err error) {
	ctx, span := s.startFlow(context.Background(), "计划收割受管 Worktree")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	return s.engine.PlanWorktreeReap(ctx, target, req)
}

func (s *Service) ExecuteWorktreeReap(target, planDigest string, confirm safety.ConfirmToken) (result projects.ReapExecResult, err error) {
	ctx, span := s.startFlow(context.Background(), "执行受管 Worktree 收割")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	result, err = s.engine.ExecuteWorktreeReap(ctx, target, planDigest, confirm)
	if result.OperationID != "" {
		s.engine.Sampler.Invalidate("fleet", "runtime")
	}
	return
}

func (s *Service) GetWorktreeLeases(target string) (core.WorktreeLeasesView, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	return s.engine.GetWorktreeLeases(ctx, target)
}

func (s *Service) CleanupOrphanWorktreeLease(target, worktreePath string, process safety.ProcessIdentity, confirm safety.ConfirmToken) (result core.CleanupOrphanLeaseResult, err error) {
	ctx, span := s.startFlow(context.Background(), "清理 Worktree 孤儿租约")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	result, err = s.engine.CleanupOrphanWorktreeLease(ctx, target, worktreePath, process, confirm)
	if err == nil {
		s.engine.Sampler.Invalidate("fleet", "runtime")
	}
	return
}

func (s *Service) GetWorktreeSpotlight(target string) (core.WorktreeSpotlightStatus, error) {
	return s.engine.GetWorktreeSpotlight(target)
}

func (s *Service) StartWorktreeSpotlight(target, listenAddr string, spotlightTarget projects.SpotlightTarget) (result core.WorktreeSpotlightStatus, err error) {
	ctx, span := s.startFlow(context.Background(), "启动 Worktree 预览入口")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return s.engine.StartWorktreeSpotlight(ctx, target, listenAddr, spotlightTarget)
}

func (s *Service) SwitchWorktreeSpotlight(target string, spotlightTarget projects.SpotlightTarget) (result core.WorktreeSpotlightStatus, err error) {
	ctx, span := s.startFlow(context.Background(), "切换 Worktree 预览入口")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return s.engine.SwitchWorktreeSpotlight(ctx, target, spotlightTarget)
}

func (s *Service) StopWorktreeSpotlight(target string) (err error) {
	ctx, span := s.startFlow(context.Background(), "停止 Worktree 预览入口")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err = ctx.Err(); err != nil {
		return err
	}
	err = s.engine.StopWorktreeSpotlight(target)
	if err == nil {
		s.engine.Sampler.Invalidate("fleet", "runtime")
	}
	return
}

func (s *Service) ApplyWorktreeStateForks(req projects.StateForkRequest, confirm safety.ConfirmToken) (result projects.StateForkResult, err error) {
	ctx, span := s.startFlow(context.Background(), "分叉 Worktree 数据")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	result, err = s.engine.ApplyWorktreeStateForks(ctx, req, confirm)
	if result.OperationID != "" {
		s.engine.Sampler.Invalidate("fleet", "runtime")
	}
	return
}

func (s *Service) DestroyWorktreeStateForks(operationID, postgresURL string, confirm safety.ConfirmToken) (result core.DestroyWorktreeStateForksResult, err error) {
	ctx, span := s.startFlow(context.Background(), "销毁 Worktree 数据分叉")
	defer func() { telemetry.EndSpan(span, err) }()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	result, err = s.engine.DestroyWorktreeStateForks(ctx, operationID, postgresURL, confirm)
	if result.Status == "rolled_back" {
		s.engine.Sampler.Invalidate("fleet", "runtime")
	}
	return
}
