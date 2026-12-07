package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"skills.status": (*Engine).rpcSkillsStatus,
		"skills.inject": (*Engine).rpcSkillsInject,
		"skills.eject":  (*Engine).rpcSkillsEject,
	})
}

func (e *Engine) rpcSkillsStatus(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Skills.Status()
}

func (e *Engine) rpcSkillsInject(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Targets     []string            `json:"targets"`
		IncludePath bool                `json:"include_path"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Skills.Inject(ctx, p.Targets, p.IncludePath, p.Confirm)
}

func (e *Engine) rpcSkillsEject(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Targets []string            `json:"targets"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Skills.Eject(ctx, p.Targets, p.Confirm)
}
