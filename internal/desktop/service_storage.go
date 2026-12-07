package desktop

import (
	"context"

	"berth/internal/core"
	"berth/internal/placement"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func (s *Service) GetVolumeOverview() []placement.DiskGauge {
	ctx, span := s.engine.Telemetry.StartFlow(context.Background(), "读取卷容量")
	defer span.End()
	return s.engine.Placement.VolumeOverview(ctx)
}

func (s *Service) GetStorageWorkspace(freshAudit, measureCaches bool) (core.StorageWorkspaceView, error) {
	return s.engine.Sampler.GetStorage(context.Background(), freshAudit, measureCaches)
}

func (s *Service) StartFastSpaceScan(root string, maxDepth, topN int, skipCloud bool) (core.FastScanStartResult, error) {
	return s.engine.StartFastScan(context.Background(), placement.FastScanOptions{
		Root: root, MaxDepth: maxDepth, TopN: topN,
		SkipCloudPlaceholders: skipCloud, IncludeCloudPlaceholders: !skipCloud,
	}, func(event core.FastScanEvent) {
		s.emitAlways(event.Name, event)
	})
}

func (s *Service) CancelFastSpaceScan(scanID string) error {
	return s.engine.CancelFastScan(scanID)
}

func (s *Service) GetFastSpaceScan(scanID string) (core.FastScanSnapshot, error) {
	return s.engine.GetFastScan(scanID)
}

func (s *Service) ApplyPlacement(acceptIDs, declineIDs []string, hotRoot string, minFreeGB float64) (aud placement.PlacementAudit, err error) {
	ctx, span := s.startFlow(context.Background(), "应用存储放置建议")
	defer func() { telemetry.EndSpan(span, err) }()
	aud, err = s.engine.Placement.Apply(ctx, acceptIDs, declineIDs, hotRoot, minFreeGB, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		placement.InvalidateToolchainCache()
		s.engine.Sampler.Invalidate("storage")
	}
	return aud, err
}

func (s *Service) ApplyPlacementWithMode(acceptIDs, declineIDs []string, hotRoot string, minFreeGB float64, oldCacheMode string) (aud placement.PlacementAudit, err error) {
	ctx, span := s.startFlow(context.Background(), "按指定模式应用存储放置")
	defer func() { telemetry.EndSpan(span, err) }()
	aud, err = s.engine.Placement.ApplyWithMode(ctx, acceptIDs, declineIDs, hotRoot, minFreeGB, oldCacheMode, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		placement.InvalidateToolchainCache()
		s.engine.Sampler.Invalidate("storage")
	}
	return aud, err
}

func (s *Service) CleanUserPath() (res map[string]any, err error) {
	ctx, span := s.startFlow(context.Background(), "清理失效 PATH 条目")
	defer func() { telemetry.EndSpan(span, err) }()
	res, err = s.engine.Placement.CleanUserPath(ctx, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		placement.InvalidateToolchainCache()
		s.engine.Sampler.Invalidate("storage")
	}
	return res, err
}

func (s *Service) CleanUserEnvDuplicates() (res map[string]any, err error) {
	ctx, span := s.startFlow(context.Background(), "清理重复环境变量")
	defer func() { telemetry.EndSpan(span, err) }()
	res, err = s.engine.Placement.CleanUserEnvDuplicates(ctx, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("storage")
	}
	return res, err
}

func (s *Service) FixWSLConfig() (res map[string]any, err error) {
	ctx, span := s.startFlow(context.Background(), "写入推荐 .wslconfig")
	defer func() { telemetry.EndSpan(span, err) }()
	res, err = s.engine.Placement.FixWSLConfig(ctx, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("storage", "memory")
	}
	return res, err
}

func (s *Service) SampleMemory(fresh bool) (placement.MemorySample, error) {
	return s.engine.Sampler.GetMemory(context.Background(), fresh)
}

// GetDockerContainers 是本机页的轻量读取：只列容器，不连带存储审计与项目扫描。
