package desktop

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"berth/internal/safety"
)

type fakeFileInfo struct {
	name string
	mode fs.FileMode
}

func (f fakeFileInfo) Name() string       { return f.name }
func (f fakeFileInfo) Size() int64        { return 12 }
func (f fakeFileInfo) Mode() fs.FileMode  { return f.mode }
func (f fakeFileInfo) ModTime() time.Time { return time.Time{} }
func (f fakeFileInfo) IsDir() bool        { return f.mode.IsDir() }
func (f fakeFileInfo) Sys() any           { return nil }

type fakeMacEntry struct {
	kind   string // "file" | "symlink" | "dir"
	target string
	data   string
}

type fakeMacCLIFS struct {
	entries      map[string]fakeMacEntry
	writableDirs map[string]bool
	realPaths    map[string]string
	symlinkHook  func(oldname, newname string) error
	symlinkCalls int
	renameCalls  int
}

func newFakeMacCLIFS() *fakeMacCLIFS {
	return &fakeMacCLIFS{
		entries:      map[string]fakeMacEntry{},
		writableDirs: map[string]bool{},
		realPaths:    map[string]string{},
	}
}

func (f *fakeMacCLIFS) Lstat(p string) (os.FileInfo, error) {
	ent, ok := f.entries[filepath.Clean(p)]
	if !ok {
		return nil, &os.PathError{Op: "lstat", Path: p, Err: os.ErrNotExist}
	}
	var mode fs.FileMode = 0o755
	switch ent.kind {
	case "symlink":
		mode |= os.ModeSymlink
	case "dir":
		mode |= fs.ModeDir
	}
	return fakeFileInfo{name: filepath.Base(p), mode: mode}, nil
}

func (f *fakeMacCLIFS) Readlink(p string) (string, error) {
	ent, ok := f.entries[filepath.Clean(p)]
	if !ok {
		return "", &os.PathError{Op: "readlink", Path: p, Err: os.ErrNotExist}
	}
	if ent.kind != "symlink" {
		return "", &os.PathError{Op: "readlink", Path: p, Err: os.ErrInvalid}
	}
	return ent.target, nil
}

func (f *fakeMacCLIFS) EvalSymlinks(p string) (string, error) {
	c := filepath.Clean(p)
	if mapped, ok := f.realPaths[c]; ok {
		return mapped, nil
	}
	return c, nil
}

func (f *fakeMacCLIFS) Symlink(oldname, newname string) error {
	f.symlinkCalls++
	if f.symlinkHook != nil {
		if err := f.symlinkHook(oldname, newname); err != nil {
			return err
		}
	}
	c := filepath.Clean(newname)
	if _, exists := f.entries[c]; exists {
		return &os.PathError{Op: "symlink", Path: newname, Err: os.ErrExist}
	}
	f.entries[c] = fakeMacEntry{kind: "symlink", target: oldname}
	return nil
}

func (f *fakeMacCLIFS) Remove(p string) error {
	delete(f.entries, filepath.Clean(p))
	return nil
}

func (f *fakeMacCLIFS) MkdirAll(p string, _ os.FileMode) error {
	f.writableDirs[filepath.Clean(p)] = true
	return nil
}

func (f *fakeMacCLIFS) IsWritableDir(dir string) bool {
	return f.writableDirs[filepath.Clean(dir)]
}

func TestMacCLISymlinkInspectAndInstallRealRegularFilePreserved(t *testing.T) {
	dir := t.TempDir()
	cand := filepath.Join(dir, "berth")
	original := "#!/bin/sh\necho custom-cli\n"
	if err := os.WriteFile(cand, []byte(original), 0o755); err != nil {
		t.Fatal(err)
	}
	exe := filepath.Join(dir, "Berth.app", "Contents", "MacOS", "berth")

	status := inspectCLISymlinkAt(osMacCLIFS{}, exe, []string{cand})
	if !status.Supported || status.Installed || !status.Conflict || status.ConflictKind != "file" || status.ConflictPath != cand {
		t.Fatalf("expected file conflict status, got %+v", status)
	}

	dataDir := t.TempDir()
	resStatus, err := installCLISymlinkAt(context.Background(), osMacCLIFS{}, dataDir, exe, []string{cand}, safety.ConfirmToken{Confirmed: true})
	if err == nil || safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected ExitBlocked conflict error, got status=%+v err=%v", resStatus, err)
	}
	if !resStatus.Conflict || resStatus.ConflictPath != cand {
		t.Fatalf("expected conflict preserved in returned status, got %+v", resStatus)
	}

	after, rErr := os.ReadFile(cand)
	if rErr != nil || string(after) != original {
		t.Fatalf("existing command must remain untouched, got %q err=%v", string(after), rErr)
	}
}

