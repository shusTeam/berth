package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.system.tune": (*Engine).rpcSshSystemTune,
	})
}

func (e *Engine) rpcSshSystemTune(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Action  string              `json:"action"`
		Value   string              `json:"value"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ApplySystemTuning(ctx, p.ID, p.Action, p.Value, p.Confirm)
}
