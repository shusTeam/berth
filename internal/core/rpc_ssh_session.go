package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.session.grant":  (*Engine).rpcSshSessionGrant,
		"ssh.session.revoke": (*Engine).rpcSshSessionRevoke,
	})
}

func (e *Engine) rpcSshSessionGrant(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Minutes int                 `json:"minutes"`
		Scope   string              `json:"scope"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.GrantSessionApproval(p.Minutes, p.Scope, p.Confirm)
}

func (e *Engine) rpcSshSessionRevoke(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Scope string `json:"scope"`
	}
	_ = json.Unmarshal(raw, &p)
	return e.SSH.RevokeSessionApproval(p.Scope), nil
}
