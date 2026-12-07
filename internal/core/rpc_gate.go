package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
	"berth/internal/supervisor"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"gate.check":        (*Engine).rpcGateCheck,
		"gate.adopt":        (*Engine).rpcGateAdopt,
		"gate.replace_file": (*Engine).rpcGateReplaceFile,
	})
}

func (e *Engine) rpcGateCheck(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Target string `json:"target"`
		Strict bool   `json:"strict"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Supervisor.GateCheck(ctx, p.Target, p.Strict)
}

func (e *Engine) rpcGateAdopt(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Input   supervisor.AdoptGateInput `json:"input"`
		Confirm safety.ConfirmToken       `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	saved, err := e.Supervisor.AdoptGateContract(ctx, p.Input, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("runtime", "fleet", "sync")
	}
	return saved, err
}

func (e *Engine) rpcGateReplaceFile(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Dir     string              `json:"dir"`
		Src     string              `json:"src"`
		Dst     string              `json:"dst"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	res, err := e.Projects.ReplaceBuildFile(ctx, p.Dir, p.Src, p.Dst, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("runtime", "fleet")
	}
	return res, err
}
