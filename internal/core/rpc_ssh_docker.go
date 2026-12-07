package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.docker.prune": (*Engine).rpcSshDockerPrune,
	})
}

func (e *Engine) rpcSshDockerPrune(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Mode    string              `json:"mode"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.PruneDockerResources(ctx, p.ID, p.Mode, p.Confirm)
}