func TestMacCLISymlinkConflictDetectionAndSafeInstall(t *testing.T) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}
	root := t.TempDir()
	exe := filepath.Join(root, "Applications", "Berth.app", "Contents", "MacOS", "berth")
	globalBin := filepath.Join(root, "usr", "local", "bin", "berth")
	userBin := filepath.Join(root, "Users", "dev", ".local", "bin", "berth")
	candidates := []string{globalBin, userBin}

	t.Run("foreign symlink blocks install even if fallback dir is empty", func(t *testing.T) {
		fsMock := newFakeMacCLIFS()
		fsMock.writableDirs[filepath.Dir(globalBin)] = true
		fsMock.writableDirs[filepath.Dir(userBin)] = true
		fsMock.entries[globalBin] = fakeMacEntry{kind: "symlink", target: "/opt/other/bin/berth"}

		st := inspectCLISymlinkAt(fsMock, exe, candidates)
		if !st.Conflict || st.ConflictKind != "symlink" || st.ConflictPath != globalBin || st.ConflictTarget != "/opt/other/bin/berth" {
			t.Fatalf("unexpected foreign symlink status: %+v", st)
		}

		_, err := installCLISymlinkAt(ctx, fsMock, t.TempDir(), exe, candidates, tok)
		if err == nil || safety.ExitCodeOf(err) != safety.ExitBlocked {
			t.Fatalf("expected ExitBlocked, got %v", err)
		}
		if fsMock.symlinkCalls != 0 {
			t.Fatalf("expected zero symlink writes on conflict, got %d", fsMock.symlinkCalls)
		}
		if ent := fsMock.entries[globalBin]; ent.target != "/opt/other/bin/berth" {
			t.Fatalf("foreign symlink was modified: %+v", ent)
		}
		if _, exists := fsMock.entries[userBin]; exists {
			t.Fatalf("must not silently create shadowed symlink at fallback candidate %s", userBin)
		}
	})

	t.Run("directory at candidate blocks install", func(t *testing.T) {
		fsMock := newFakeMacCLIFS()
		fsMock.writableDirs[filepath.Dir(globalBin)] = true
		fsMock.entries[globalBin] = fakeMacEntry{kind: "dir"}

		st := inspectCLISymlinkAt(fsMock, exe, candidates)
		if !st.Conflict || st.ConflictKind != "dir" {
			t.Fatalf("expected dir conflict, got %+v", st)
		}
		if _, err := installCLISymlinkAt(ctx, fsMock, t.TempDir(), exe, candidates, tok); safety.ExitCodeOf(err) != safety.ExitBlocked {
			t.Fatalf("expected ExitBlocked, got %v", err)
		}
	})

	t.Run("already valid symlink is idempotent", func(t *testing.T) {
		fsMock := newFakeMacCLIFS()
		fsMock.entries[userBin] = fakeMacEntry{kind: "symlink", target: exe}

		st, err := installCLISymlinkAt(ctx, fsMock, t.TempDir(), exe, candidates, tok)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !st.Installed || st.Conflict || st.Path != userBin {
			t.Fatalf("expected Installed=true Conflict=false Path=%s, got %+v", userBin, st)
		}
		if fsMock.symlinkCalls != 0 {
			t.Fatalf("expected idempotent return without recreating symlink, got %d writes", fsMock.symlinkCalls)
		}
	})

	t.Run("fresh install succeeds and TOCTOU EEXIST blocks overwrite", func(t *testing.T) {
		fsMock := newFakeMacCLIFS()
		fsMock.writableDirs[filepath.Dir(userBin)] = true

		st, err := installCLISymlinkAt(ctx, fsMock, t.TempDir(), exe, candidates, tok)
		if err != nil {
			t.Fatalf("expected clean install success, got %v", err)
		}
		if !st.Installed || st.Conflict || st.Path != userBin {
			t.Fatalf("unexpected installed status: %+v", st)
		}

		// Simulate TOCTOU race: another process creates a regular file at userBin right before Symlink runs.
		raceFS := newFakeMacCLIFS()
		raceFS.writableDirs[filepath.Dir(userBin)] = true
		raceFS.symlinkHook = func(_old, newname string) error {
			raceFS.entries[filepath.Clean(newname)] = fakeMacEntry{kind: "file", data: "concurrent-file"}
			return &os.PathError{Op: "symlink", Path: newname, Err: os.ErrExist}
		}
		raceSt, rErr := installCLISymlinkAt(ctx, raceFS, t.TempDir(), exe, candidates, tok)
		if rErr == nil || safety.ExitCodeOf(rErr) != safety.ExitBlocked {
			t.Fatalf("expected ExitBlocked on EEXIST race, got %v", rErr)
		}
		if !raceSt.Conflict || raceSt.ConflictKind != "file" || !strings.Contains(rErr.Error(), userBin) {
			t.Fatalf("expected conflict details after EEXIST, got status=%+v err=%v", raceSt, rErr)
		}
		if raceFS.entries[filepath.Clean(userBin)].data != "concurrent-file" {
			t.Fatalf("concurrent file was overwritten!")
		}
	})
}
