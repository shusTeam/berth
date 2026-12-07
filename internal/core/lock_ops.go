package core

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"time"

	"berth/internal/lockprobe"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type UnlockHolderOutcome struct {
	PID         int32  `json:"pid"`
	Status      string `json:"status"`
	Reason      string `json:"reason,omitempty"`
	OperationID string `json:"operation_id,omitempty"`
}

type UnlockFileHoldersResult struct {
	TargetPath string                `json:"target_path"`
	Outcomes   []UnlockHolderOutcome `json:"outcomes"`
}

func (e *Engine) InspectFileLocks(ctx context.Context, targetPath string, includeOSProbe bool, timeoutMs int) (lockprobe.LockInspectResult, error) {
	path, err := e.operationPath(targetPath, "")
	if err != nil {
		return lockprobe.LockInspectResult{}, err
	}
	return e.inspectFileLocks(ctx, path, includeOSProbe, timeoutMs)
}

func (e *Engine) inspectFileLocks(ctx context.Context, path string, includeOSProbe bool, timeoutMs int) (lockprobe.LockInspectResult, error) {
	start := time.Now()
	if int64(timeoutMs) > math.MaxInt64/int64(time.Millisecond) {
		return lockprobe.LockInspectResult{}, safety.NewInvalidError("文件锁探测超时超出范围")
	}
	procs, err := e.listProcesses(ctx)
	if err != nil {
		return lockprobe.LockInspectResult{}, err
	}
	hints := make([]lockprobe.ProcessHint, 0, len(procs))
	for _, proc := range procs {
		if err := ctx.Err(); err != nil {
			return lockprobe.LockInspectResult{}, err
		}
		if proc == nil || proc.Pid <= 0 {
			continue
		}
		cwd, _ := proc.CwdWithContext(ctx)
		exe, _ := proc.ExeWithContext(ctx)
		ct, _ := proc.CreateTimeWithContext(ctx)
		name := ""
		if exe != "" {
			name = filepath.Base(exe)
		}
		hints = append(hints, lockprobe.ProcessHint{PID: proc.Pid, CreateTime: ct, Name: name, ExePath: exe, Cwd: cwd})
	}
	if err := ctx.Err(); err != nil {
		return lockprobe.LockInspectResult{}, err
	}
	var result lockprobe.LockInspectResult
	if includeOSProbe {
		var timeout time.Duration
		if timeoutMs > 0 {
			timeout = time.Duration(timeoutMs) * time.Millisecond
		}
		result = lockprobe.InspectFileLocks(ctx, path, hints, timeout)
	} else {
		result = lockprobe.LockInspectResult{TargetPath: path, Tier: "fast_cwd", Holders: lockprobe.MatchDirectoryLocks(path, hints)}
	}
	for i := range result.Holders {
		if result.Holders[i].CreateTime > 0 && filepath.IsAbs(result.Holders[i].ExePath) {
			continue
		}
		if id, capErr := safety.CaptureProcessIdentity(ctx, result.Holders[i].PID); capErr == nil {
			if result.Holders[i].CreateTime == 0 {
				result.Holders[i].CreateTime = id.CreateTime
			}
			if result.Holders[i].ExePath == "" {
				result.Holders[i].ExePath = id.Exe
			}
			if result.Holders[i].Name == "" {
				result.Holders[i].Name = id.Name
			}
		}
	}
	result.ElapsedMs = time.Since(start).Milliseconds()
	return result, nil
}

