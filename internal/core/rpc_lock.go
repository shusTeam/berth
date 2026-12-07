package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"lock.inspect": (*Engine).rpcLockInspect,
		"lock.unlock":  (*Engine).rpcLockUnlock,
	})
}

func (e *Engine) rpcLockInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		TargetPath     string `json:"target_path"`
		IncludeOSProbe bool   `json:"include_os_probe"`
		TimeoutMs      int    `json:"timeout_ms"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.InspectFileLocks(ctx, p.TargetPath, p.IncludeOSProbe, p.TimeoutMs)
}

func (e *Engine) rpcLockUnlock(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		TargetPath string                   `json:"target_path"`
		Holders    []safety.ProcessIdentity `json:"holders"`
		Confirm    safety.ConfirmToken      `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.UnlockFileHolders(ctx, p.TargetPath, p.Holders, p.Confirm)
}
