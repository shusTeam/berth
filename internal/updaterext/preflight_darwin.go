//go:build darwin

package updaterext

import (
	"os"
	"path/filepath"
	"strings"

	"berth/internal/i18n"
)

func darwinBundleTarget(exe string) string {
	cleaned := filepath.Clean(exe)
	parts := strings.Split(cleaned, string(os.PathSeparator))
	for i, part := range parts {
		if strings.HasSuffix(part, ".app") {
			if strings.HasPrefix(cleaned, string(os.PathSeparator)) {
				return string(os.PathSeparator) + filepath.Join(parts[1:i+1]...)
			}
			return filepath.Join(parts[:i+1]...)
		}
	}
	return cleaned
}

func preflightForExe(exe, releaseURL string) PreflightResult {
	return preflightDarwinPath(exe, releaseURL, isDirWritable)
}

func preflightDarwinPath(exe, releaseURL string, writableCheck func(string) bool) PreflightResult {
	cleaned := filepath.Clean(exe)
	if strings.Contains(cleaned, "/AppTranslocation/") {
		return PreflightResult{
			CanUpdate:  false,
			ReasonCode: "darwin_translocated",
			Message:    i18n.T("updater.preflight.darwin_translocated"),
			InstallDir: filepath.Dir(cleaned),
			TargetPath: cleaned,
			ReleaseURL: releaseURL,
		}
	}
	if strings.HasPrefix(cleaned, "/Volumes/") {
		return PreflightResult{
			CanUpdate:  false,
			ReasonCode: "darwin_readonly_volume",
			Message:    i18n.T("updater.preflight.darwin_readonly_volume"),
			InstallDir: filepath.Dir(cleaned),
			TargetPath: cleaned,
			ReleaseURL: releaseURL,
		}
	}
	target := darwinBundleTarget(cleaned)
	if filepath.Ext(target) != ".app" {
		return PreflightResult{
			CanUpdate:  false,
			ReasonCode: "darwin_not_bundle",
			Message:    i18n.T("updater.preflight.darwin_not_bundle"),
			InstallDir: filepath.Dir(cleaned),
			TargetPath: cleaned,
			ReleaseURL: releaseURL,
		}
	}
	parent := filepath.Dir(target)
	if !writableCheck(parent) {
		return PreflightResult{
			CanUpdate:  false,
			ReasonCode: "not_writable",
			Message:    i18n.T("updater.preflight.not_writable", parent),
			InstallDir: parent,
			TargetPath: target,
			ReleaseURL: releaseURL,
		}
	}
	return PreflightResult{
		CanUpdate:  true,
		ReasonCode: "ok",
		Message:    i18n.T("updater.preflight.ok"),
		InstallDir: parent,
		TargetPath: target,
		ReleaseURL: releaseURL,
	}
}
