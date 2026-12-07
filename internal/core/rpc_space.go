package core

import (
	"context"
	"encoding/json"

	"berth/internal/placement"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"space.recycle":          (*Engine).rpcSpaceRecycle,
		"space.deep_scan":        (*Engine).rpcSpaceDeepScan,
		"space.fast_scan":        (*Engine).rpcSpaceFastScan,
		"space.fast_scan.cancel": (*Engine).rpcSpaceFastScanCancel,
		"space.fast_scan.status": (*Engine).rpcSpaceFastScanStatus,
	})
}

func (e *Engine) rpcSpaceFastScan(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p FastScanOptionsInput
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartFastScan(ctx, placement.FastScanOptions{
		Root: p.Root, MaxDepth: p.MaxDepth, TopN: p.TopN,
		IncludeCloudPlaceholders: p.SkipCloud != nil && !*p.SkipCloud,
	}, nil)
}

func (e *Engine) rpcSpaceFastScanCancel(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ScanID string `json:"scan_id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return nil, e.CancelFastScan(p.ScanID)
}

func (e *Engine) rpcSpaceFastScanStatus(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ScanID string `json:"scan_id"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.GetFastScan(p.ScanID)
}

func (e *Engine) rpcSpaceRecycle(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Items   []RecycleItem       `json:"items"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartRecycle(ctx, p.Items, p.Confirm, "CLI")
}

func (e *Engine) rpcSpaceDeepScan(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Mount string `json:"mount"`
	}
	_ = json.Unmarshal(raw, &p)
	return e.StartDeepVolumeScan(ctx, p.Mount)
}
