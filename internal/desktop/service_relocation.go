package desktop

import (
	"context"
	"os"

	"berth/internal/actionrun"
	"berth/internal/placement"
	"berth/internal/safety"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) PlanRelocation(src, dst string) (placement.RelocationPlan, error) {
	return s.engine.Placement.PlanRelocation(context.Background(), src, dst)
}

func (s *Service) StartRelocation(plan placement.RelocationPlan, confirmed bool) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "迁移目录并建立联接")
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.StartRelocation(ctx, plan, safety.ConfirmToken{Confirmed: confirmed}, "桌面")
}

func (s *Service) TrashRelocationBackup(operation string) (err error) {
	ctx, span := s.startFlow(context.Background(), "回收目录迁移旧备份", attribute.String("operation.id", operation))
	defer func() { telemetry.EndSpan(span, err) }()
	_, err = s.engine.Placement.TrashRelocationBackup(ctx, operation, safety.ConfirmToken{Confirmed: true})
	return err
}

func (s *Service) MiseInstall(spec string) (string, error) {
	version, err := s.engine.Placement.MiseInstall(context.Background(), spec, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("storage")
	}
	return version, err
}

func (s *Service) MiseUse(spec string, confirmed bool) (string, error) {
	if os.Getenv("BERTH_DATA_DIR") != "" {
		return "", safety.NewBlockedError("isolated_data", "隔离实例不能改动 mise 全局版本")
	}
	version, err := s.engine.Placement.MiseUse(context.Background(), spec, safety.ConfirmToken{Confirmed: confirmed})
	if err == nil {
		s.engine.Sampler.Invalidate("storage")
	}
	return version, err
}
