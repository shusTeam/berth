package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.migrate.inspect": (*Engine).rpcSshMigrateInspect,
		"ssh.migrate.run":     (*Engine).rpcSshMigrateRun,
	})
}

func (e *Engine) rpcSshMigrateInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		SourceHostID string `json:"source_host_id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.InspectMigrationCandidate(ctx, p.SourceHostID)
}

func (e *Engine) rpcSshMigrateRun(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Spec    sshbroker.MigrationSpec `json:"spec"`
		Confirm safety.ConfirmToken     `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartSSHMigration(ctx, p.Spec, p.Confirm)
}
