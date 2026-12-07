//go:build !windows

package appicon

import (
	"os"
	"path/filepath"
	"testing"
)

func targetName(base string) string { return base }

func makeTarget(t *testing.T, dir, base string) string {
	t.Helper()
	p := filepath.Join(dir, targetName(base))
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func makePlainFile(t *testing.T, dir, base string) string {
	t.Helper()
	p := filepath.Join(dir, base+".txt")
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestNormalizeUnix(t *testing.T) {
	ok := map[string]string{
		"/usr/local/bin/node":  "/usr/local/bin/node",
		"/opt/a/../b/./c":      "/opt/b/c",
		"/Users/me/应用 目录/tool": "/Users/me/应用 目录/tool",
	}
	for in, want := range ok {
		got, err := Normalize(in)
		if err != nil || got != want {
			t.Errorf("Normalize(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	bad := []string{"", "tool", "./tool", "../tool", "//server/share/tool", "/dev/null", "/dev", "/proc/self/exe", "/a\x00b"}
	for _, in := range bad {
		if got, err := Normalize(in); err == nil {
			t.Errorf("Normalize(%q) = %q, want ErrInvalidPath", in, got)
		}
	}
}
