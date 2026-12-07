package safety

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/process"
)

var ErrProcessExited = errors.New("进程已退出")

type ProcessKillGuard func(pid int32) error

var processKillGuardState struct {
	sync.RWMutex
	guard ProcessKillGuard
}

func SetProcessKillGuard(guard ProcessKillGuard) {
	processKillGuardState.Lock()
	defer processKillGuardState.Unlock()
	processKillGuardState.guard = guard
}

func checkProcessKillGuard(pid int32) error {
	processKillGuardState.RLock()
	guard := processKillGuardState.guard
	processKillGuardState.RUnlock()
	if guard == nil {
		return nil
	}
	return guard(pid)
}

type ProcessIdentity struct {
	PID        int32  `json:"pid"`
	CreateTime int64  `json:"create_time"`
	Exe        string `json:"exe"`
	Name       string `json:"name,omitempty"`
}

func CaptureProcessIdentity(ctx context.Context, pid int32) (ProcessIdentity, error) {
	if pid <= 0 {
		return ProcessIdentity{}, NewInvalidError("无效的 PID")
	}
	p, err := process.NewProcessWithContext(ctx, pid)
	if err != nil {
		return ProcessIdentity{}, ErrProcessExited
	}
	ct, err := p.CreateTimeWithContext(ctx)
	if err != nil {
		return ProcessIdentity{}, ErrProcessExited
	}
	exe, _ := p.ExeWithContext(ctx)
	name, _ := p.NameWithContext(ctx)
	return ProcessIdentity{
		PID:        pid,
		CreateTime: ct,
		Exe:        normalizeExePath(exe),
		Name:       name,
	}, nil
}

func VerifyProcessIdentity(ctx context.Context, expected ProcessIdentity) error {
	if expected.PID <= 0 {
		return NewInvalidError("缺少有效的进程 PID")
	}
	p, err := process.NewProcessWithContext(ctx, expected.PID)
	if err != nil {
		return ErrProcessExited
	}
	running, err := p.IsRunningWithContext(ctx)
	if err != nil || !running {
		return ErrProcessExited
	}
	ct, err := p.CreateTimeWithContext(ctx)
	if err != nil {
		return ErrProcessExited
	}
	diff := ct - expected.CreateTime
	if diff < 0 {
		diff = -diff
	}
	if expected.CreateTime > 0 && diff > 50 {
		return NewBlockedError("pid_reused", fmt.Sprintf("PID %d 的创建时间已变化（期望 %d，实际 %d），疑似 PID 复用，已拒绝停止", expected.PID, expected.CreateTime, ct))
	}
	if expected.Exe != "" {
		actualExe, exeErr := p.ExeWithContext(ctx)
		if exeErr == nil && actualExe != "" && normalizeExePath(actualExe) != normalizeExePath(expected.Exe) {
			return NewBlockedError("pid_reused", fmt.Sprintf("PID %d 的可执行文件已变化（%s -> %s），已拒绝停止", expected.PID, expected.Exe, actualExe))
		}
	}
	return nil
}

// ProcessIdentityMatches requires both creation time and executable evidence.
func ProcessIdentityMatches(ctx context.Context, expected ProcessIdentity) bool {
	if expected.CreateTime <= 0 || !filepath.IsAbs(expected.Exe) {
		return false
	}
	expectedExe := normalizeExePath(expected.Exe)
	if expectedExe == "" {
		return false
	}
	actual, err := CaptureProcessIdentity(ctx, expected.PID)
	return err == nil && actual.CreateTime == expected.CreateTime && actual.Exe == expectedExe
}

// StopVerifiedProcessGracefully asks a process to exit and waits briefly.
// This operation never escalates to a forced stop.
func StopVerifiedProcessGracefully(ctx context.Context, id ProcessIdentity, tok ConfirmToken, signal func(ProcessIdentity) error) error {
	if err := RequireConfirmed(tok, "停止文件锁持有进程"); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := checkProcessKillGuard(id.PID); err != nil {
		return err
	}
	critical, err := IsCriticalProcess(id.PID)
	if err != nil {
		return err
	}
	if critical {
		return NewBlockedError("blocked_critical", "操作系统将该进程标记为关键进程")
	}
	if !ProcessIdentityMatches(ctx, id) {
		return NewBlockedError("identity_unverified", "进程创建时间或可执行文件无法核验")
	}
	if signal == nil {
		signal = func(id ProcessIdentity) error { return sendGracefulStopSingle(id.PID) }
	}
	stopErr := signal(id)
	wait, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		if err := VerifyProcessIdentity(ctx, id); err != nil {
			if errors.Is(err, ErrProcessExited) {
				return nil
			}
			return err
		}
		select {
		case <-wait.Done():
			return errors.Join(wait.Err(), stopErr)
		case <-ticker.C:
		}
	}
}

func StopVerifiedProcess(ctx context.Context, id ProcessIdentity, graceSeconds int, tok ConfirmToken) error {
	if err := RequireConfirmed(tok, fmt.Sprintf("停止进程 %s(%d)", id.Name, id.PID)); err != nil {
		return err
	}
	if err := checkProcessKillGuard(id.PID); err != nil {
		return err
	}
	if err := VerifyProcessIdentity(ctx, id); err != nil {
		if errors.Is(err, ErrProcessExited) {
			return nil
		}
		return err
	}
	if graceSeconds <= 0 {
		graceSeconds = 8
	}
	_ = sendGracefulStopSingle(id.PID)

	deadline := time.Now().Add(time.Duration(graceSeconds) * time.Second)
	for time.Now().Before(deadline) {
		if err := VerifyProcessIdentity(ctx, id); err != nil {
			if errors.Is(err, ErrProcessExited) {
				return nil
			}
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(150 * time.Millisecond):
		}
	}

	if err := VerifyProcessIdentity(ctx, id); err != nil {
		if errors.Is(err, ErrProcessExited) {
			return nil
		}
		return err
	}
	if err := sendForceStopSingle(id.PID); err != nil {
		return err
	}
	waitEnd := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitEnd) {
		if errors.Is(VerifyProcessIdentity(ctx, id), ErrProcessExited) {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !errors.Is(VerifyProcessIdentity(ctx, id), ErrProcessExited) {
		return fmt.Errorf("进程 %d 在强制终止后仍存活", id.PID)
	}
	return nil
}

func normalizeExePath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	clean := filepath.Clean(p)
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}
