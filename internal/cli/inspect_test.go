package cli

import (
	"bytes"
	"encoding/json"
	"reflect"
	"testing"

	"berth/internal/safety"
)

func TestUnifiedInspectRouting(t *testing.T) {
	for _, tc := range []struct {
		args   []string
		method string
		params map[string]any
	}{
		{[]string{"cache", "--measure"}, "cache.inspect", map[string]any{"measure": true}},
		{[]string{"project", "C:/project", "--json"}, "projects.inspect", map[string]any{"dir": "C:/project"}},
		{[]string{"docker", "--context", "dev", "--cache-builder", "engine"}, "docker.inspect", map[string]any{"context": "dev", "cache_builder": "engine"}},
		{[]string{"git", "--dir", "repo with spaces"}, "projects.git", map[string]any{"action": "inspect", "dir": "repo with spaces"}},
		{[]string{"git", "repo"}, "projects.git", map[string]any{"action": "inspect", "dir": "repo"}},
		{[]string{"ssh", "prod-web", "--probe"}, "ssh.inspect", map[string]any{"id": "prod-web", "probe": true}},
		{[]string{"ssh-migrate", "source"}, "ssh.migrate.inspect", map[string]any{"source_host_id": "source"}},
		{[]string{"database", "repo"}, "dbview.inspect", map[string]any{"project_dir": "repo"}},
		{[]string{"lock", "path with spaces"}, "lock.inspect", map[string]any{"target_path": "path with spaces", "include_os_probe": false, "timeout_ms": 0}},
		{[]string{"lock", "path", "--os-probe", "--timeout-ms", "750"}, "lock.inspect", map[string]any{"target_path": "path", "include_os_probe": true, "timeout_ms": 750}},
	} {
		t.Run(tc.method, func(t *testing.T) {
			method, params, err := buildRPCRequest("inspect", tc.args)
			if err != nil || method != tc.method || !reflect.DeepEqual(params, tc.params) {
				t.Fatalf("route %q: %s %#v %v", tc.args, method, params, err)
			}
		})
	}
}

func TestInvalidInspectUsesVersionedUsageEnvelope(t *testing.T) {
	for _, args := range [][]string{
		{"inspect"}, {"inspect", "unknown"}, {"inspect", "project", " "},
		{"inspect", "ssh", "prod-web", "extra"}, {"inspect", "cache", "--unknown"},
		{"inspect", "docker", "--context"}, {"inspect", "git", "dir", "--dir", "other"},
		{"inspect", "lock", "--os-probe"}, {"inspect", "lock", "path", "--timeout-ms", "abc"},
		{"cache", "inspect"}, {"project", "inspect", "dir"}, {"docker", "inspect"},
		{"git", "inspect", "--dir", "dir"}, {"ssh", "inspect", "host"}, {"ssh", "migrate", "inspect", "host"},
	} {
		t.Run(args[0]+"/"+string(mustMarshalArgs(args[1:])), func(t *testing.T) {
			t.Setenv("BERTH_DATA_DIR", t.TempDir())
			var stdout, stderr bytes.Buffer
			code := RunWithIO(args, &stdout, &stderr)
			var env Envelope
			err := json.Unmarshal(stdout.Bytes(), &env)
			if code != safety.ExitInvalid || err != nil || env.Schema != 1 || env.ExitCode != 2 || env.OK || env.Error == "" {
				t.Fatalf("usage result: code=%d, envelope=%+v, parse=%v, stderr=%s", code, env, err, stderr.String())
			}
		})
	}
}

func mustMarshalArgs(args []string) []byte {
	encoded, _ := json.Marshal(args)
	return encoded
}

func TestSchemaCLI(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := RunWithIO([]string{"schema", "--json"}, &stdout, &stderr)
	var decoded struct {
		Schema int `json:"schema"`
		Result struct {
			Version int                     `json:"version"`
			IPC     []struct{ Name string } `json:"ipc_methods"`
			Desktop []struct{ Name string } `json:"desktop_methods"`
		} `json:"result"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &decoded); code != 0 || err != nil || decoded.Schema != 1 || decoded.Result.Version != 1 || len(decoded.Result.IPC) < 200 || len(decoded.Result.Desktop) < 100 {
		t.Fatalf("invalid schema response: code=%d, parse=%v, schema=%d, version=%d, ipc=%d, desktop=%d, stderr=%s", code, err, decoded.Schema, decoded.Result.Version, len(decoded.Result.IPC), len(decoded.Result.Desktop), stderr.String())
	}
}
