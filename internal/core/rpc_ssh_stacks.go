package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.stacks.list":    (*Engine).rpcSshStacksList,
		"ssh.stacks.files":   (*Engine).rpcSshStacksFiles,
		"ssh.stacks.save":    (*Engine).rpcSshStacksSave,
		"ssh.stacks.control": (*Engine).rpcSshStacksControl,
		"ssh.stacks.create":  (*Engine).rpcSshStacksCreate,
	})
}

func (e *Engine) rpcSshStacksList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ListComposeStacks(ctx, p.ID)
}

func (e *Engine) rpcSshStacksFiles(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID       string `json:"id"`
		StackDir string `json:"stack_dir"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ReadComposeStackFiles(ctx, p.ID, p.StackDir)
}

func (e *Engine) rpcSshStacksSave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID          string              `json:"id"`
		StackDir    string              `json:"stack_dir"`
		ComposePath string              `json:"compose_path"`
		ComposeYAML string              `json:"compose_yaml"`
		EnvContent  string              `json:"env_content"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.SaveComposeStackFiles(ctx, p.ID, p.StackDir, p.ComposePath, p.ComposeYAML, p.EnvContent, p.Confirm)
}

func (e *Engine) rpcSshStacksControl(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID       string              `json:"id"`
		StackDir string              `json:"stack_dir"`
		Action   string              `json:"action"`
		Confirm  safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ControlComposeStack(ctx, p.ID, p.StackDir, p.Action, p.Confirm)
}

func (e *Engine) rpcSshStacksCreate(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID          string              `json:"id"`
		Name        string              `json:"name"`
		Dir         string              `json:"dir"`
		ComposeYAML string              `json:"compose_yaml"`
		EnvContent  string              `json:"env_content"`
		StartNow    bool                `json:"start_now"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.CreateComposeStack(ctx, p.ID, p.Name, p.Dir, p.ComposeYAML, p.EnvContent, p.StartNow, p.Confirm)
}
