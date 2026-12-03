package desktop

import (
	"runtime"
	"strings"
	"testing"

	"berth/internal/core"
	"berth/internal/safety"
)

func TestMacSystemSettingsURLWhitelist(t *testing.T) {
	cases := map[string]string{
		"all_files":         "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
		"files_and_folders": "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
		"local_network":     "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
		"login_items":       "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
		"security":          "x-apple.systempreferences:com.apple.preference.security",
	}
	for pane, want := range cases {
		got, ok := macSystemSettingsURL(pane)
		if !ok || got != want {
			t.Fatalf("macSystemSettingsURL(%q) = (%q, %v), want (%q, true)", pane, got, ok, want)
		}
	}

	invalid := []string{"", "unknown", "https://example.com", "all_files;rm -rf /", "../all_files"}
	for _, pane := range invalid {
		if got, ok := macSystemSettingsURL(pane); ok || got != "" {
			t.Fatalf("expected invalid pane %q rejected, got (%q, %v)", pane, got, ok)
		}
	}
}

func TestServiceMacPermissionsAndRejectInvalidPane(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	t.Cleanup(func() { _ = eng.Close() })

	svc := NewService(eng)
	snap := svc.GetMacPermissions()
	if runtime.GOOS != "darwin" {
		if snap.Supported {
			t.Fatalf("expected Supported=false on %s, got true", runtime.GOOS)
		}
		if err := svc.OpenMacSystemSettings("all_files"); err == nil || safety.ExitCodeOf(err) != safety.ExitInvalid {
			t.Fatalf("expected ExitInvalid on non-darwin OpenMacSystemSettings, got %v", err)
		}
	}

	err = svc.OpenMacSystemSettings("https://evil.invalid")
	if err == nil || safety.ExitCodeOf(err) != safety.ExitInvalid || !strings.Contains(err.Error(), "https://evil.invalid") {
		t.Fatalf("expected ExitInvalid naming bad pane, got %v", err)
	}
}
