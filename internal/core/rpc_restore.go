package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"restore.run": (*Engine).rpcRestoreRun,
	})
}

func (e *Engine) rpcRestoreRun(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Execute bool                `json:"execute"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if p.Execute {
		return e.StartRestore(ctx, p.Confirm, "CLI")
	}
	return e.Sync.Restore(ctx, false, p.Confirm, e.CheckRestorePlacement)
}
