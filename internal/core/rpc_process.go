package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"process.ignore.set": (*Engine).rpcProcessIgnoreSet,
	})
}

func (e *Engine) rpcProcessIgnoreSet(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Patterns []string            `json:"patterns"`
		Confirm  safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.Config.SetIgnoredPatterns(ctx, p.Patterns, p.Confirm); err != nil {
		return nil, err
	}
	e.Sampler.Invalidate("runtime")
	snap, _ := e.Config.Snapshot()
	return snap.Processes.IgnoredPatterns, nil
}
