package pluginrt

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func manifests(log *[]string) []Manifest {
	note := func(text string) { *log = append(*log, text) }
	return []Manifest{
		{ID: "a-base", DefaultOn: true, Provides: []string{"base"}, Apply: func(c *Ctx) error {
			c.Provide("base", 1)
			note("apply base")
			c.OnDispose(func() { note("dispose base") })
			return nil
		}},
		{ID: "b-needs", DefaultOn: true, Requires: []string{"base"}, Settings: []Setting{{Key: "n", Title: "n", Kind: "int", Default: 5, Min: 5, Max: 60}},
			Apply: func(c *Ctx) error {
				note("apply needs")
				c.OnDispose(func() { note("dispose needs") })
				return nil
			}},
		{ID: "c-broken", DefaultOn: true, Apply: func(c *Ctx) error {
			c.OnDispose(func() { note("dispose broken") })
			return errors.New("boom")
		}},
		{ID: "d-panics", DefaultOn: true, Apply: func(*Ctx) error { panic("bad") }},
		{ID: "e-elsewhere", DefaultOn: true, Platforms: []string{"plan9"}, Apply: func(*Ctx) error { return nil }},
	}
}

func status(rt *Runtime) map[string]Status {
	out := map[string]Status{}
	for _, state := range rt.States() {
		out[state.ID] = state.Status
	}
	return out
}

func TestDependenciesFailureIsolationAndReverseDispose(t *testing.T) {
	var log []string
	rt := New(manifests(&log), nil)
	rt.Reconcile(nil, nil)
	want := map[string]Status{"a-base": Active, "b-needs": Active, "c-broken": Failed, "d-panics": Failed, "e-elsewhere": Unsupported}
	if got := status(rt); !reflect.DeepEqual(got, want) {
		t.Fatalf("status %v", got)
	}
	if !reflect.DeepEqual(log, []string{"apply base", "apply needs", "dispose broken"}) {
		t.Fatalf("a failed plugin must undo what it registered: %v", log)
	}
	log = nil
	rt.Reconcile(map[string]bool{"a-base": false}, nil)
	if !reflect.DeepEqual(log, []string{"dispose needs", "dispose base"}) {
		t.Fatalf("dependants go first: %v", log)
	}
	if got := status(rt); got["a-base"] != Off || got["b-needs"] != Pending {
		t.Fatalf("status %v", got)
	}
	log = nil
	rt.Reconcile(nil, nil)
	rt.Reconcile(nil, map[string]map[string]any{"b-needs": {"n": 10}})
	if !reflect.DeepEqual(log, []string{"apply base", "apply needs", "dispose needs", "apply needs"}) {
		t.Fatalf("a changed setting restarts only that plugin: %v", log)
	}
	log = nil
	rt.Close()
	if !reflect.DeepEqual(log, []string{"dispose needs", "dispose base"}) {
		t.Fatalf("close: %v", log)
	}
}

func TestSettingsValidationAndFile(t *testing.T) {
	m := Manifest{Settings: []Setting{{Key: "n", Kind: "int", Default: 5, Min: 5, Max: 60}, {Key: "mode", Kind: "string", Default: "a", Enum: []string{"a", "b"}}, {Key: "on", Kind: "bool", Default: false}}}
	got := m.Compose(map[string]any{"n": float64(100), "mode": "b", "on": "yes", "unknown": 1})
	if !reflect.DeepEqual(got, map[string]any{"n": 5, "mode": "b", "on": false}) {
		t.Fatalf("invalid values must fall back to defaults: %v", got)
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "plugins.toml")
	if choices, err := Load(path); err != nil || len(choices.Enabled) != 0 {
		t.Fatalf("missing file: %v %v", choices, err)
	}
	choices := Choices{Enabled: map[string]bool{"x": false}, Config: map[string]map[string]any{"x": {"n": int64(10)}}}
	raw, err := choices.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(path)
	if err != nil || loaded.Enabled["x"] || loaded.Config["x"]["n"] != int64(10) {
		t.Fatalf("round trip: %+v %v", loaded, err)
	}
	for _, bad := range []string{"schema = 2\n", "schema = 1\nextra = true\n", "schema = 1\n[[plugins]]\nid = \"x\"\nwhat = 1\n"} {
		if err := os.WriteFile(path, []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(path); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
}
