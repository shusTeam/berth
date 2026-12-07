package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"plugins.list": (*Engine).rpcPluginsList,
		"plugins.set":  (*Engine).rpcPluginsSet,
	})
}

func (e *Engine) rpcPluginsList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.PluginStates(), nil
}

func (e *Engine) rpcPluginsSet(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Enabled *bool               `json:"enabled"`
		Config  map[string]any      `json:"config"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SetPlugin(ctx, p.ID, p.Enabled, p.Config, p.Confirm)
}
