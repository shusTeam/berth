package core

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestGeneratedAgentContract(t *testing.T) {
	root := filepath.Join("..", "..")
	const generator = "./scripts/dump_desktop_contract.go"
	dir := t.TempDir()
	types := filepath.Join(dir, "types.gen.ts")
	schema := filepath.Join(dir, "schema.gen.go")
	manifest := filepath.Join(dir, "manifest.json")
	cmd := exec.CommandContext(t.Context(), "go", "run", generator, "-types", types, "-cli", schema, "-out", manifest)
	cmd.Dir = root
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("regenerate contract: %v\n%s", err, out)
	}
	for generated, path := range map[string]string{types: "frontend/src/api/types.gen.ts", schema: "internal/cli/schema.gen.go"} {
		want, err := os.ReadFile(generated)
		if err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(path)))
		if err != nil {
			t.Fatal(err)
		}
		got = bytes.ReplaceAll(got, []byte("\r\n"), []byte("\n"))
		if !bytes.Equal(got, want) {
			t.Errorf("%s drifted, run go run %s -types frontend/src/api/types.gen.ts -cli internal/cli/schema.gen.go", path, generator)
		}
	}
	data, err := os.ReadFile(manifest)
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		IPC []struct{ Name string } `json:"ipc_methods"`
	}
	if err := json.Unmarshal(data, &contract); err != nil {
		t.Fatal(err)
	}
	methods := map[string]bool{}
	for _, method := range contract.IPC {
		methods[method.Name] = true
		if _, ok := rpcMethods[method.Name]; !ok {
			t.Errorf("manifest contains unregistered IPC method %s", method.Name)
		}
	}
	for name := range rpcMethods {
		if !methods[name] {
			t.Errorf("manifest omitted registered IPC method %s", name)
		}
	}
}
