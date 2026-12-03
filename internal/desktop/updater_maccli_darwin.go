//go:build darwin

package desktop

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"berth/internal/i18n"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func darwinCLIPaths() (string, []string) {
	exe, err := os.Executable()
	if err != nil {
		return "", nil
	}
	var candidates []string
	candidates = append(candidates, "/usr/local/bin/berth")
	if home, hErr := os.UserHomeDir(); hErr == nil && home != "" {
		candidates = append(candidates, filepath.Join(home, ".local", "bin", "berth"))
	}
	return exe, candidates
}

func inspectMacCLISymlink() MacCLISymlinkStatus {
	exe, candidates := darwinCLIPaths()
	status := MacCLISymlinkStatus{Supported: true, Target: exe}
	if len(candidates) > 0 {
		status.Candidate = candidates[0]
	}
	exeReal, _ := filepath.EvalSymlinks(exe)
	for _, cand := range candidates {
		dest, err := os.Readlink(cand)
		if err != nil {
			continue
		}
		if !filepath.IsAbs(dest) {
			dest = filepath.Join(filepath.Dir(cand), dest)
		}
		destReal, _ := filepath.EvalSymlinks(dest)
		if filepath.Clean(dest) == filepath.Clean(exe) || (exeReal != "" && destReal == exeReal) {
			status.Installed = true
			status.Path = cand
			return status
		}
	}
	// Suggest first writable candidate
	for _, cand := range candidates {
		dir := filepath.Dir(cand)
		if isWritableCLIDir(dir) || (strings.Contains(cand, ".local") && dir != "") {
			status.Candidate = cand
			break
		}
	}
	return status
}

func isWritableCLIDir(dir string) bool {
	tmp, err := os.MkdirTemp(dir, ".berth-cli-*")
	if err != nil {
		return false
	}
	_ = os.RemoveAll(tmp)
	return true
}

func (s *Service) InstallMacCLISymlink(confirmed bool) (MacCLISymlinkStatus, error) {
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if err := safety.RequireConfirmed(tok, "安装 macOS berth 命令行软链"); err != nil {
		return inspectMacCLISymlink(), err
	}
	exe, candidates := darwinCLIPaths()
	if exe == "" {
		return inspectMacCLISymlink(), safety.NewInvalidError(i18n.T("updater.err.cli_dir_unwritable"))
	}

	var chosen string
	for _, cand := range candidates {
		dir := filepath.Dir(cand)
		if strings.Contains(cand, ".local") {
			_ = os.MkdirAll(dir, 0o755)
		}
		if isWritableCLIDir(dir) {
			chosen = cand
			break
		}
	}
	if chosen == "" {
		return inspectMacCLISymlink(), safety.NewBlockedError("cli_dir_unwritable", i18n.T("updater.err.cli_dir_unwritable"))
	}

	ctx := context.Background()
	_, err := safety.RunJournaled(ctx, s.engine.DataDir, "安装 berth 命令行软链", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "mac_cli_symlink",
		Target:  chosen,
		Summary: chosen + " -> " + exe,
		Apply: func(context.Context) error {
			tmp := chosen + ".berth-tmp"
			_ = os.Remove(tmp)
			if err := os.Symlink(exe, tmp); err != nil {
				return err
			}
			return os.Rename(tmp, chosen)
		},
	}})
	return inspectMacCLISymlink(), err
}
