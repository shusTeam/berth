package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
	"berth/internal/sshbroker"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.sites.list":         (*Engine).rpcSshSitesList,
		"ssh.sites.save":         (*Engine).rpcSshSitesSave,
		"ssh.sites.create_proxy": (*Engine).rpcSshSitesCreateProxy,
	})
}

func (e *Engine) rpcSshSitesList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID string `json:"id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ListRemoteSites(ctx, p.ID)
}

func (e *Engine) rpcSshSitesSave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID         string              `json:"id"`
		ConfigPath string              `json:"config_path"`
		Engine     string              `json:"engine"`
		Content    string              `json:"content"`
		Confirm    safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.SaveRemoteSiteConfig(ctx, p.ID, p.ConfigPath, p.Engine, p.Content, p.Confirm)
}

func (e *Engine) rpcSshSitesCreateProxy(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string                         `json:"id"`
		Spec    sshbroker.ReverseProxySiteSpec `json:"spec"`
		Confirm safety.ConfirmToken            `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.CreateReverseProxySite(ctx, p.ID, p.Spec, p.Confirm)
}
