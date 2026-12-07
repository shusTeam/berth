package core

import (
	"context"
	"encoding/json"

	"berth/internal/config"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.recipes.list": (*Engine).rpcSshRecipesList,
	})
}

func (e *Engine) rpcSshRecipesList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	snap, _ := e.Config.Snapshot()
	if snap == nil || snap.RemoteRecipes == nil {
		return []config.RemoteRecipeSpec{}, nil
	}
	return snap.RemoteRecipes, nil
}
