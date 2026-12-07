package core

import (
	"context"
	"encoding/json"

	"berth/internal/config"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"service.start":              (*Engine).rpcServiceStart,
		"service.start_overrides":    (*Engine).rpcServiceStartOverrides,
		"service.save":               (*Engine).rpcServiceSave,
		"service.form":               (*Engine).rpcServiceForm,
		"service.patch":              (*Engine).rpcServicePatch,
		"service.delete":             (*Engine).rpcServiceDelete,
		"service.adopt_and_restart":  (*Engine).rpcServiceAdoptAndRestart,
		"service.stop_project":       (*Engine).rpcServiceStopProject,
		"service.stop":               (*Engine).rpcServiceStop,
		"service.restart":            (*Engine).rpcServiceRestart,
		"service.logs":               (*Engine).rpcServiceLogs,
		"service.approve_command":    (*Engine).rpcServiceApproveCommand,
		"service.stop_unregistered":  (*Engine).rpcServiceStopUnregistered,
		"service.adopt_unregistered": (*Engine).rpcServiceAdoptUnregistered,
	})
}

func (e *Engine) rpcServiceStart(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID string              `json:"project_id"`
		Services  []string            `json:"services"`
		Confirm   safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.StartProjectZeroConfig(ctx, p.ProjectID, p.Services, p.Confirm); err != nil {
		return nil, err
	}
	e.Sampler.Invalidate("runtime", "fleet")
	return e.Supervisor.RuntimeOverview(ctx)
}

func (e *Engine) rpcServiceStartOverrides(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID     string              `json:"project_id"`
		Services      []string            `json:"services"`
		PortOverrides map[string]int      `json:"port_overrides"`
		Confirm       safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartProjectWithOverrides(ctx, p.ProjectID, p.Services, p.PortOverrides, p.Confirm)
}

func (e *Engine) rpcServiceSave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID   string              `json:"project_id"`
		LocalPath   string              `json:"local_path"`
		ServiceName string              `json:"service_name"`
		Spec        config.ServiceSpec  `json:"spec"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SaveProjectService(ctx, p.ProjectID, p.LocalPath, p.ServiceName, p.Spec, p.Confirm)
}

func (e *Engine) rpcServiceForm(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID   string `json:"project_id"`
		ServiceName string `json:"service_name"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Config.GetProjectServiceForm(p.ProjectID, p.ServiceName)
}

func (e *Engine) rpcServicePatch(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID   string                  `json:"project_id"`
		LocalPath   string                  `json:"local_path"`
		ServiceName string                  `json:"service_name"`
		Patch       config.ServiceSpecPatch `json:"patch"`
		Confirm     safety.ConfirmToken     `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.PatchProjectService(ctx, p.ProjectID, p.LocalPath, p.ServiceName, p.Patch, p.Confirm)
}

func (e *Engine) rpcServiceDelete(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID   string              `json:"project_id"`
		ServiceName string              `json:"service_name"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.DeleteProjectService(ctx, p.ProjectID, p.ServiceName, p.Confirm)
}

func (e *Engine) rpcServiceAdoptAndRestart(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Identity    safety.ProcessIdentity `json:"identity"`
		ProjectName string                 `json:"project_name"`
		LocalPath   string                 `json:"local_path"`
		ServiceName string                 `json:"service_name"`
		Command     string                 `json:"command"`
		Port        int                    `json:"port"`
		Confirm     safety.ConfirmToken    `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.AdoptAndRestartService(ctx, p.Identity, p.ProjectName, p.LocalPath, p.ServiceName, p.Command, p.Port, p.Confirm)
}

func (e *Engine) rpcServiceStopProject(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID string              `json:"project_id"`
		Confirm   safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.Supervisor.StopProject(ctx, p.ProjectID, p.Confirm); err != nil {
		return nil, err
	}
	e.Sampler.Invalidate("runtime", "fleet")
	return map[string]any{"stopped": p.ProjectID}, nil
}

func (e *Engine) rpcServiceStop(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID string              `json:"project_id"`
		Service   string              `json:"service"`
		Confirm   safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.Supervisor.StopService(ctx, p.ProjectID, p.Service, p.Confirm); err != nil {
		return nil, err
	}
	e.Sampler.Invalidate("runtime", "fleet")
	return map[string]any{"stopped": p.ProjectID + "/" + p.Service}, nil
}

func (e *Engine) rpcServiceRestart(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID string              `json:"project_id"`
		Service   string              `json:"service"`
		Confirm   safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.Supervisor.RestartService(ctx, p.ProjectID, p.Service, p.Confirm); err != nil {
		return nil, err
	}
	e.Sampler.Invalidate("runtime", "fleet")
	return map[string]any{"restarted": p.ProjectID + "/" + p.Service}, nil
}

func (e *Engine) rpcServiceLogs(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID string `json:"project_id"`
		Service   string `json:"service"`
		Limit     int    `json:"limit"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	lines, err := e.Supervisor.ServiceLogs(p.ProjectID, p.Service, p.Limit)
	if err != nil {
		return nil, err
	}
	return map[string]any{"lines": lines}, nil
}

func (e *Engine) rpcServiceApproveCommand(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Scope      string              `json:"scope"`
		ProjectID  string              `json:"project_id"`
		Service    string              `json:"service"`
		Command    string              `json:"command"`
		WorkingDir string              `json:"working_dir"`
		Confirm    safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return safety.ApproveCommand(e.DataDir, p.Scope, p.ProjectID, p.Service, p.Command, p.WorkingDir, p.Confirm)
}

func (e *Engine) rpcServiceStopUnregistered(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Identity safety.ProcessIdentity `json:"identity"`
		Confirm  safety.ConfirmToken    `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.Supervisor.StopUnregisteredProcess(ctx, p.Identity, p.Confirm); err != nil {
		return nil, err
	}
	e.Sampler.Invalidate("runtime")
	return map[string]any{"stopped_pid": p.Identity.PID}, nil
}

func (e *Engine) rpcServiceAdoptUnregistered(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectName string              `json:"project_name"`
		LocalPath   string              `json:"local_path"`
		ServiceName string              `json:"service_name"`
		Command     string              `json:"command"`
		Port        int                 `json:"port"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Supervisor.AdoptUnregisteredService(ctx, p.ProjectName, p.LocalPath, p.ServiceName, p.Command, p.Port, p.Confirm)
}
