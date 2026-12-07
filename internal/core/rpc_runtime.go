package core

import (
	"context"
	"encoding/json"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"runtime.tasks":    (*Engine).rpcRuntimeTasks,
		"runtime.overview": (*Engine).rpcRuntimeOverview,
	})
}

func (e *Engine) rpcRuntimeTasks(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.TaskManager(ctx)
}

func (e *Engine) rpcRuntimeOverview(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Supervisor.RuntimeOverview(ctx)
}
