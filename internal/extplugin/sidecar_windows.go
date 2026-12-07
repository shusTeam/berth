//go:build windows

package extplugin

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modKernel32                  = syscall.NewLazyDLL("kernel32.dll")
	procGetFinalPathNameByHandle = modKernel32.NewProc("GetFinalPathNameByHandleW")
)

func prepareSidecarCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP,
	}
}

func terminateSidecarCmd(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid := cmd.Process.Pid
	if pid > 0 {
		// 先尝试整棵进程树强杀，确保 Python / 子 CLI（如 codex）无残留僵尸进程。
		killCmd := exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(pid))
		killCmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		if err := killCmd.Run(); err == nil {
			return nil
		}
	}
	if err := cmd.Process.Kill(); err != nil {
		return fmt.Errorf("kill sidecar pid %d: %w", pid, err)
	}
	return nil
}

// resolveRealPath 解析 Windows 下包含 symlink、NTFS junction、挂载点与短路径的最终真实物理路径。
func resolveRealPath(path string) (string, error) {
	utf16Path, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	const fileFlagBackupSemantics = 0x02000000
	handle, err := syscall.CreateFile(
		utf16Path,
		0,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE,
		nil,
		syscall.OPEN_EXISTING,
		fileFlagBackupSemantics,
		0,
	)
	if err != nil {
		return filepath.EvalSymlinks(path)
	}
	defer syscall.CloseHandle(handle)

	buf := make([]uint16, 1024)
	n, _, callErr := procGetFinalPathNameByHandle.Call(
		uintptr(handle),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		0,
	)
	if n == 0 {
		if callErr != nil && callErr != syscall.Errno(0) {
			return filepath.EvalSymlinks(path)
		}
		return filepath.EvalSymlinks(path)
	}
	if n >= uintptr(len(buf)) {
		buf = make([]uint16, n+1)
		n, _, _ = procGetFinalPathNameByHandle.Call(
			uintptr(handle),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(len(buf)),
			0,
		)
	}
	resolved := syscall.UTF16ToString(buf[:n])
	if strings.HasPrefix(resolved, `\\?\UNC\`) {
		resolved = `\\` + strings.TrimPrefix(resolved, `\\?\UNC\`)
	} else {
		resolved = strings.TrimPrefix(resolved, `\\?\`)
	}
	return filepath.Clean(resolved), nil
}
