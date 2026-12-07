package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.ops.inspect": (*Engine).rpcSshOpsInspect,
		"ssh.ops.control": (*Engine).rpcSshOpsControl,
	})
}

func (e *Engine) rpcSshOpsInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.InspectHostOps(ctx, p.ID)
}

func (e *Engine) rpcSshOpsControl(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Kind    string              `json:"kind"`
		Action  string              `json:"action"`
		Target  string              `json:"target"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ControlHostUnit(ctx, p.ID, p.Kind, p.Action, p.Target, p.Confirm)
}
