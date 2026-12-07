//go:build windows

package safety

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

const instanceLockOffset uint32 = 4096

type FileLock struct {
	file   *os.File
	offset uint32
}

func acquireRangeLock(dataDir, filename string, offset uint32, reason, msg string) (*FileLock, error) {
	stateDir := filepath.Join(dataDir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(stateDir, filename)
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	overlapped := windows.Overlapped{Offset: offset}
	err = windows.LockFileEx(
		windows.Handle(f.Fd()),
		windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY,
		0,
		1,
		0,
		&overlapped,
	)
	if err != nil {
		_ = f.Close()
		return nil, NewBlockedError(reason, msg)
	}
	return &FileLock{file: f, offset: offset}, nil
}

func AcquireLock(dataDir string) (*FileLock, error) {
	return acquireRangeLock(dataDir, "operation.lock", 0, "operation_locked", "另一个 Berth 或 agent 操作正在修改环境状态，本次未执行")
}

// AcquireInstanceLock acquires an exclusive byte-range lock on <DataDir>/state/instance.lock at offset 4096
// while keeping the PID header at offset 0 readable by peers.
func AcquireInstanceLock(dataDir string) (*FileLock, error) {
	lock, err := acquireRangeLock(dataDir, "instance.lock", instanceLockOffset, "instance_locked", "另一个 Berth 实例正在运行")
	if err != nil {
		return nil, err
	}
	_ = lock.file.Truncate(0)
	_, _ = lock.file.Seek(0, 0)
	_, _ = fmt.Fprintf(lock.file, "%d\n", os.Getpid())
	_ = lock.file.Sync()
	return lock, nil
}

func (l *FileLock) Release() error {
	if l == nil || l.file == nil {
		return nil
	}
	overlapped := windows.Overlapped{Offset: l.offset}
	_ = windows.UnlockFileEx(windows.Handle(l.file.Fd()), 0, 1, 0, &overlapped)
	err := l.file.Close()
	l.file = nil
	return err
}
