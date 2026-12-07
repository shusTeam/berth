//go:build !windows

package extplugin

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

func resolveRealPath(path string) (string, error) {
	return filepath.EvalSymlinks(path)
}

func prepareSidecarCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}
}

func terminateSidecarCmd(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid := cmd.Process.Pid
	if pid > 0 {
		_ = syscall.Kill(-pid, syscall.SIGTERM)
		time.Sleep(80 * time.Millisecond)
		if err := syscall.Kill(-pid, syscall.SIGKILL); err == nil {
			return nil
		}
	}
	if err := cmd.Process.Kill(); err != nil {
		return fmt.Errorf("kill sidecar pid %d: %w", pid, err)
	}
	return nil
}
