package core

import (
	"context"
	"encoding/json"
	"strings"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"git.graph":  (*Engine).rpcGitGraph,
		"git.commit": (*Engine).rpcGitCommit,
	})
}

func (e *Engine) rpcGitGraph(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectDir string `json:"project_dir"`
		Dir        string `json:"dir"`
		Branch     string `json:"branch"`
		Limit      int    `json:"limit"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	dir := p.ProjectDir
	if strings.TrimSpace(dir) == "" {
		dir = p.Dir
	}
	return e.InspectProjectGitGraph(ctx, dir, p.Branch, p.Limit)
}

func (e *Engine) rpcGitCommit(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectDir string `json:"project_dir"`
		Dir        string `json:"dir"`
		Hash       string `json:"hash"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	dir := p.ProjectDir
	if strings.TrimSpace(dir) == "" {
		dir = p.Dir
	}
	return e.InspectProjectGitCommit(ctx, dir, p.Hash)
}
