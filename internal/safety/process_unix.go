//go:build !windows

package safety

import (
	"os"
	"syscall"

	"github.com/shirou/gopsutil/v4/process"
)

func IsCriticalProcess(pid int32) (bool, error) {
	if pid <= 4 || pid == int32(os.Getpid()) {
		return true, nil
	}
	p, err := process.NewProcess(pid)
	if err != nil {
		return false, err
	}
	uids, err := p.Uids()
	if err != nil {
		return false, err
	}
	if len(uids) == 0 {
		return false, NewBlockedError("criticality_unverified", "无法读取进程所有者")
	}
	return uids[0] == 0, nil
}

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
