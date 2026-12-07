package core

import (
	"context"
	"encoding/json"

	"berth/internal/config"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"activity.policy.get":  (*Engine).rpcActivityPolicyGet,
		"activity.policy.save": (*Engine).rpcActivityPolicySave,
	})
}

func (e *Engine) rpcActivityPolicyGet(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	snap, _ := e.Config.Snapshot()
	if snap == nil {
		return config.EffectiveActivityPolicy{}, nil
	}
	return snap.Activity, nil
}

func (e *Engine) rpcActivityPolicySave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Policy  config.ActivityPolicySpec `json:"policy"`
		Confirm safety.ConfirmToken       `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.Config.SaveActivityPolicy(ctx, p.Policy, p.Confirm); err != nil {
		return nil, err
	}
	snap, _ := e.Config.Snapshot()
	return snap.Activity, nil
}
