package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.panel.inspect": (*Engine).rpcSshPanelInspect,
		"ssh.panel.control": (*Engine).rpcSshPanelControl,
	})
}

func (e *Engine) rpcSshPanelInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.InspectRemotePanel(ctx, p.ID)
}

func (e *Engine) rpcSshPanelControl(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Action  string              `json:"action"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ControlRemotePanel(ctx, p.ID, p.Action, p.Confirm)
}
