//go:build darwin

package appicon

import (
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func makeAppBundle(t *testing.T, dir, name string) (bundle, binary string) {
	t.Helper()
	bundle = filepath.Join(dir, name+".app")
	macos := filepath.Join(bundle, "Contents", "MacOS")
	if err := os.MkdirAll(macos, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bundle, "Contents", "Info.plist"), []byte("<plist/>"), 0o644); err != nil {
		t.Fatal(err)
	}
	binary = filepath.Join(macos, name)
	if err := os.WriteFile(binary, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return bundle, binary
}

func TestAppBundleServedAndBinaryFoldsToBundle(t *testing.T) {
	svc, fx := newTestService(t, 0)
	bundle, binary := makeAppBundle(t, t.TempDir(), "示例 应用")
	for _, p := range []string{bundle, binary} {
		if rec := do(t, svc, http.MethodGet, iconURL(p)); rec.Code != http.StatusOK {
			t.Fatalf("%q: status = %d, want 200", p, rec.Code)
		}
	}
	if fx.calls.Load() != 1 {
		t.Fatalf("binary inside bundle should hit bundle cache: calls=%d", fx.calls.Load())
	}
	want, _ := Normalize(bundle)
	if got := fx.last.Load(); got != want {
		t.Fatalf("extractor path = %q, want bundle %q", got, want)
	}
}

func TestPlainDirectoryIsNotTarget(t *testing.T) {
	svc, _ := newTestService(t, 0)
	dir := filepath.Join(t.TempDir(), "NotABundle")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if rec := do(t, svc, http.MethodGet, iconURL(dir)); rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
}

func TestPlainDotAppDirectoryDoesNotFold(t *testing.T) {
	svc, fx := newTestService(t, 0)
	dir := filepath.Join(t.TempDir(), "web.app", "bin")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	bin := makeTarget(t, dir, "node")
	if rec := do(t, svc, http.MethodGet, iconURL(bin)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if got := fx.last.Load(); got != bin {
		t.Fatalf("binary in non-bundle .app dir folded to %q, want %q", got, bin)
	}
}
