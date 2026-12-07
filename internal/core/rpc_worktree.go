package core

import (
	"context"
	"encoding/json"

	"berth/internal/projects"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"worktree.list":   (*Engine).rpcWorktreeList,
		"worktree.create": (*Engine).rpcWorktreeCreate,
		"worktree.remove": (*Engine).rpcWorktreeRemove,
		"worktree.detach": (*Engine).rpcWorktreeDetach,
		"worktree.prune":  (*Engine).rpcWorktreePrune,
	})
}

func (e *Engine) rpcWorktreeList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Target string `json:"target"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.ListProjectWorktrees(ctx, p.Target)
}

func (e *Engine) rpcWorktreeCreate(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Target       string              `json:"target"`
		Slug         string              `json:"slug"`
		Branch       string              `json:"branch"`
		BaseRef      string              `json:"base_ref"`
		CreateBranch bool                `json:"create_branch"`
		Confirm      safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.CreateProjectWorktree(ctx, p.Target, projects.CreateWorktreeOptions{
		Slug:         p.Slug,
		Branch:       p.Branch,
		BaseRef:      p.BaseRef,
		CreateBranch: p.CreateBranch,
	}, p.Confirm)
}

func (e *Engine) rpcWorktreeRemove(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Target       string              `json:"target"`
		Path         string              `json:"path"`
		DeleteBranch bool                `json:"delete_branch"`
		Force        bool                `json:"force"`
		Confirm      safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, e.RemoveProjectWorktree(ctx, p.Target, p.Path, p.DeleteBranch, p.Force, p.Confirm)
}

func (e *Engine) rpcWorktreeDetach(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Path    string              `json:"path"`
		Dir     string              `json:"dir"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, e.DetachProjectWorktreeSharedDir(ctx, p.Path, p.Dir, p.Confirm)
}

func (e *Engine) rpcWorktreePrune(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Target  string              `json:"target"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, e.PruneProjectWorktrees(ctx, p.Target, p.Confirm)
}
