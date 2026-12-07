package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.procs.list": (*Engine).rpcSshProcsList,
		"ssh.procs.kill": (*Engine).rpcSshProcsKill,
	})
}

func (e *Engine) rpcSshProcsList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID     string `json:"id"`
		SortBy string `json:"sort_by"`
		Limit  int    `json:"limit"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ListRemoteProcesses(ctx, p.ID, p.SortBy, p.Limit)
}

func (e *Engine) rpcSshProcsKill(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID              string              `json:"id"`
		PID             int                 `json:"pid"`
		Signal          string              `json:"signal"`
		ExpectedStartID string              `json:"expected_start_id"`
		ExpectedComm    string              `json:"expected_comm"`
		Confirm         safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.KillRemoteProcess(ctx, p.ID, p.PID, p.Signal, p.ExpectedStartID, p.ExpectedComm, p.Confirm)
}
