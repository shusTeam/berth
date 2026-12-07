package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.sudo.save": (*Engine).rpcSshSudoSave,
	})
}

func (e *Engine) rpcSshSudoSave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID       string              `json:"id"`
		Password string              `json:"password"`
		Confirm  safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.SSH.SaveSudoPassword(ctx, p.ID, p.Password, p.Confirm); err != nil {
		return nil, err
	}
	return map[string]any{"id": p.ID, "saved": p.Password != ""}, nil
}
