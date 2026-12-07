package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.cron.list":   (*Engine).rpcSshCronList,
		"ssh.cron.mutate": (*Engine).rpcSshCronMutate,
	})
}

func (e *Engine) rpcSshCronList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ListRemoteCronJobs(ctx, p.ID)
}

func (e *Engine) rpcSshCronMutate(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID       string              `json:"id"`
		Op       string              `json:"op"`
		Index    int                 `json:"index"`
		Schedule string              `json:"schedule"`
		Command  string              `json:"command"`
		Confirm  safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.MutateRemoteCronJob(ctx, p.ID, p.Op, p.Index, p.Schedule, p.Command, p.Confirm)
}
