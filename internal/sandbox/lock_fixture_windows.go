//go:build berth_sandbox && windows

package sandbox

import (
	"fmt"
	"os"

	"berth/internal/safety"

	"golang.org/x/sys/windows"
)

func fixtureStopEventName(pid int32, createTime int64) *uint16 {
	return windows.StringToUTF16Ptr(fmt.Sprintf("Local\\Berth.Sandbox.LockFixture.%d.%d", pid, createTime))
}

func watchLockFixtureStop(stop func()) (func(), error) {
	pid := int32(os.Getpid())
	created, err := processCreateTimeMS(pid)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateEvent(nil, 1, 0, fixtureStopEventName(pid, created))
	if err != nil {
		return nil, err
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		if state, err := windows.WaitForSingleObject(h, windows.INFINITE); err == nil && state == windows.WAIT_OBJECT_0 {
			stop()
		}
	}()
	return func() {
		_ = windows.SetEvent(h)
		<-done
		_ = windows.CloseHandle(h)
	}, nil
}

func SignalLockFixture(id safety.ProcessIdentity) error {
	if !IsLockFixture(id.PID) {
		return safety.NewBlockedError("sandbox_process_blocked", "进程已不属于沙箱夹具")
	}
	h, err := windows.OpenEvent(windows.EVENT_MODIFY_STATE, false, fixtureStopEventName(id.PID, id.CreateTime))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	return windows.SetEvent(h)
}
