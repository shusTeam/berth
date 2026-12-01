//go:build !windows

package sshbroker

import (
	"os"
	"path/filepath"
)

func tightenPrivateKeyPerms(path string) error {
	_ = os.Chmod(filepath.Dir(path), 0o700)
	return os.Chmod(path, 0o600)
}
