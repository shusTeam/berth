//go:build !darwin && !windows

package updaterext

import "path/filepath"

func preflightForExe(exe, releaseURL string) PreflightResult {
	return defaultWritablePreflight(filepath.Clean(exe), releaseURL)
}