func (e *Engine) UnlockFileHolders(ctx context.Context, targetPath string, holdersReq []safety.ProcessIdentity, confirm safety.ConfirmToken) (UnlockFileHoldersResult, error) {
	const operation = "停止文件锁持有进程"
	if err := safety.RequireConfirmed(confirm, operation); err != nil {
		return UnlockFileHoldersResult{}, err
	}
	if len(holdersReq) == 0 {
		return UnlockFileHoldersResult{}, safety.NewInvalidError("必须指定至少一个文件锁持有进程")
	}
	for _, holder := range holdersReq {
		if holder.PID <= 0 || holder.CreateTime <= 0 || !filepath.IsAbs(holder.Exe) {
			return UnlockFileHoldersResult{}, safety.NewInvalidError("文件锁持有进程必须包含有效的 PID、创建时间与可执行路径")
		}
	}
	path, err := e.operationPath(targetPath, "")
	if err != nil {
		return UnlockFileHoldersResult{}, err
	}
	result := UnlockFileHoldersResult{TargetPath: path, Outcomes: make([]UnlockHolderOutcome, 0, len(holdersReq))}
	inspection, err := e.inspectFileLocks(ctx, path, true, 0)
	if err != nil {
		return result, err
	}
	holderMap := make(map[int32]lockprobe.LockHolder, len(inspection.Holders))
	for _, holder := range inspection.Holders {
		holderMap[holder.PID] = holder
	}
	seen := make(map[int32]bool, len(holdersReq))
	for _, expected := range holdersReq {
		if seen[expected.PID] {
			continue
		}
		seen[expected.PID] = true
		result.Outcomes = append(result.Outcomes, e.unlockFileHolder(ctx, path, expected.PID, holderMap[expected.PID], expected, confirm))
	}
	return result, nil
}

func (e *Engine) canUnlockSandboxPID(pid int32) bool {
	return !sandboxBuild || (e.lockFixtureAllowed != nil && e.lockFixtureAllowed(pid))
}

func (e *Engine) unlockFileHolder(ctx context.Context, path string, pid int32, holder lockprobe.LockHolder, identity safety.ProcessIdentity, confirm safety.ConfirmToken) UnlockHolderOutcome {
	outcome := UnlockHolderOutcome{PID: pid}
	switch {
	case pid <= 4 || pid == int32(os.Getpid()) || holder.AppType == "critical":
		outcome.Status, outcome.Reason = "blocked_critical", "不能停止系统关键进程或 Berth 自身"
	case !e.canUnlockSandboxPID(pid):
		outcome.Status, outcome.Reason = "blocked_sandbox", "沙箱仅允许停止已登记的夹具进程"
	case holder.PID == 0:
		outcome.Status, outcome.Reason = "not_holder", "探测未发现该进程持有目标路径"
	case holder.MatchTier != "os_rm" && holder.MatchTier != "os_proc":
		outcome.Status, outcome.Reason = "unverified_holder", "仅命中快速目录线索，未获系统级句柄占锁核验，已拒绝停止"
	case !safety.ProcessIdentityMatches(ctx, identity):
		outcome.Status, outcome.Reason = "identity_unverified", "进程已退出，或创建时间与可执行文件无法核验"
	default:
		critical, err := safety.IsCriticalProcess(pid)
		if err != nil {
			outcome.Status, outcome.Reason = "criticality_unverified", err.Error()
		} else if critical {
			outcome.Status, outcome.Reason = "blocked_critical", "操作系统将该进程标记为关键进程"
		} else {
			return e.stopFileHolder(ctx, path, identity, confirm)
		}
	}
	return outcome
}

func (e *Engine) stopFileHolder(ctx context.Context, path string, identity safety.ProcessIdentity, confirm safety.ConfirmToken) UnlockHolderOutcome {
	outcome := UnlockHolderOutcome{PID: identity.PID}
	var stopErr error
	entry, err := safety.RunJournaled(ctx, e.DataDir, "停止文件锁持有进程", telemetry.TraceIDFromContext(ctx), confirm, []safety.TxStep{{
		Kind: "lock_holder_stop", Target: path, Summary: fmt.Sprintf("停止文件锁持有进程 PID %d", identity.PID), Payload: identity,
		Apply: func(ctx context.Context) error {
			if !e.canUnlockSandboxPID(identity.PID) {
				return safety.NewBlockedError("sandbox_process_blocked", "进程已不属于沙箱夹具")
			}
			var signal func(safety.ProcessIdentity) error
			if sandboxBuild {
				signal = e.lockFixtureSignal
			}
			stopErr = safety.StopVerifiedProcessGracefully(ctx, identity, confirm, signal)
			return stopErr
		},
	}})
	if entry != nil {
		outcome.OperationID = entry.OperationID
	}
	if err != nil {
		outcome.Status, outcome.Reason = "failed", err.Error()
		if stopErr != nil && entry != nil && entry.Status == "rolled_back" {
			outcome.Reason = stopErr.Error()
		}
		if errors.Is(err, safety.ErrProcessExited) {
			outcome.Status = "identity_unverified"
		}
		return outcome
	}
	outcome.Status = "stopped"
	return outcome
}
