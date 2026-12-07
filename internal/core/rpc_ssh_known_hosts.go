package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.known_hosts.list":   (*Engine).rpcSshKnownHostsList,
		"ssh.known_hosts.remove": (*Engine).rpcSshKnownHostsRemove,
	})
}

func (e *Engine) rpcSshKnownHostsList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.ListKnownHostsEntries()
}

func (e *Engine) rpcSshKnownHostsRemove(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		LineNumber  int                 `json:"line_number"`
		Fingerprint string              `json:"fingerprint"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.SSH.RemoveKnownHostEntry(ctx, p.LineNumber, p.Fingerprint, p.Confirm); err != nil {
		return nil, err
	}
	return map[string]any{"removed_line": p.LineNumber}, nil
}
