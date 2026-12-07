package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.assets.get":            (*Engine).rpcSshAssetsGet,
		"ssh.assets.save":           (*Engine).rpcSshAssetsSave,
		"ssh.assets.discover_agent": (*Engine).rpcSshAssetsDiscoverAgent,
	})
}

func (e *Engine) rpcSshAssetsGet(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.GetHostAssets(p.ID)
}

func (e *Engine) rpcSshAssetsSave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string                     `json:"id"`
		Profile sshbroker.HostAssetProfile `json:"profile"`
		Confirm safety.ConfirmToken        `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.SaveHostAssets(ctx, p.ID, p.Profile, p.Confirm)
}

func (e *Engine) rpcSshAssetsDiscoverAgent(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		AgentID string              `json:"agent_id"`
		HostID  string              `json:"host_id"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartAgentHostAssetDiscovery(ctx, p.AgentID, p.HostID, p.Confirm)
}
