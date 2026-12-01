//go:build !windows

package projects

import (
	"context"
	"os"
	"path/filepath"
)

func createDirLink(_ context.Context, linkPath, targetPath string) error {
	if err := os.MkdirAll(filepath.Dir(linkPath), 0o755); err != nil {
		return err
	}
	return os.Symlink(targetPath, linkPath)
}

func isDirLink(path string) bool {
	info, err := os.Lstat(path)
	if err != nil {
		return false
	}
	return info.Mode()&os.ModeSymlink != 0
}

func removeDirLink(path string) error {
	return os.Remove(path)
}
