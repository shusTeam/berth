//go:build windows

package safety

import (
	"os"
	"os/exec"
	"strconv"
	"syscall"
)

var (
	kernel32DLL      = syscall.NewLazyDLL("kernel32.dll")
	procGenCtrlEvent = kernel32DLL.NewProc("GenerateConsoleCtrlEvent")
)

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
