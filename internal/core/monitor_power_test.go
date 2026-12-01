package core

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestSampleEvery(t *testing.T) {
	for _, tc := range []struct {
		state     PowerState
		throttled bool
		want      int
	}{
		{PowerState{}, false, 1},
		{PowerState{Saver: true}, false, 2},
		{PowerState{}, true, 5},
		{PowerState{Saver: true}, true, 5},
		{PowerState{Locked: true}, false, 0},
		{PowerState{Locked: true, Saver: true}, true, 0},
	} {
		if got := SampleEvery(tc.state, tc.throttled); got != tc.want {
			t.Errorf("%+v throttled=%v: got %d want %d", tc.state, tc.throttled, got, tc.want)
		}
	}
}

// Only cmd/ may import plugins; the core runs and tests without any.
func TestCoreDoesNotImportPlugins(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("go tool unavailable")
	}
	cmd := exec.Command("go", "list", "-deps", "berth/internal/...")
	cmd.Env = append(os.Environ(), "GOFLAGS=-mod=mod")
	out, err := cmd.Output()
	if err != nil {
		t.Skipf("go list failed: %v", err)
	}
	for _, pkg := range strings.Fields(string(out)) {
		if strings.HasPrefix(pkg, "berth/plugins") {
			t.Fatalf("internal packages must not import %s", pkg)
		}
	}
}
