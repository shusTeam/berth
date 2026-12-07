package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"docker.inspect": (*Engine).rpcDockerInspect,
		"docker.plan":    (*Engine).rpcDockerPlan,
		"docker.apply":   (*Engine).rpcDockerApply,
		"docker.control": (*Engine).rpcDockerControl,
		"docker.logs":    (*Engine).rpcDockerLogs,
	})
}

func (e *Engine) rpcDockerInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Context      string `json:"context"`
		CacheBuilder string `json:"cache_builder"`
	}
	_ = dec(raw, &p)
	return e.Docker.Inspect(ctx, p.Context, p.CacheBuilder)
}

func (e *Engine) rpcDockerPlan(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Context    string   `json:"context"`
		Kind       string   `json:"kind"`
		IDs        []string `json:"ids"`
		KeepHours  int      `json:"keep_hours"`
		Disposable bool     `json:"disposable_confirmed"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Docker.PlanCleanup(ctx, p.Context, p.Kind, p.IDs, p.KeepHours, p.Disposable)
}

func (e *Engine) rpcDockerApply(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Context string              `json:"context"`
		Plan    *safety.StoredPlan  `json:"plan"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	res, err := e.Docker.ApplyCleanup(ctx, p.Context, p.Plan, p.Confirm)
	if err == nil {
		e.Supervisor.InvalidateContainersCache()
		if e.Sampler != nil {
			e.Sampler.Invalidate("runtime", "storage")
		}
	}
	return res, err
}

func (e *Engine) rpcDockerControl(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Context string              `json:"context"`
		Ref     string              `json:"ref"`
		Action  string              `json:"action"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	res, err := e.Docker.ControlContainer(ctx, p.Context, p.Ref, p.Action, p.Confirm)
	if err == nil {
		e.Supervisor.InvalidateContainersCache()
		if e.Sampler != nil {
			e.Sampler.Invalidate("runtime", "storage", "fleet")
		}
	}
	return res, err
}

func (e *Engine) rpcDockerLogs(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Context    string `json:"context"`
		Ref        string `json:"ref"`
		Tail       int    `json:"tail"`
		SinceStart bool   `json:"since_start"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Docker.ContainerLogs(ctx, p.Context, p.Ref, p.Tail, p.SinceStart)
}
