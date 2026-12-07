package core

import (
	"context"
	"encoding/json"

	"berth/internal/config"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"config.check":        (*Engine).rpcConfigCheck,
		"config.explain":      (*Engine).rpcConfigExplain,
		"config.schema":       (*Engine).rpcConfigSchema,
		"config.import_rules": (*Engine).rpcConfigImportRules,
	})
}

func (e *Engine) rpcConfigCheck(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	diags, err := e.Config.Check(ctx)
	if err != nil {
		return map[string]any{"valid": false, "diagnostics": diags}, err
	}
	return map[string]any{"valid": true, "diagnostics": []config.ConfigDiagnostic{}}, nil
}

func (e *Engine) rpcConfigExplain(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	snap, diags := e.Config.Snapshot()
	return map[string]any{"explained": snap.Explained, "diagnostics": nonNilDiags(diags)}, nil
}

func (e *Engine) rpcConfigSchema(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Kind string `json:"kind"`
	}
	_ = dec(raw, &p)
	rawSchema, err := config.ExportJSONSchema(p.Kind)
	if err != nil {
		return nil, err
	}
	var parsed any
	_ = json.Unmarshal(rawSchema, &parsed)
	return parsed, nil
}

func (e *Engine) rpcConfigImportRules(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Layer    config.LayerName    `json:"layer"`
		Filename string              `json:"filename"`
		RawTOML  string              `json:"raw_toml"`
		Confirm  safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if p.Layer == "" {
		p.Layer = config.LayerUser
	}
	if p.Filename == "" {
		p.Filename = "imported.toml"
	}
	dst, err := e.Config.ImportRules(ctx, p.Layer, p.Filename, []byte(p.RawTOML), p.Confirm)
	if err != nil {
		return nil, err
	}
	return map[string]any{"saved_to": dst}, nil
}
