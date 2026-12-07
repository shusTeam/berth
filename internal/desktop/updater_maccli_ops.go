package desktop

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"berth/internal/i18n"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type macCLIFS interface {
	Lstat(path string) (os.FileInfo, error)
	Readlink(path string) (string, error)
	EvalSymlinks(path string) (string, error)
	Symlink(oldname, newname string) error
	Remove(path string) error
	MkdirAll(path string, perm os.FileMode) error
	IsWritableDir(dir string) bool
}

type osMacCLIFS struct{}

func (osMacCLIFS) Lstat(path string) (os.FileInfo, error) { return os.Lstat(path) }
func (osMacCLIFS) Readlink(path string) (string, error)   { return os.Readlink(path) }
func (osMacCLIFS) EvalSymlinks(path string) (string, error) {
	return filepath.EvalSymlinks(path)
}
func (osMacCLIFS) Symlink(oldname, newname string) error { return os.Symlink(oldname, newname) }
func (osMacCLIFS) Remove(path string) error              { return os.Remove(path) }
func (osMacCLIFS) MkdirAll(path string, perm os.FileMode) error {
	return os.MkdirAll(path, perm)
}
func (osMacCLIFS) IsWritableDir(dir string) bool {
	tmp, err := os.MkdirTemp(dir, ".berth-cli-*")
	if err != nil {
		return false
	}
	_ = os.RemoveAll(tmp)
	return true
}

func resolveSymlinkDest(cand, dest string) string {
	if !filepath.IsAbs(dest) {
		dest = filepath.Join(filepath.Dir(cand), dest)
	}
	return filepath.Clean(dest)
}

func cliTargetMatchesExe(fs macCLIFS, cand, exe, exeReal string) (string, bool) {
	dest, err := fs.Readlink(cand)
	if err != nil {
		return "", false
	}
	resolved := resolveSymlinkDest(cand, dest)
	if filepath.Clean(resolved) == filepath.Clean(exe) {
		return dest, true
	}
	if exeReal != "" {
		destReal, rErr := fs.EvalSymlinks(resolved)
		if rErr == nil && destReal != "" && filepath.Clean(destReal) == filepath.Clean(exeReal) {
			return dest, true
		}
	}
	return dest, false
}

func inspectCLISymlinkAt(fs macCLIFS, exe string, candidates []string) MacCLISymlinkStatus {
	status := MacCLISymlinkStatus{Supported: true, Target: exe}
	if len(candidates) > 0 {
		status.Candidate = candidates[0]
	}
	exeReal, _ := fs.EvalSymlinks(exe)

	// 1. Prefer finding an existing symlink pointing to the running executable.
	for _, cand := range candidates {
		info, err := fs.Lstat(cand)
		if err != nil || info.Mode()&os.ModeSymlink == 0 {
			continue
		}
		if _, ok := cliTargetMatchesExe(fs, cand, exe, exeReal); ok {
			status.Installed = true
			status.Path = cand
			status.Candidate = cand
			return status
		}
	}

	// 2. Detect any occupied path (regular file, foreign symlink, or directory) before suggesting install.
	for _, cand := range candidates {
		info, err := fs.Lstat(cand)
		if err != nil {
			continue
		}
		status.Conflict = true
		status.ConflictPath = cand
		status.Candidate = cand
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			status.ConflictKind = "symlink"
			if dest, rErr := fs.Readlink(cand); rErr == nil {
				status.ConflictTarget = dest
			}
		case info.IsDir():
			status.ConflictKind = "dir"
		default:
			status.ConflictKind = "file"
		}
		return status
	}

	// 3. Suggest first writable candidate.
	for _, cand := range candidates {
		dir := filepath.Dir(cand)
		if fs.IsWritableDir(dir) || (strings.Contains(cand, ".local") && dir != "") {
			status.Candidate = cand
			break
		}
	}
	return status
}

