package core

import (
	"context"
	"encoding/json"

	"berth/internal/projects"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"worktree.reap.inspect":      (*Engine).rpcWorktreeReapInspect,
		"worktree.reap.plan":         (*Engine).rpcWorktreeReapPlan,
		"worktree.reap.execute":      (*Engine).rpcWorktreeReapExecute,
		"worktree.leases":            (*Engine).rpcWorktreeLeases,
		"worktree.lease.cleanup":     (*Engine).rpcWorktreeLeaseCleanup,
		"worktree.spotlight.status":  (*Engine).rpcWorktreeSpotlightStatus,
		"worktree.spotlight.start":   (*Engine).rpcWorktreeSpotlightStart,
		"worktree.spotlight.switch":  (*Engine).rpcWorktreeSpotlightSwitch,
		"worktree.spotlight.stop":    (*Engine).rpcWorktreeSpotlightStop,
		"worktree.statefork.apply":   (*Engine).rpcWorktreeStateForkApply,
		"worktree.statefork.destroy": (*Engine).rpcWorktreeStateForkDestroy,
	})
}

type rpcReapRequest struct {
	Target  string               `json:"target"`
	Request projects.ReapRequest `json:"request"`
}

func (e *Engine) rpcWorktreeReapInspect(ctx context.Context, _ string, raw json.RawMessage) (any, error) {
	var p rpcReapRequest
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.InspectWorktreeReap(ctx, p.Target, p.Request)
}

func (e *Engine) rpcWorktreeReapPlan(ctx context.Context, _ string, raw json.RawMessage) (any, error) {
	var p rpcReapRequest
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.PlanWorktreeReap(ctx, p.Target, p.Request)
}

func (e *Engine) rpcWorktreeReapExecute(ctx context.Context, _ string, raw json.RawMessage) (any, error) {
	var p struct {
		Target     string              `json:"target"`
		PlanDigest string              `json:"plan_digest"`
		Confirm    safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.ExecuteWorktreeReap(ctx, p.Target, p.PlanDigest, p.Confirm)
}

func (e *Engine) rpcWorktreeLeases(ctx context.Context, _ string, raw json.RawMessage) (any, error) {
	var p struct {
		Target string `json:"target"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.GetWorktreeLeases(ctx, p.Target)
}

func (e *Engine) rpcWorktreeLeaseCleanup(ctx context.Context, _ string, raw json.RawMessage) (any, error) {
	var p struct {
		Target  string                 `json:"target"`
		Path    string                 `json:"path"`
		Process safety.ProcessIdentity `json:"process"`
		Confirm safety.ConfirmToken    `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.CleanupOrphanWorktreeLease(ctx, p.Target, p.Path, p.Process, p.Confirm)
}

func (e *Engine) rpcWorktreeSpotlightStatus(_ context.Context, _ string, raw json.RawMessage) (any, error) {
	var p struct {
		Target string `json:"target"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.GetWorktreeSpotlight(p.Target)
}

func (e *Engine) rpcWorktreeSpotlightStart(ctx context.Context, _ string, raw json.RawMessage) (any, error) {
	var p struct {
		Target          string                   `json:"target"`
		ListenAddr      string                   `json:"listen_addr"`
		SpotlightTarget projects.SpotlightTarget `json:"spotlight_target"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartWorktreeSpotlight(ctx, p.Target, p.ListenAddr, p.SpotlightTarget)
}

func (e *Engine) rpcWorktreeSpotlightSwitch(ctx context.Context, _ string, raw json.RawMessage) (any, error) {
	var p struct {
		Target          string                   `json:"target"`
		SpotlightTarget projects.SpotlightTarget `json:"spotlight_target"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SwitchWorktreeSpotlight(ctx, p.Target, p.SpotlightTarget)
}

func (e *Engine) rpcWorktreeSpotlightStop(_ context.Context, _ string, raw json.RawMessage) (any, error) {
	var p struct {
		Target string `json:"target"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, e.StopWorktreeSpotlight(p.Target)
}

func (e *Engine) rpcWorktreeStateForkApply(ctx context.Context, _ string, raw json.RawMessage) (any, error) {
	var p struct {
		Request projects.StateForkRequest `json:"request"`
		Confirm safety.ConfirmToken       `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.ApplyWorktreeStateForks(ctx, p.Request, p.Confirm)
}

func (e *Engine) rpcWorktreeStateForkDestroy(ctx context.Context, _ string, raw json.RawMessage) (any, error) {
	var p struct {
		OperationID string              `json:"operation_id"`
		PostgresURL string              `json:"postgres_url,omitempty"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.DestroyWorktreeStateForks(ctx, p.OperationID, p.PostgresURL, p.Confirm)
}
