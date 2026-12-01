//go:build berth_sandbox && windows

package sandbox

import (
	"os/exec"
	"strconv"
	"syscall"
)

func startFixtureProcess(exe, cwd string, port int) (int, error) {
	cmd := exec.Command(exe, "__fixture-serve", strconv.Itoa(port))
	cmd.Dir = cwd
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP | 0x00000008,
		HideWindow:    true,
	}
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	return pid, nil
}
