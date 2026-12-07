package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"cache.inspect": (*Engine).rpcCacheInspect,
		"cache.plan":    (*Engine).rpcCachePlan,
		"cache.apply":   (*Engine).rpcCacheApply,
	})
}

func (e *Engine) rpcCacheInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Measure bool `json:"measure"`
	}
	_ = dec(raw, &p)
	return e.Placement.InspectToolCaches(ctx, p.Measure)
}

func (e *Engine) rpcCachePlan(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Tool string `json:"tool"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.PlanToolCacheCleanup(ctx, p.Tool)
}

func (e *Engine) rpcCacheApply(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Plan    *safety.StoredPlan  `json:"plan"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.ApplyToolCacheCleanup(ctx, p.Plan, p.Confirm)
}
