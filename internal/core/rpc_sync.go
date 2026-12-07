package core

import (
	"context"
	"encoding/json"
	"strings"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"sync.status":     (*Engine).rpcSyncStatus,
		"sync.init":       (*Engine).rpcSyncInit,
		"sync.auth":       (*Engine).rpcSyncAuth,
		"sync.preview":    (*Engine).rpcSyncPreview,
		"sync.push":       (*Engine).rpcSyncPush,
		"sync.pull":       (*Engine).rpcSyncPush,
		"sync.undo":       (*Engine).rpcSyncUndo,
		"sync.set_secret": (*Engine).rpcSyncSetSecret,
	})
}

func (e *Engine) rpcSyncStatus(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Sync.Status(ctx)
}

func (e *Engine) rpcSyncInit(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Remote  string              `json:"remote"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Sync.Init(ctx, p.Remote, p.Confirm)
}

func (e *Engine) rpcSyncAuth(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Sync.InspectGitHubAuth(ctx), nil
}

func (e *Engine) rpcSyncPreview(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct{ Direction string }
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Sync.PreviewSync(ctx, p.Direction)
}

func (e *Engine) rpcSyncPush(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Digest  string
		Confirm safety.ConfirmToken
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartSync(ctx, strings.TrimPrefix(method, "sync."), p.Digest, p.Confirm, "CLI")
}

func (e *Engine) rpcSyncUndo(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct{ Confirm safety.ConfirmToken }
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Sync.UndoLastPull(ctx, p.Confirm)
}

func (e *Engine) rpcSyncSetSecret(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Name    string              `json:"name"`
		Value   string              `json:"value"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.Sync.SetSecret(ctx, p.Name, p.Value, p.Confirm); err != nil {
		return nil, err
	}
	return map[string]any{"secret": p.Name, "saved": true}, nil
}
