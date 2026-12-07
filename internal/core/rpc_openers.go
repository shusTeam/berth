package core

import (
	"context"
	"encoding/json"

	"berth/internal/config"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"openers.list":   (*Engine).rpcOpenersList,
		"openers.save":   (*Engine).rpcOpenersSave,
		"openers.launch": (*Engine).rpcOpenersLaunch,
	})
}

func (e *Engine) rpcOpenersList(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	views, pref := e.Config.OpenersOverview()
	return OpenersOverview{Openers: views, Preference: pref}, nil
}

func (e *Engine) rpcOpenersSave(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Preference config.OpenersPreference `json:"preference"`
		Custom     []config.OpenerSpec      `json:"custom,omitempty"`
		Confirm    safety.ConfirmToken      `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.Config.SaveOpenersPreference(ctx, p.Preference, p.Custom, p.Confirm); err != nil {
		return nil, err
	}
	views, pref := e.Config.OpenersOverview()
	return OpenersOverview{Openers: views, Preference: pref}, nil
}

func (e *Engine) rpcOpenersLaunch(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		OpenerID  string `json:"opener_id"`
		ProjectID string `json:"project_id"`
		Path      string `json:"path"`
		Line      int    `json:"line"`
		HostID    string `json:"host_id"`
		URL       string `json:"url"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, e.LaunchOpener(p.OpenerID, p.ProjectID, p.Path, p.Line, p.HostID, p.URL)
}
