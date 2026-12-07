package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.backup.list":      (*Engine).rpcSshBackupList,
		"ssh.backup.save":      (*Engine).rpcSshBackupSave,
		"ssh.backup.delete":    (*Engine).rpcSshBackupDelete,
		"ssh.backup.snapshots": (*Engine).rpcSshBackupSnapshots,
		"ssh.backup.run":       (*Engine).rpcSshBackupRun,
		"ssh.backup.restore":   (*Engine).rpcSshBackupRestore,
	})
}

func (e *Engine) rpcSshBackupList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.SSH.ListBackupPolicies()
}

func (e *Engine) rpcSshBackupSave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Policy  sshbroker.BackupPolicy `json:"policy"`
		Confirm safety.ConfirmToken    `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	saved, err := e.SSH.SaveBackupPolicy(ctx, p.Policy, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return saved, err
}

func (e *Engine) rpcSshBackupDelete(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string              `json:"id"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	err := e.SSH.DeleteBackupPolicy(ctx, p.ID, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return map[string]any{"deleted": p.ID}, err
}

func (e *Engine) rpcSshBackupSnapshots(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		PolicyID string `json:"policy_id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ListBackupSnapshots(ctx, p.PolicyID)
}

func (e *Engine) rpcSshBackupRun(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		PolicyID string              `json:"policy_id"`
		Confirm  safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartSSHBackupRun(ctx, p.PolicyID, p.Confirm)
}

func (e *Engine) rpcSshBackupRestore(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		PolicyID     string              `json:"policy_id"`
		SnapshotID   string              `json:"snapshot_id"`
		TargetHostID string              `json:"target_host_id"`
		Confirm      safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartSSHBackupRestore(ctx, p.PolicyID, p.SnapshotID, p.TargetHostID, p.Confirm)
}
