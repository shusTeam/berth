package core

import (
	"context"
	"encoding/json"

	"berth/internal/placement"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"task.layout":   (*Engine).rpcTaskLayout,
		"task.register": (*Engine).rpcTaskRegister,
		"task.release":  (*Engine).rpcTaskRelease,
		"task.list":     (*Engine).rpcTaskList,
	})
}

func (e *Engine) rpcTaskLayout(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		TaskID string `json:"task_id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.TaskLayout(p.TaskID)
}

func (e *Engine) rpcTaskRegister(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p placement.TaskRegistration
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.RegisterTask(ctx, p)
}

func (e *Engine) rpcTaskRelease(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		TaskID string `json:"task_id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.ReleaseTask(ctx, p.TaskID)
}

func (e *Engine) rpcTaskList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Placement.ListTasks()
}
