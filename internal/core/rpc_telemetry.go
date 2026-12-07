package core

import (
	"context"
	"encoding/json"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"telemetry.trace": (*Engine).rpcTelemetryTrace,
	})
}

func (e *Engine) rpcTelemetryTrace(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		TraceID string `json:"trace_id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Telemetry.ReadTraceSpans(p.TraceID)
}
