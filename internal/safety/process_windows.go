//go:build windows

package safety

import (
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32DLL      = syscall.NewLazyDLL("kernel32.dll")
	procGenCtrlEvent = kernel32DLL.NewProc("GenerateConsoleCtrlEvent")
	procIsCritical   = kernel32DLL.NewProc("IsProcessCritical")
)

func IsCriticalProcess(pid int32) (bool, error) {
	if pid <= 4 || pid == int32(os.Getpid()) {
		return true, nil
	}
	if err := procIsCritical.Find(); err != nil {
		return false, err
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false, err
	}
	defer windows.CloseHandle(h)
	var critical uint32
	ok, _, err := procIsCritical.Call(uintptr(h), uintptr(unsafe.Pointer(&critical)))
	if ok == 0 {
		return false, err
	}
	return critical != 0, nil
}

func sendGracefulStopSingle(pid int32) error {
	if err := checkProcessKillGuard(pid); err != nil {
		return err
	}
	_, _, _ = procGenCtrlEvent.Call(uintptr(syscall.CTRL_BREAK_EVENT), uintptr(uint32(pid)))
	cmd := exec.Command("taskkill", "/PID", strconv.Itoa(int(pid)))
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Run()
}

func HideChildWindow(cmd *exec.Cmd) {
	if cmd != nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	}
}

func sendForceStopSingle(pid int32) error {
	if err := checkProcessKillGuard(pid); err != nil {
		return err
	}
	proc, err := os.FindProcess(int(pid))
	if err != nil {
		return err
	}
	return proc.Kill()
}

func KillProcessTree(pid int) error {
	if pid <= 0 {
		return nil
	}
	if err := checkProcessKillGuard(int32(pid)); err != nil {
		return err
	}
	cmd := exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(pid))
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if err := cmd.Run(); err != nil {
		if proc, fErr := os.FindProcess(pid); fErr == nil {
			return proc.Kill()
		}
		return err
	}
	return nil
}
