package desktop

import (
	"context"

	"berth/internal/config"
	"berth/internal/core"
	"berth/internal/safety"
	"berth/internal/supervisor"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) GetServiceStates() []supervisor.ManagedServiceView {
	return s.engine.Supervisor.ServiceStates(context.Background())
}

func (s *Service) GetRuntimeWorkspace(fresh bool) (supervisor.RuntimeSnapshot, error) {
	return s.engine.Sampler.GetRuntime(context.Background(), fresh)
}

// StartProject 由界面点击触发即视为确认启动；approveCommand 为真表示主人已在确认框里看过并批准未批准的启动命令。
func (s *Service) StartProject(projectID string, services []string, approveCommand bool) (snap supervisor.RuntimeSnapshot, err error) {
	ctx, span := s.startFlow(context.Background(), "启动项目服务", attribute.String("project.id", projectID))
	defer func() { telemetry.EndSpan(span, err) }()
	tok := safety.ConfirmToken{Confirmed: true, CommandApproved: approveCommand}
	if err = s.engine.StartProjectZeroConfig(ctx, projectID, services, tok); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime", "fleet")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) StopProject(projectID string) (snap supervisor.RuntimeSnapshot, err error) {
	ctx, span := s.startFlow(context.Background(), "停止项目服务", attribute.String("project.id", projectID))
	defer func() { telemetry.EndSpan(span, err) }()
	tok := safety.ConfirmToken{Confirmed: true}
	if err = s.engine.Supervisor.StopProject(ctx, projectID, tok); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime", "fleet")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) StopService(projectID, serviceName string) (snap supervisor.RuntimeSnapshot, err error) {
	ctx, span := s.startFlow(context.Background(), "停止单个服务", attribute.String("project.id", projectID), attribute.String("service.name", serviceName))
	defer func() { telemetry.EndSpan(span, err) }()
	tok := safety.ConfirmToken{Confirmed: true}
	if err = s.engine.Supervisor.StopService(ctx, projectID, serviceName, tok); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime", "fleet")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) RestartService(projectID, serviceName string) (snap supervisor.RuntimeSnapshot, err error) {
	ctx, span := s.startFlow(context.Background(), "重启服务", attribute.String("project.id", projectID), attribute.String("service.name", serviceName))
	defer func() { telemetry.EndSpan(span, err) }()
	tok := safety.ConfirmToken{Confirmed: true}
	if err = s.engine.Supervisor.RestartService(ctx, projectID, serviceName, tok); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) GetServiceLogs(projectID, serviceName string, limit int) ([]string, error) {
	return s.engine.Supervisor.ServiceLogs(projectID, serviceName, limit)
}

func (s *Service) StopUnregistered(id safety.ProcessIdentity) (snap supervisor.RuntimeSnapshot, err error) {
	ctx, span := s.startFlow(context.Background(), "结束未登记进程", attribute.Int("pid", int(id.PID)))
	defer func() { telemetry.EndSpan(span, err) }()
	if err = s.engine.Supervisor.StopUnregisteredProcess(ctx, id, safety.ConfirmToken{Confirmed: true}); err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	s.engine.Sampler.Invalidate("runtime")
	return s.engine.Sampler.GetRuntime(ctx, true)
}

func (s *Service) AdoptUnregistered(projectName, localPath, serviceName, command string, port int) (pf config.ProjectFile, err error) {
	ctx, span := s.startFlow(context.Background(), "收编未登记服务")
	defer func() { telemetry.EndSpan(span, err) }()
	pf, err = s.engine.Supervisor.AdoptUnregisteredService(ctx, projectName, localPath, serviceName, command, port, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("runtime", "fleet", "sync")
	}
	return pf, err
}
