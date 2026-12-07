package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.group.rename": (*Engine).rpcSshGroupRename,
	})
}

func (e *Engine) rpcSshGroupRename(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		OldGroup string              `json:"old_group"`
		NewGroup string              `json:"new_group"`
		Confirm  safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	n, err := e.SSH.RenameGroup(ctx, p.OldGroup, p.NewGroup, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return map[string]any{"updated": n}, err
}
