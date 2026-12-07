//go:build !berth_sandbox

package core

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"berth/internal/cli"
	"berth/internal/projects"
)

func TestCLIInspectProjectThroughIPC(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	engine, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: t.TempDir(), BinDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = engine.Close() })
	if err := engine.StartIPC(); err != nil {
		t.Fatal(err)
	}
	projectDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(projectDir, "package.json"), []byte("{\"name\":\"inspect-fixture\",\"scripts\":{\"dev\":\"vite\"}}"), 0o644); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if code := cli.RunWithIO([]string{"inspect", "project", projectDir}, &stdout, &stderr); code != 0 {
		t.Fatalf("inspect exit %d: stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}
	var envelope struct {
		Schema int
		OK     bool
		Result projects.InspectFacts
	}
	if err := json.Unmarshal(stdout.Bytes(), &envelope); err != nil || !envelope.OK || envelope.Schema != 1 || !sameTaskTestPath(envelope.Result.Directory, projectDir) {
		t.Fatalf("invalid inspect envelope %s: %v", stdout.String(), err)
	}
}
