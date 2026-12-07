package core

import (
	"context"
	"encoding/json"
	"strings"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"dbview.inspect": (*Engine).rpcDbviewInspect,
		"dbview.preview": (*Engine).rpcDbviewPreview,
	})
}

func (e *Engine) rpcDbviewInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectDir string `json:"project_dir"`
		Dir        string `json:"dir"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	dir := p.ProjectDir
	if strings.TrimSpace(dir) == "" {
		dir = p.Dir
	}
	return e.InspectProjectDatabase(ctx, dir)
}

func (e *Engine) rpcDbviewPreview(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectDir string `json:"project_dir"`
		Dir        string `json:"dir"`
		Schema     string `json:"schema"`
		SchemaName string `json:"schema_name"`
		Table      string `json:"table"`
		TableName  string `json:"table_name"`
		Limit      int    `json:"limit"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	dir := p.ProjectDir
	if strings.TrimSpace(dir) == "" {
		dir = p.Dir
	}
	schema := p.Schema
	if strings.TrimSpace(schema) == "" {
		schema = p.SchemaName
	}
	table := p.Table
	if strings.TrimSpace(table) == "" {
		table = p.TableName
	}
	return e.PreviewProjectDatabaseTable(ctx, dir, schema, table, p.Limit)
}
