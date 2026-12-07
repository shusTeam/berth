//go:build berth_sandbox && !windows

package sandbox

import (
	"syscall"

	"berth/internal/safety"
)

func watchLockFixtureStop(_ func()) (func(), error) {
	return func() {}, nil
}

func SignalLockFixture(id safety.ProcessIdentity) error {
	if !IsLockFixture(id.PID) {
		return safety.NewBlockedError("sandbox_process_blocked", "进程已不属于沙箱夹具")
	}
	return syscall.Kill(int(id.PID), syscall.SIGTERM)
}
