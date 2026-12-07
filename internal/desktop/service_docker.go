package desktop

import (
	"context"

	"berth/internal/actionrun"
	"berth/internal/core"
	"berth/internal/docker"
	"berth/internal/safety"
	"berth/internal/supervisor"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) GetDockerContainers(fresh bool) (docker.Inventory, error) {
	return s.engine.Sampler.GetDocker(context.Background(), fresh)
}

func (s *Service) StartRecycle(items []core.RecycleItem, confirmed, idleConfirmed, disposableConfirmed bool) (run actionrun.Run, err error) {
	ctx, span := s.startFlow(context.Background(), "批量安全回收", attribute.Int("recycle.items", len(items)))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.StartRecycle(ctx, items, safety.ConfirmToken{
		Confirmed: confirmed, IdleConfirmed: idleConfirmed, DisposableOK: disposableConfirmed,
	}, "桌面")
}

func (s *Service) ControlDockerContainer(ref, action string) (snap supervisor.RuntimeSnapshot, err error) {
	ctx, span := s.startFlow(context.Background(), "控制本机容器", attribute.String("container.ref", ref), attribute.String("container.action", action))
	defer func() { telemetry.EndSpan(span, err) }()
	if _, err = s.engine.Docker.ControlContainer(ctx, "", ref, action, safety.ConfirmToken{Confirmed: true}); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Supervisor.InvalidateContainersCache()
	s.engine.Sampler.Invalidate("runtime", "storage", "fleet")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) GetDockerContainerLogs(ref string, limit int, sinceStart bool) ([]string, error) {
	res, err := s.engine.Docker.ContainerLogs(context.Background(), "", ref, limit, sinceStart)
	if err != nil {
		return nil, err
	}
	if lines, ok := res["lines"].([]string); ok {
		return lines, nil
	}
	return []string{}, nil
}
