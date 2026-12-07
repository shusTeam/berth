package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.recipe.run":      (*Engine).rpcSshRecipeRun,
		"ssh.recipe.rollback": (*Engine).rpcSshRecipeRollback,
	})
}

func (e *Engine) rpcSshRecipeRun(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		HostID  string              `json:"host_id"`
		Recipe  string              `json:"recipe_id"`
		Command string              `json:"command"`
		Params  map[string]string   `json:"params"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.RunRemoteRecipe(ctx, p.HostID, p.Recipe, p.Command, p.Params, p.Confirm)
}

func (e *Engine) rpcSshRecipeRollback(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		HostID  string              `json:"host_id"`
		Recipe  string              `json:"recipe_id"`
		Params  map[string]string   `json:"params"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.RollbackRemoteRecipe(ctx, p.HostID, p.Recipe, p.Params, p.Confirm)
}
