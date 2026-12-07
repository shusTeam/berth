package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"jobs.cancel":           (*Engine).rpcJobsCancel,
		"jobs.approvals":        (*Engine).rpcJobsApprovals,
		"jobs.approval.resolve": (*Engine).rpcJobsApprovalResolve,
	})
}

func (e *Engine) rpcJobsCancel(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		RunID string `json:"run_id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, e.Actions.Cancel(p.RunID)
}

func (e *Engine) rpcJobsApprovals(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Actions.ListApprovals(), nil
}

func (e *Engine) rpcJobsApprovalResolve(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID             string              `json:"id"`
		Approved       bool                `json:"approved"`
		SessionMinutes int                 `json:"session_minutes"`
		Confirm        safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := safety.RequireConfirmed(p.Confirm, "处理待审批操作"); err != nil {
		return nil, err
	}
	req, ok := e.Actions.ResolveApproval(p.ID)
	if !ok {
		return nil, safety.NewInvalidError("未找到待确认项")
	}
	if !p.Approved {
		return map[string]any{"resolved": p.ID, "approved": false}, nil
	}
	if p.SessionMinutes > 0 {
		scope := "agent"
		if req.HostID != "" {
			scope = "host:" + req.HostID
		}
		_, _ = e.SSH.GrantSessionApproval(p.SessionMinutes, scope, p.Confirm)
	}
	return e.RunRemoteRecipe(ctx, req.HostID, "", req.Command, nil, p.Confirm)
}
