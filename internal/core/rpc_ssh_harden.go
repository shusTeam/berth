package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.harden.suggest_port": (*Engine).rpcSshHardenSuggestPort,
		"ssh.harden.apply":        (*Engine).rpcSshHardenApply,
		"ssh.harden.finalize":     (*Engine).rpcSshHardenFinalize,
		"ssh.harden.revert":       (*Engine).rpcSshHardenRevert,
	})
}

func (e *Engine) rpcSshHardenSuggestPort(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	port, err := e.SSH.SuggestUnusedHighPort(ctx, p.ID)
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": p.ID, "suggested_port": port}, nil
}

func (e *Engine) rpcSshHardenApply(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		HostID          string              `json:"host_id"`
		DisablePassword bool                `json:"disable_password"`
		NewPort         int                 `json:"new_port"`
		Confirm         safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	res, err := e.SSH.ApplySSHHardening(ctx, sshbroker.SSHHardeningOptions{
		HostID:          p.HostID,
		DisablePassword: p.DisablePassword,
		NewPort:         p.NewPort,
	}, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return res, err
}

func (e *Engine) rpcSshHardenFinalize(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		HostID          string              `json:"host_id"`
		NewPort         int                 `json:"new_port"`
		DisablePassword bool                `json:"disable_password"`
		Confirm         safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	res, err := e.SSH.FinalizeSSHHardening(ctx, p.HostID, p.NewPort, p.DisablePassword, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return res, err
}

func (e *Engine) rpcSshHardenRevert(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		HostID  string              `json:"host_id"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	res, err := e.SSH.RevertSSHHardening(ctx, p.HostID, p.Confirm)
	if err == nil && e.Sampler != nil {
		e.Sampler.Invalidate("ssh")
	}
	return res, err
}
