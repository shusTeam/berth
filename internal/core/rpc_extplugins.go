package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"extplugins.overview": (*Engine).rpcExtpluginsOverview,
		"extplugins.market":   (*Engine).rpcExtpluginsMarket,
		"extplugins.set":      (*Engine).rpcExtpluginsSet,
		"extplugins.remove":   (*Engine).rpcExtpluginsRemove,
		"extplugins.invoke":   (*Engine).rpcExtpluginsInvoke,
	})
}

func (e *Engine) rpcExtpluginsOverview(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.ExtPlugins.Overview(), nil
}

func (e *Engine) rpcExtpluginsMarket(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		URL     string              `json:"url"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	_ = dec(raw, &p)
	return e.ExtPlugins.RefreshMarket(ctx, p.URL, p.Confirm)
}

func (e *Engine) rpcExtpluginsSet(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Source   string              `json:"source"`
		Enabled  *bool               `json:"enabled"`
		Bin      string              `json:"bin"`
		Download bool                `json:"download"`
		Confirm  safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.ExtPlugins.InstallOrToggle(ctx, p.Source, p.Enabled, p.Bin, p.Download, p.Confirm)
}

func (e *Engine) rpcExtpluginsRemove(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.ExtPlugins.Remove(ctx, p.ID, p.Confirm)
}

func (e *Engine) rpcExtpluginsInvoke(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		PluginID string            `json:"plugin_id"`
		ActionID string            `json:"action_id"`
		Params   map[string]string `json:"params"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.ExtPlugins.InvokeAction(ctx, p.PluginID, p.ActionID, p.Params); err != nil {
		return nil, err
	}
	return map[string]any{"invoked": p.PluginID + "." + p.ActionID}, nil
}
