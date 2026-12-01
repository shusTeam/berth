//go:build berth_sandbox && !windows

package sandbox

import (
	"os/exec"
	"strconv"
	"syscall"
)

func startFixtureProcess(exe, cwd string, port int) (int, error) {
	cmd := exec.Command(exe, "__fixture-serve", strconv.Itoa(port))
	cmd.Dir = cwd
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	return pid, nil
}