func cliConflictError(status MacCLISymlinkStatus) error {
	switch status.ConflictKind {
	case "symlink":
		target := status.ConflictTarget
		if target == "" {
			target = "unknown"
		}
		return safety.NewBlockedError("cli_target_conflict", i18n.T("updater.err.cli_target_conflict_symlink", status.ConflictPath, target))
	case "dir":
		return safety.NewBlockedError("cli_target_conflict", i18n.T("updater.err.cli_target_conflict_dir", status.ConflictPath))
	default:
		return safety.NewBlockedError("cli_target_conflict", i18n.T("updater.err.cli_target_conflict_file", status.ConflictPath))
	}
}

func installCLISymlinkAt(ctx context.Context, fs macCLIFS, dataDir, exe string, candidates []string, tok safety.ConfirmToken) (MacCLISymlinkStatus, error) {
	if err := safety.RequireConfirmed(tok, "安装 macOS berth 命令行软链"); err != nil {
		return inspectCLISymlinkAt(fs, exe, candidates), err
	}
	if exe == "" || len(candidates) == 0 {
		return inspectCLISymlinkAt(fs, exe, candidates), safety.NewInvalidError(i18n.T("updater.err.cli_dir_unwritable"))
	}

	status := inspectCLISymlinkAt(fs, exe, candidates)
	if status.Installed {
		return status, nil
	}
	if status.Conflict {
		return status, cliConflictError(status)
	}

	var chosen string
	for _, cand := range candidates {
		dir := filepath.Dir(cand)
		if strings.Contains(cand, ".local") {
			_ = fs.MkdirAll(dir, 0o755)
		}
		if fs.IsWritableDir(dir) {
			chosen = cand
			break
		}
	}
	if chosen == "" {
		return inspectCLISymlinkAt(fs, exe, candidates), safety.NewBlockedError("cli_dir_unwritable", i18n.T("updater.err.cli_dir_unwritable"))
	}

	created := false
	exeReal, _ := fs.EvalSymlinks(exe)
	_, err := safety.RunJournaled(ctx, dataDir, "安装 berth 命令行软链", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "mac_cli_symlink",
		Target:  chosen,
		Summary: chosen + " -> " + exe,
		Apply: func(context.Context) error {
			if _, stErr := fs.Lstat(chosen); stErr == nil {
				latest := inspectCLISymlinkAt(fs, exe, []string{chosen})
				if latest.Installed {
					return nil
				}
				if latest.Conflict {
					return cliConflictError(latest)
				}
				return safety.NewBlockedError("cli_target_conflict", i18n.T("updater.err.cli_target_conflict_file", chosen))
			} else if !errors.Is(stErr, os.ErrNotExist) {
				return stErr
			}
			// Use atomic symlink creation (EEXIST if path already exists); never os.Rename over an existing command.
			if sErr := fs.Symlink(exe, chosen); sErr != nil {
				if errors.Is(sErr, os.ErrExist) {
					latest := inspectCLISymlinkAt(fs, exe, []string{chosen})
					if latest.Installed {
						return nil
					}
					if latest.Conflict {
						return cliConflictError(latest)
					}
					return safety.NewBlockedError("cli_target_conflict", i18n.T("updater.err.cli_target_conflict_file", chosen))
				}
				return sErr
			}
			created = true
			return nil
		},
		Rollback: func(context.Context) error {
			if !created {
				return nil
			}
			info, lErr := fs.Lstat(chosen)
			if lErr != nil {
				if errors.Is(lErr, os.ErrNotExist) {
					return nil
				}
				return lErr
			}
			if info.Mode()&os.ModeSymlink == 0 {
				return nil
			}
			if _, ok := cliTargetMatchesExe(fs, chosen, exe, exeReal); !ok {
				return nil
			}
			return fs.Remove(chosen)
		},
	}})
	return inspectCLISymlinkAt(fs, exe, candidates), err
}
