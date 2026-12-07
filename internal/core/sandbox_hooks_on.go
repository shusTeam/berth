//go:build berth_sandbox

package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

const sandboxBuild = true

var (
	sandboxWindowHooks = map[*Engine]func(target string) error{}
	sandboxResizeHooks = map[*Engine]func(width, height int, pos *[2]int) error{}
)

func (e *Engine) SetSandboxWindowHook(fn func(target string) error) {
	e.hookMu.Lock()
	if fn == nil {
		e.onShowNoFocus = nil
		delete(sandboxWindowHooks, e)
	} else {
		e.onShowNoFocus = func(target string) {
			_ = fn(target)
		}
		sandboxWindowHooks[e] = fn
	}
	e.hookMu.Unlock()
}

// SetSandboxResizeHook 注册沙箱改窗钩子；pos 非空时同时把窗口左上角移到 (x, y)（DIP）。
func (e *Engine) SetSandboxResizeHook(fn func(width, height int, pos *[2]int) error) {
	e.hookMu.Lock()
	if fn == nil {
		delete(sandboxResizeHooks, e)
	} else {
		sandboxResizeHooks[e] = fn
	}
	e.hookMu.Unlock()
}

func (e *Engine) dispatchSandboxRPC(ctx context.Context, method string, raw json.RawMessage) (any, bool, error) {
	switch method {
	case "sandbox.ping":
		return map[string]any{"sandbox": true, "data_dir": e.DataDir}, true, nil

	case "sandbox.show_window":
		var p struct {
			Target string `json:"target"`
		}
		if len(raw) > 0 {
			_ = json.Unmarshal(raw, &p)
		}
		e.hookMu.RLock()
		fn := sandboxWindowHooks[e]
		e.hookMu.RUnlock()
		if fn == nil {
			return nil, true, safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
		}
		if err := fn(p.Target); err != nil {
			return nil, true, err
		}
		return map[string]any{"ok": true, "target": p.Target}, true, nil

	case "sandbox.resize_window":
		var p struct {
			Width  int  `json:"width"`
			Height int  `json:"height"`
			X      *int `json:"x"`
			Y      *int `json:"y"`
		}
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &p); err != nil {
				return nil, true, safety.NewInvalidError("窗口尺寸参数无效")
			}
		}
		if p.Width <= 0 || p.Height <= 0 {
			return nil, true, safety.NewInvalidError("窗口尺寸必须大于 0")
		}
		e.hookMu.RLock()
		fn := sandboxResizeHooks[e]
		e.hookMu.RUnlock()
		if fn == nil {
			return nil, true, safety.NewBlockedError("window_not_ready", "沙箱主窗口尚未就绪")
		}
		if (p.X == nil) != (p.Y == nil) {
			return nil, true, safety.NewInvalidError("窗口坐标 x 与 y 需同时提供")
		}
		var pos *[2]int
		if p.X != nil {
			pos = &[2]int{*p.X, *p.Y}
		}
		if err := fn(p.Width, p.Height, pos); err != nil {
			return nil, true, err
		}
		return map[string]any{"ok": true, "width": p.Width, "height": p.Height}, true, nil

	case "sandbox.flush_telemetry":
		if e.Telemetry != nil {
			if err := e.Telemetry.ForceFlush(ctx); err != nil {
				return nil, true, err
			}
		}
		return map[string]any{"ok": true}, true, nil

	default:
		return nil, false, nil
	}
}
