package desktop

import (
	"testing"

	"berth/internal/core"
	"berth/internal/safety"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

func TestResolveEffectiveUpdaterChannel(t *testing.T) {
	if got := ResolveEffectiveUpdaterChannel("rc"); got != "rc" {
		t.Fatalf("expected rc, got %q", got)
	}
	if got := ResolveEffectiveUpdaterChannel("stable"); got != "stable" {
		t.Fatalf("expected stable, got %q", got)
	}
	auto := ResolveEffectiveUpdaterChannel("auto")
	if auto != "rc" && auto != "stable" {
		t.Fatalf("unexpected auto effective channel: %q", auto)
	}
}

func TestUpdaterPrefsPersistenceAndSkip(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	t.Cleanup(func() { _ = eng.Close() })

	svc := NewService(eng)
	snap := svc.GetUpdaterSnapshot()
	if snap.Prefs.Channel != "auto" || !snap.Prefs.AutoCheck {
		t.Fatalf("expected default auto prefs, got %+v", snap.Prefs)
	}

	updated, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "rc", AutoCheck: false})
	if err != nil {
		t.Fatalf("SetUpdaterPrefs: %v", err)
	}
	if updated.Prefs.Channel != "rc" || updated.Prefs.AutoCheck || updated.EffectiveChannel != "rc" {
		t.Fatalf("unexpected updated prefs snapshot: %+v", updated)
	}

	skipped, err := svc.SkipAppUpdateVersion("0.2.0-rc.1")
	if err != nil {
		t.Fatalf("SkipAppUpdateVersion: %v", err)
	}
	if skipped.Prefs.SkippedVersion != "0.2.0-rc.1" {
		t.Fatalf("expected skipped version saved, got %+v", skipped.Prefs)
	}

	cleared, err := svc.ClearSkippedUpdateVersion()
	if err != nil {
		t.Fatalf("ClearSkippedUpdateVersion: %v", err)
	}
	if cleared.Prefs.SkippedVersion != "" {
		t.Fatalf("expected skipped version cleared, got %+v", cleared.Prefs)
	}

	// Unconfirmed write operations must be blocked by safety.RequireConfirmed
	if err := svc.DownloadAppUpdate("0.2.0-rc.1", false); err == nil {
		t.Fatal("expected unconfirmed DownloadAppUpdate to fail")
	}
	if err := svc.RestartToApplyUpdate(false); err == nil {
		t.Fatal("expected unconfirmed RestartToApplyUpdate to fail")
	}

	// Sandbox mode preflight blocks updates even when confirmed
	svc.sandbox = true
	err = svc.DownloadAppUpdate("0.2.0-rc.1", true)
	if err == nil || safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected sandbox DownloadAppUpdate to return ExitBlocked, got %v", err)
	}
}

func TestDecodeEventPayload(t *testing.T) {
	var rel updater.Release
	direct := &application.CustomEvent{Data: updater.Release{Version: "0.2.0-rc.1"}}
	if !decodeEventPayload(direct, &rel) || rel.Version != "0.2.0-rc.1" {
		t.Fatalf("failed to decode direct struct payload: %+v", rel)
	}

	rel = updater.Release{}
	ptr := &application.CustomEvent{Data: &updater.Release{Version: "0.2.0-rc.2"}}
	if !decodeEventPayload(ptr, &rel) || rel.Version != "0.2.0-rc.2" {
		t.Fatalf("failed to decode pointer payload: %+v", rel)
	}

	rel = updater.Release{}
	mapped := &application.CustomEvent{Data: map[string]any{"version": "0.2.0-rc.3"}}
	if !decodeEventPayload(mapped, &rel) || rel.Version != "0.2.0-rc.3" {
		t.Fatalf("failed to decode map payload: %+v", rel)
	}

	var prog updater.Progress
	sliced := &application.CustomEvent{Data: []any{updater.Progress{Written: 512, Total: 1024}}}
	if !decodeEventPayload(sliced, &prog) || prog.Written != 512 || prog.Total != 1024 {
		t.Fatalf("failed to decode single-element slice payload: %+v", prog)
	}
}
