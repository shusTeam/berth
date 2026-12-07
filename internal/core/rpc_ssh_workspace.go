package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.workspace.get":  (*Engine).rpcSshWorkspaceGet,
		"ssh.workspace.save": (*Engine).rpcSshWorkspaceSave,
	})
}

func (e *Engine) rpcSshWorkspaceGet(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.GetWorkspaceState()
}

func (e *Engine) rpcSshWorkspaceSave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		State   sshbroker.SSHWorkspaceState `json:"state"`
		Confirm safety.ConfirmToken         `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.SaveWorkspaceState(ctx, p.State, p.Confirm)
}
