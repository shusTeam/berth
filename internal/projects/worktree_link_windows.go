//go:build windows

package projects

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"berth/internal/safety"
)

// createDirLink 在 Windows 上优先建立同盘目录联接（Junction），无需管理员权限。
func createDirLink(ctx context.Context, linkPath, targetPath string) error {
	if err := os.MkdirAll(filepath.Dir(linkPath), 0o755); err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, "cmd", "/c", "mklink", "/J", linkPath, targetPath)
	safety.HideChildWindow(cmd)
	return cmd.Run()
}

// isDirLink 判断路径是否为符号链接或 Windows 目录联接（Reparse Point）。
func isDirLink(path string) bool {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return false
	}
	attrs, err := syscall.GetFileAttributes(p)
	if err != nil || attrs == syscall.INVALID_FILE_ATTRIBUTES {
		return false
	}
	return attrs&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

// removeDirLink 只移除联接/符号链接本身，绝不删除目标目录里的内容。
func removeDirLink(path string) error {
	return os.Remove(path)
}
