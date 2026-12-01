//go:build !windows

package safety

import (
	"os"
	"path/filepath"
	"syscall"
)

type FileLock struct {
	file *os.File
}

func AcquireLock(dataDir string) (*FileLock, error) {
	stateDir := filepath.Join(dataDir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(stateDir, "operation.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, NewBlockedError("operation_locked", "另一个 Berth 或 agent 操作正在修改环境状态，本次未执行")
	}
	return &FileLock{file: f}, nil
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
