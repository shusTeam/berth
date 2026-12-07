package core

import (
	"context"
	"encoding/json"

	"berth/internal/actionrun"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"project.release.template":    (*Engine).rpcProjectReleaseTemplate,
		"project.release.rollback":    (*Engine).rpcProjectReleaseRollback,
		"project.extension.read":      (*Engine).rpcProjectExtensionRead,
		"project.attribution.preview": (*Engine).rpcProjectExtensionRead,
		"project.action.preview":      (*Engine).rpcProjectActionPreview,
		"project.action.start":        (*Engine).rpcProjectActionPreview,
		"project.extension.import":    (*Engine).rpcProjectExtensionImport,
		"project.extension.check":     (*Engine).rpcProjectExtensionImport,
		"project.extension.list":      (*Engine).rpcProjectExtensionList,
		"project.action.runs":         (*Engine).rpcProjectExtensionList,
		"project.action.get":          (*Engine).rpcProjectExtensionList,
		"project.action.logs":         (*Engine).rpcProjectExtensionList,
		"project.backups":             (*Engine).rpcProjectExtensionList,
	})
}

func (e *Engine) rpcProjectReleaseTemplate(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID    string   `json:"project_id"`
		TemplateKind string   `json:"template_kind"`
		HostIDs      []string `json:"host_ids"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return map[string]string{"toml": actionrun.GenerateReleaseTemplate(p.TemplateKind, p.HostIDs, p.ProjectID)}, nil
}

func (e *Engine) rpcProjectReleaseRollback(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID   string              `json:"project_id"`
		HostID      string              `json:"host_id"`
		PrevPath    string              `json:"prev_path"`
		RollbackCmd string              `json:"rollback_cmd"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.RollbackProjectRemoteRelease(ctx, p.ProjectID, p.HostID, p.PrevPath, p.RollbackCmd, p.Confirm)
}

func (e *Engine) rpcProjectExtensionRead(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var request ProjectExtensionRequest
	if err := dec(raw, &request); err != nil {
		return nil, err
	}
	if method == "project.attribution.preview" {
		return e.PreviewProjectAttribution(ctx, request.ProjectID, request.TOML)
	}
	return e.Config.ReadProjectExtension(request.ProjectID, request.Kind, request.ID)
}

func (e *Engine) rpcProjectActionPreview(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var request actionrun.Request
	if err := dec(raw, &request); err != nil {
		return nil, err
	}
	if method == "project.action.preview" {
		return e.Actions.Preview(ctx, request)
	}
	if request.Source == "桌面" {
		request.Source = "IPC 调用"
	}
	return e.Actions.Start(ctx, request)
}

func (e *Engine) rpcProjectExtensionImport(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var request ProjectExtensionRequest
	if err := dec(raw, &request); err != nil {
		return nil, err
	}
	path, err := e.ImportProjectExtension(ctx, request.ProjectID, request.Kind, request.ID, []byte(request.TOML), method == "project.extension.check", request.Confirm)
	return map[string]string{"file": path}, err
}

func (e *Engine) rpcProjectExtensionList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var req struct {
		ProjectID  string `json:"project_id"`
		RunID      string `json:"run_id"`
		WorktreeID string `json:"worktree_id"`
		Cursor     int64  `json:"cursor"`
		Limit      int    `json:"limit"`
	}
	if err := dec(raw, &req); err != nil {
		return nil, err
	}
	switch method {
	case "project.extension.list":
		return e.ProjectExtensions(ctx, req.ProjectID)
	case "project.action.runs":
		return e.Actions.List(req.ProjectID), nil
	case "project.action.get":
		return e.Actions.Get(req.RunID)
	case "project.action.logs":
		return e.Actions.Logs(req.RunID, req.Cursor, req.Limit)
	case "project.backups":
		return e.ProjectBackups(ctx, req.ProjectID, req.WorktreeID, req.RunID)
	}
	return nil, safety.NewInvalidError("未知项目动作操作")
}
