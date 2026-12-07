//go:build !windows

package safety

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

type FileLock struct {
	file *os.File
}

func acquireFlockFile(dataDir, filename, reason, msg string) (*FileLock, error) {
	stateDir := filepath.Join(dataDir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(stateDir, filename)
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, NewBlockedError(reason, msg)
	}
	return &FileLock{file: f}, nil
}

func AcquireLock(dataDir string) (*FileLock, error) {
	return acquireFlockFile(dataDir, "operation.lock", "operation_locked", "另一个 Berth 或 agent 操作正在修改环境状态，本次未执行")
}

// AcquireInstanceLock acquires the non-blocking exclusive daemon lock for <DataDir>/state/instance.lock.
func AcquireInstanceLock(dataDir string) (*FileLock, error) {
	lock, err := acquireFlockFile(dataDir, "instance.lock", "instance_locked", "另一个 Berth 实例正在运行")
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
	_ = syscall.Flock(int(l.file.Fd()), syscall.LOCK_UN)
	err := l.file.Close()
	l.file = nil
	return err
}
