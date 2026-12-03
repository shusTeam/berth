package updaterext

import (
	"os"
	"path/filepath"

	"berth/internal/buildinfo"
	"berth/internal/i18n"
)

// PreflightResult describes whether the running executable can safely perform
// an in-app self-update at its current filesystem location.
type PreflightResult struct {
	CanUpdate  bool   `json:"can_update"`
	ReasonCode string `json:"reason_code,omitempty"`
	Message    string `json:"message,omitempty"`
	InstallDir string `json:"install_dir,omitempty"`
	TargetPath string `json:"target_path,omitempty"`
	ReleaseURL string `json:"release_url,omitempty"`
}

// Preflight inspects the executable location and permissions before updates run.
func Preflight(sandbox bool) PreflightResult {
	releaseURL := buildinfo.RepositoryURL + "/releases"
	if sandbox {
		return PreflightResult{
			CanUpdate:  false,
			ReasonCode: "sandbox",
			Message:    i18n.T("updater.preflight.sandbox"),
			ReleaseURL: releaseURL,
		}
	}
	exe, err := os.Executable()
	if err != nil {
		return PreflightResult{
			CanUpdate:  false,
			ReasonCode: "exe_unresolved",
			Message:    err.Error(),
			ReleaseURL: releaseURL,
		}
	}
	return preflightForExe(exe, releaseURL)
}

func isDirWritable(dir string) bool {
	tmp, err := os.MkdirTemp(dir, ".berth-preflight-*")
	if err != nil {
		return false
	}
	_ = os.RemoveAll(tmp)
	return true
}

func defaultWritablePreflight(targetPath, releaseURL string) PreflightResult {
	parent := filepath.Dir(targetPath)
	if !isDirWritable(parent) {
		return PreflightResult{
			CanUpdate:  false,
			ReasonCode: "not_writable",
			Message:    i18n.T("updater.preflight.not_writable", parent),
			InstallDir: parent,
			TargetPath: targetPath,
			ReleaseURL: releaseURL,
		}
	}
	return PreflightResult{
		CanUpdate:  true,
		ReasonCode: "ok",
		Message:    i18n.T("updater.preflight.ok"),
		InstallDir: parent,
		TargetPath: targetPath,
		ReleaseURL: releaseURL,
	}
}
