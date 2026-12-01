package safety

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

var (
	trashOverrideMu  sync.RWMutex
	trashOverrideDir string
)

const (
	trashSharingRetries = 20
	trashSharingBackoff = 150 * time.Millisecond
)

func SetTestTrashSink(dir string) {
	trashOverrideMu.Lock()
	defer trashOverrideMu.Unlock()
	trashOverrideDir = dir
}

func MoveToTrash(path string, tok ConfirmToken) error {
	if err := RequireConfirmed(tok, "移入回收站/废纸篓"); err != nil {
		return err
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	if _, err := os.Lstat(abs); err != nil {
		return fmt.Errorf("待移入回收站的路径不存在 (%s): %w", abs, err)
	}

	trashOverrideMu.RLock()
	override := trashOverrideDir
	trashOverrideMu.RUnlock()
	if override != "" {
		if err := os.MkdirAll(override, 0o700); err != nil {
			return err
		}
		rnd, _ := RandomHex(4)
		dst := filepath.Join(override, fmt.Sprintf("%s-%d-%s", filepath.Base(abs), time.Now().UnixNano(), rnd))
		// Windows 上 Go 打开文件不带 FILE_SHARE_DELETE，扫描器、杀毒软件或刚退出的
		// git 子进程在目录树内短暂持有的句柄会让 rename 以占用失败；这些句柄都是
		// 瞬时的，做有限次退避重试，避免把可恢复的瞬时占用误判为删除失败。
		var lastErr error
		for attempt := 0; attempt < trashSharingRetries; attempt++ {
			if err := os.Rename(abs, dst); err != nil {
				lastErr = err
				if !isTransientSharingError(err) {
					break
				}
				time.Sleep(trashSharingBackoff)
				continue
			}
			return nil
		}
		return fmt.Errorf("移入测试回收站失败: %w", lastErr)
	}

	var lastErr error
	for attempt := 0; attempt < trashSharingRetries; attempt++ {
		if err := platformMoveToTrash(abs); err != nil {
			lastErr = err
			if !isTransientSharingError(err) {
				break
			}
			time.Sleep(trashSharingBackoff)
			continue
		}
		lastErr = nil
		break
	}
	if lastErr != nil {
		return lastErr
	}
	if _, err := os.Lstat(abs); !os.IsNotExist(err) {
		return fmt.Errorf("回收站操作返回后原路径仍存在 (%s)", abs)
	}
	return nil
}
