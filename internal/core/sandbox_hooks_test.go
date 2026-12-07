//go:build berth_sandbox

package core

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"berth/internal/safety"
)

func TestSandboxShowWindowAndFlushTelemetryRPC(t *testing.T) {
	eng, err := NewEngine(EngineOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer func() {
		eng.SetSandboxWindowHook(nil)
		eng.SetSandboxResizeHook(nil)
		_ = eng.Close()
	}()

	// Before hook registration, sandbox.show_window must fail with window_not_ready.
	if _, err := eng.HandleRPC(context.Background(), "sandbox.show_window", json.RawMessage(`{"target":"hosts"}`)); err == nil {
		t.Fatalf("expected sandbox.show_window to fail when hook is nil")
	} else {
		var ce *safety.CodedError
		if !errors.As(err, &ce) || ce.Reason != "window_not_ready" {
			t.Fatalf("expected window_not_ready error, got %T: %v", err, err)
		}
	}

	// Hook returning an error must propagate so callers can retry.
	eng.SetSandboxWindowHook(func(target string) error {
		return safety.NewBlockedError("window_not_ready", "not ready yet")
	})
	if _, err := eng.HandleRPC(context.Background(), "sandbox.show_window", json.RawMessage(`{"target":"hosts"}`)); err == nil {
		t.Fatalf("expected sandbox.show_window to propagate hook error")
	} else {
		var ce *safety.CodedError
		if !errors.As(err, &ce) || ce.Reason != "window_not_ready" {
			t.Fatalf("expected window_not_ready error from hook, got %T: %v", err, err)
		}
	}

	gotTarget := ""
	eng.SetSandboxWindowHook(func(target string) error {
		gotTarget = target
		return nil
	})

	res, err := eng.HandleRPC(context.Background(), "sandbox.show_window", json.RawMessage(`{"target":"hosts"}`))
	if err != nil {
		t.Fatalf("sandbox.show_window failed: %v", err)
	}
	if gotTarget != "hosts" {
		t.Fatalf("expected sandbox show hook target hosts, got %q (res=%v)", gotTarget, res)
	}

	eng.SetSandboxWindowHook(nil)
	if _, err := eng.HandleRPC(context.Background(), "sandbox.show_window", json.RawMessage(`{"target":"hosts"}`)); err == nil {
		t.Fatalf("expected sandbox.show_window to fail after clearing hook")
	}

	if _, err := eng.HandleRPC(context.Background(), "sandbox.resize_window", json.RawMessage(`{"width":1221,"height":801}`)); err == nil {
		t.Fatalf("expected sandbox.resize_window to fail when hook is nil")
	}
	var gotW, gotH int
	var gotPos *[2]int
	eng.SetSandboxResizeHook(func(w, h int, pos *[2]int) error {
		gotW, gotH, gotPos = w, h, pos
		return nil
	})
	if _, err := eng.HandleRPC(context.Background(), "sandbox.resize_window", json.RawMessage(`{"width":0,"height":801}`)); err == nil {
		t.Fatalf("expected sandbox.resize_window to reject non-positive width")
	}
	if _, err := eng.HandleRPC(context.Background(), "sandbox.resize_window", json.RawMessage(`{"width":1221,"height":801}`)); err != nil {
		t.Fatalf("sandbox.resize_window failed: %v", err)
	}
	if gotW != 1221 || gotH != 801 || gotPos != nil {
		t.Fatalf("expected resize hook (1221, 801, nil), got (%d, %d, %v)", gotW, gotH, gotPos)
	}
	if _, err := eng.HandleRPC(context.Background(), "sandbox.resize_window", json.RawMessage(`{"width":1221,"height":801,"x":-7}`)); err == nil {
		t.Fatalf("expected sandbox.resize_window to reject x without y")
	}
	if _, err := eng.HandleRPC(context.Background(), "sandbox.resize_window", json.RawMessage(`{"width":699,"height":801,"x":50,"y":0}`)); err != nil {
		t.Fatalf("sandbox.resize_window with position failed: %v", err)
	}
	if gotPos == nil || *gotPos != [2]int{50, 0} {
		t.Fatalf("expected resize hook position (50, 0), got %v", gotPos)
	}

	if _, err := eng.HandleRPC(context.Background(), "sandbox.flush_telemetry", nil); err != nil {
		t.Fatalf("sandbox.flush_telemetry failed: %v", err)
	}
}
