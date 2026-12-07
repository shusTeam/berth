package core

import (
	"context"
	"encoding/json"
	"os"
	"time"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"daemon.show_window": (*Engine).rpcDaemonShowWindow,
		"daemon.handover":    (*Engine).rpcDaemonHandover,
	})
}

func (e *Engine) rpcDaemonShowWindow(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Target string `json:"target"`
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &p)
	}
	e.hookMu.RLock()
	fn := e.onShowWindow
	e.hookMu.RUnlock()
	if fn != nil {
		go fn(p.Target)
	}
	return map[string]any{"ok": true}, nil
}

func (e *Engine) rpcDaemonHandover(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	e.hookMu.RLock()
	fn := e.onHandover
	e.hookMu.RUnlock()
	if fn == nil {
		return nil, safety.NewBlockedError("handover_unsupported", "当前守护实例未挂载界面退位处理器")
	}
	time.AfterFunc(40*time.Millisecond, fn)
	return map[string]any{"ok": true, "pid": os.Getpid()}, nil
}
