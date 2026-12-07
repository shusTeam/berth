package core

import (
	"context"
	"encoding/json"
	"fmt"

	"berth/internal/safety"
)

type rpcHandler func(*Engine, context.Context, string, json.RawMessage) (any, error)

var rpcMethods = make(map[string]rpcHandler)

// registerRPC is called by each domain at package initialization.
func registerRPC(methods map[string]rpcHandler) {
	for name, handler := range methods {
		if _, exists := rpcMethods[name]; exists || name == "" || handler == nil {
			panic(fmt.Sprintf("无效或重复的 IPC 方法注册: %s", name))
		}
		rpcMethods[name] = handler
	}
}

func (e *Engine) dispatchRPC(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	if handler, ok := rpcMethods[method]; ok {
		return handler(e, ctx, method, raw)
	}
	if result, handled, err := e.dispatchSandboxRPC(ctx, method, raw); handled {
		return result, err
	}
	return nil, safety.NewInvalidError(fmt.Sprintf("未知 IPC 方法: %s", method))
}
