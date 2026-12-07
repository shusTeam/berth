package core

import (
	"context"
	"encoding/json"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"monitor.snapshot": (*Engine).rpcMonitorSnapshot,
		"monitor.history":  (*Engine).rpcMonitorHistory,
	})
}

func (e *Engine) rpcMonitorSnapshot(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Top int `json:"top"`
	}
	if len(raw) > 0 {
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
	}
	return e.MonitorView(ctx, p.Top), nil
}

func (e *Engine) rpcMonitorHistory(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Window string   `json:"window"`
		Keys   []string `json:"keys"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.MonitorHistory(p.Window, p.Keys)
}
