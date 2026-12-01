//go:build berth_sandbox

package sandboxcore

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/config"
	"berth/internal/core"
	"berth/internal/safety"
	"berth/internal/sandbox"

	toml "github.com/pelletier/go-toml/v2"
)

func preserveProcessEnv(t *testing.T) {
	t.Helper()
	keys := []string{"BERTH_DATA_DIR", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP"}
	original := map[string]string{}
	exists := map[string]bool{}
	for _, key := range keys {
		original[key], exists[key] = os.LookupEnv(key)
	}
	t.Cleanup(func() {
		for _, key := range keys {
			if exists[key] {
				_ = os.Setenv(key, original[key])
			} else {
				_ = os.Unsetenv(key)
			}
		}
	})
}

func TestValidateEngineRejectsWrongScanRoot(t *testing.T) {
	preserveProcessEnv(t)
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	opts, err := EngineOptions()
	if err != nil {
		t.Fatal(err)
	}
	eng, err := core.NewEngine(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()
	if err := ValidateEngine(eng); err == nil || !strings.Contains(err.Error(), "扫描根") {
		t.Fatalf("expected scan root validation failure, got %v", err)
	}
}

func TestValidateEngineRejectsExternalProjectPath(t *testing.T) {
	preserveProcessEnv(t)
	dataDir := t.TempDir()
	externalBase := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	p, err := sandbox.PrepareEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	if err := sandbox.WriteWorkspaceConfig(p); err != nil {
		t.Fatal(err)
	}
	external := filepath.Join(externalBase, "outside-project")
	pf := config.ProjectFile{Schema: 1, ID: "outside", Name: "outside", LocalPath: external, Kind: "custom"}
	raw, err := toml.Marshal(pf)
	if err != nil {
		t.Fatal(err)
	}
	if err := safety.WriteFileAtomic(filepath.Join(dataDir, "managed", "projects", "outside.toml"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	opts, err := EngineOptions()
	if err != nil {
		t.Fatal(err)
	}
	eng, err := core.NewEngine(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()
	if err := ValidateEngine(eng); err == nil || !strings.Contains(err.Error(), "越出") {
		t.Fatalf("expected external project validation failure, got %v", err)
	}
}
