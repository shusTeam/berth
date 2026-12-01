package extplugin

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

func TestRemoveRejectsInvalidAndTraversalIDs(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	mgr := NewManager(dataDir, tel)
	tok := safety.ConfirmToken{Confirmed: true}

	// Create sentinel files in dataDir and pluginsRoot to ensure nothing is touched or deleted.
	dataSentinel := filepath.Join(dataDir, "keep-data.txt")
	if err := os.WriteFile(dataSentinel, []byte("precious"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(mgr.pluginsRoot(), 0o700); err != nil {
		t.Fatal(err)
	}
	pluginSentinel := filepath.Join(mgr.pluginsRoot(), "keep-plugin.txt")
	if err := os.WriteFile(pluginSentinel, []byte("intact"), 0o600); err != nil {
		t.Fatal(err)
	}

	for _, badID := range []string{"..", ".", "", "../escape", "sub/dir", `sub\dir`} {
		if _, err := mgr.Remove(ctx, badID, tok); err == nil {
			t.Fatalf("expected Remove(%q) to return an error", badID)
		}
	}

	// Verify dataDir, pluginsRoot, and sentinel files are completely intact.
	if _, err := os.Stat(dataDir); err != nil {
		t.Fatalf("dataDir damaged: %v", err)
	}
	if _, err := os.Stat(dataSentinel); err != nil {
		t.Fatalf("dataSentinel missing: %v", err)
	}
	if _, err := os.Stat(mgr.pluginsRoot()); err != nil {
		t.Fatalf("pluginsRoot damaged: %v", err)
	}
	if _, err := os.Stat(pluginSentinel); err != nil {
		t.Fatalf("pluginSentinel missing: %v", err)
	}
}

func TestSetUseMirrorPersistsFalseAndReadsBack(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	mgr := NewManager(dataDir, tel)

	// Default is true
	if ov := mgr.Overview(); !ov.UseMirror {
		t.Fatalf("expected default UseMirror == true, got false")
	}

	// Unconfirmed write must be rejected
	if _, err := mgr.SetUseMirror(ctx, false, safety.ConfirmToken{Confirmed: false}); err == nil {
		t.Fatal("expected unconfirmed SetUseMirror to be rejected")
	}

	tok := safety.ConfirmToken{Confirmed: true}
	ov, err := mgr.SetUseMirror(ctx, false, tok)
	if err != nil {
		t.Fatalf("SetUseMirror(false) failed: %v", err)
	}
	if ov.UseMirror {
		t.Fatalf("expected returned overview UseMirror == false, got true")
	}

	// Fresh manager reading from disk must still see UseMirror == false
	mgrReloaded := NewManager(dataDir, tel)
	if reloaded := mgrReloaded.Overview(); reloaded.UseMirror {
		t.Fatalf("expected persisted UseMirror == false after reload, got true")
	}

	// Toggle back to true
	ov, err = mgrReloaded.SetUseMirror(ctx, true, tok)
	if err != nil {
		t.Fatalf("SetUseMirror(true) failed: %v", err)
	}
	if !ov.UseMirror {
		t.Fatalf("expected UseMirror == true after toggling back")
	}
}
