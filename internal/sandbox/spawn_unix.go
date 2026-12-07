//go:build berth_sandbox && !windows

package sandbox

import (
	"os/exec"
	"syscall"
)

func startFixtureProcess(exe, cwd string, port int, lockPath string) (int, error) {
	cmd := exec.Command(exe, fixtureServeArgs(port, lockPath)...)
	cmd.Dir = cwd
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	return pid, nil
}
