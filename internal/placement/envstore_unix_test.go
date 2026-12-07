//go:build !windows

package placement

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSystemEnvStorePreservesSystemPathAndSymlink(t *testing.T) {
	dir := t.TempDir()
	realProfile := filepath.Join(dir, "dotfiles-zprofile")
	if err := os.WriteFile(realProfile, []byte("export FOO=bar\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	linkProfile := filepath.Join(dir, ".zprofile")
	if err := os.Symlink(realProfile, linkProfile); err != nil {
		t.Fatal(err)
	}

	store := &SystemEnvStore{ProfilePath: linkProfile}
	mgr := &Manager{env: store}

	binDir := "/Users/example/bin"
	if _, err := mgr.AddEntry(binDir); err != nil {
		t.Fatal(err)
	}

	raw, err := os.ReadFile(realProfile)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	if !strings.Contains(text, "export FOO=bar") {
		t.Fatalf("expected original zprofile content preserved, got:\n%s", text)
	}
	if !strings.Contains(text, `export PATH="/Users/example/bin:$PATH"`) {
		t.Fatalf("expected PATH export to preserve :$PATH, got:\n%s", text)
	}
	lfi, err := os.Lstat(linkProfile)
	if err != nil || lfi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected .zprofile symlink to remain intact")
	}
	fi, err := os.Stat(realProfile)
	if err != nil || fi.Mode().Perm() != 0o644 {
		t.Fatalf("expected mode 0644 preserved, got %v err=%v", fi.Mode().Perm(), err)
	}

	// Verify GetUser strips :$PATH cleanly and RemoveEntry cleans up the block
	got, ok, err := store.GetUser("PATH")
	if err != nil || !ok || got != binDir {
		t.Fatalf("unexpected GetUser PATH: got=%q ok=%v err=%v", got, ok, err)
	}
	if _, err := mgr.RemoveEntry(binDir); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(realProfile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(after), "export PATH=") {
		t.Fatalf("expected PATH line removed after last entry removed, got:\n%s", string(after))
	}
}
