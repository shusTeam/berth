package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
	bsync "berth/internal/sync"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"github.repos":         (*Engine).rpcGithubRepos,
		"github.starred":       (*Engine).rpcGithubStarred,
		"github.readme":        (*Engine).rpcGithubReadme,
		"github.repo.mutate":   (*Engine).rpcGithubRepoMutate,
		"github.scope.refresh": (*Engine).rpcGithubScopeRefresh,
	})
}

func (e *Engine) rpcGithubRepos(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Owner string `json:"owner"`
		Limit int    `json:"limit"`
	}
	_ = json.Unmarshal(raw, &p)
	return e.Sync.ListManagedRepos(ctx, p.Owner, p.Limit)
}

func (e *Engine) rpcGithubStarred(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Limit int `json:"limit"`
	}
	_ = json.Unmarshal(raw, &p)
	return e.Sync.ListStarredRepos(ctx, p.Limit)
}

func (e *Engine) rpcGithubReadme(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Repo string `json:"repo"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Sync.GetRepoReadme(ctx, p.Repo)
}

func (e *Engine) rpcGithubRepoMutate(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Repo    string              `json:"repo"`
		Op      string              `json:"op"`
		Value   string              `json:"value"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, e.Sync.MutateRemoteRepo(ctx, p.Repo, p.Op, p.Value, p.Confirm)
}

func (e *Engine) rpcGithubScopeRefresh(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Revoke  bool                `json:"revoke"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if p.Revoke {
		return bsync.DeviceFlowSession{Status: "authorized"}, e.Sync.RevokeDeleteScope(ctx, p.Confirm)
	}
	return e.Sync.StartGitHubDeviceFlow(ctx, bsync.DeviceFlowDeleteScope, p.Confirm)
}
