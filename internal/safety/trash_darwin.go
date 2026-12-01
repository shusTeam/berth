//go:build !windows

package safety

import (
	"fmt"
	"os"
	"path/filepath"
	"time"
)

func platformMoveToTrash(absPath string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	trashDir := filepath.Join(home, ".Trash")
	if err := os.MkdirAll(trashDir, 0o700); err != nil {
		return err
	}
	base := filepath.Base(absPath)
	dst := filepath.Join(trashDir, base)
	if _, err := os.Lstat(dst); err == nil {
		rnd, _ := RandomHex(4)
		dst = filepath.Join(trashDir, fmt.Sprintf("%s-%s-%s", base, time.Now().Format("150405"), rnd))
	}
	if err := os.Rename(absPath, dst); err != nil {
		return fmt.Errorf("移入废纸篓失败 (%s -> %s): %w", absPath, dst, err)
	}
	return nil
}

// isTransientSharingError 非 Windows 平台占用极少见，一律按不可重试处理。
func isTransientSharingError(err error) bool {
	return false
}
