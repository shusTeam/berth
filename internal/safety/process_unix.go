//go:build !windows

package safety

import "syscall"

func sendGracefulStopSingle(pid int32) error {
	if err := checkProcessKillGuard(pid); err != nil {
		return err
	}
	return syscall.Kill(int(pid), syscall.SIGTERM)
}

func sendForceStopSingle(pid int32) error {
	if err := checkProcessKillGuard(pid); err != nil {
		return err
	}
	return syscall.Kill(int(pid), syscall.SIGKILL)
}

func KillProcessTree(pid int) error {
	if pid <= 0 {
		return nil
	}
	if err := checkProcessKillGuard(int32(pid)); err != nil {
		return err
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	return syscall.Kill(pid, syscall.SIGKILL)
}
