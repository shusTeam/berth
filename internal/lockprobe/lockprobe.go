// Package lockprobe reports sampled process hints and operating system evidence
// that a file or directory is in use.
package lockprobe

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"
)

const (
	tierFastCwd    = "fast_cwd"
	tierOSRM       = "os_rm"
	tierOSProc     = "os_proc"
	defaultTimeout = 1500 * time.Millisecond
)

type ProcessHint struct {
	PID        int32  `json:"pid"`
	CreateTime int64  `json:"create_time,omitempty"`
	Name       string `json:"name"`
	ExePath    string `json:"exe_path"`
	Cwd        string `json:"cwd"`
	ProjectID  string `json:"project_id"`
	Project    string `json:"project"`
}

type LockHolder struct {
	PID         int32  `json:"pid"`
	CreateTime  int64  `json:"create_time,omitempty"`
	Name        string `json:"name"`
	ExePath     string `json:"exe_path"`
	Cwd         string `json:"cwd"`
	AppType     string `json:"app_type"`
	MatchTier   string `json:"match_tier"`
	ServiceName string `json:"service_name"`
	Restartable bool   `json:"restartable"`
}

type LockInspectResult struct {
	TargetPath string       `json:"target_path"`
	Tier       string       `json:"tier"`
	Holders    []LockHolder `json:"holders"`
	TimedOut   bool         `json:"timed_out"`
	ElapsedMs  int64        `json:"elapsed_ms"`
	Error      string       `json:"error"`
}

// MatchDirectoryLocks matches absolute sampled paths against the target tree
// lexically, without reading the target or resolving symlinks.
func MatchDirectoryLocks(targetPath string, procs []ProcessHint) []LockHolder {
	target, err := absoluteTarget(targetPath)
	if err != nil {
		return []LockHolder{}
	}
	return matchSampledLocks(target, procs)
}

func matchSampledLocks(target string, procs []ProcessHint) []LockHolder {
	tree := newPathTree(target)
	holders := []LockHolder{}
	for _, proc := range procs {
		if proc.PID <= 0 || (!tree.contains(proc.Cwd) && !tree.contains(proc.ExePath)) {
			continue
		}
		holders = append(holders, LockHolder{
			PID: proc.PID, CreateTime: proc.CreateTime, Name: proc.Name, ExePath: proc.ExePath, Cwd: proc.Cwd,
			MatchTier: tierFastCwd,
		})
	}
	return holders
}

type pathTree struct {
	path   string
	prefix string
}

func (tree pathTree) contains(path string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	path = comparisonPath(path)
	return path == tree.path || strings.HasPrefix(path, tree.prefix)
}

func newPathTree(path string) pathTree {
	path = comparisonPath(path)
	return pathTree{path: path, prefix: strings.TrimSuffix(path, string(filepath.Separator)) + string(filepath.Separator)}
}

func absoluteTarget(path string) (string, error) {
	if strings.TrimSpace(path) == "" || strings.ContainsRune(path, 0) {
		return "", errors.New("lock target must be a valid file or directory path")
	}
	return filepath.Abs(path)
}

type osProbe func(context.Context, string) ([]LockHolder, error)

// InspectFileLocks combines sampled hints with OS evidence within the given
// time budget. A successful OS query sets Tier to that backend even when empty.
func InspectFileLocks(ctx context.Context, targetPath string, procs []ProcessHint, timeout time.Duration) LockInspectResult {
	return inspectFileLocks(ctx, targetPath, procs, timeout, platformTier, inspectOSLocks)
}

func inspectFileLocks(ctx context.Context, targetPath string, procs []ProcessHint, timeout time.Duration, osTier string, probe osProbe) (result LockInspectResult) {
	start := time.Now()
	defer func() { result.ElapsedMs = time.Since(start).Milliseconds() }()
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	result = LockInspectResult{TargetPath: targetPath, Tier: tierFastCwd, Holders: []LockHolder{}}
	target, err := absoluteTarget(targetPath)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	result.TargetPath = target
	result.Holders = mergeHolders(matchSampledLocks(target, procs), nil, nil)
	if ctx.Err() != nil {
		result.TimedOut = true
		return result
	}

	type probeResult struct {
		holders []LockHolder
		err     error
	}
	done := make(chan probeResult, 1)
	go func() {
		if ctx.Err() == nil {
			holders, err := probe(ctx, target)
			done <- probeResult{holders: holders, err: err}
		}
	}()
	select {
	case <-ctx.Done():
		result.TimedOut = true
	case outcome := <-done:
		if ctx.Err() != nil {
			result.TimedOut = true
			return result
		}
		if outcome.err != nil {
			result.Error = outcome.err.Error()
			return result
		}
		result.Tier = osTier
		if len(outcome.holders) != 0 {
			result.Holders = mergeHolders(result.Holders, outcome.holders, procs)
		}
	}
	return result
}

func mergeHolders(fast, exact []LockHolder, procs []ProcessHint) []LockHolder {
	holders := make([]LockHolder, 0, len(fast)+len(exact))
	indices := make(map[int32]int, cap(holders))
	for _, holder := range fast {
		if index, ok := indices[holder.PID]; ok {
			holders[index] = fillHolderFields(holders[index], holder)
			continue
		}
		indices[holder.PID] = len(holders)
		holders = append(holders, holder)
	}

	// Sampled metadata can also describe an exact holder outside the target tree.
	byPID := make(map[int32]LockHolder, len(exact))
	for _, holder := range exact {
		byPID[holder.PID] = LockHolder{}
	}
	for _, proc := range procs {
		if metadata, ok := byPID[proc.PID]; ok {
			byPID[proc.PID] = fillHolderFields(metadata, LockHolder{CreateTime: proc.CreateTime, Name: proc.Name, ExePath: proc.ExePath, Cwd: proc.Cwd})
		}
	}
	for _, holder := range exact {
		holder = fillHolderFields(holder, byPID[holder.PID])
		if index, ok := indices[holder.PID]; ok {
			holders[index] = fillHolderFields(holder, holders[index])
			continue
		}
		indices[holder.PID] = len(holders)
		holders = append(holders, holder)
	}
	return holders
}

func fillHolderFields(holder, fallback LockHolder) LockHolder {
	if holder.CreateTime == 0 {
		holder.CreateTime = fallback.CreateTime
	}
	if holder.Name == "" {
		holder.Name = fallback.Name
	}
	if holder.ExePath == "" {
		holder.ExePath = fallback.ExePath
	}
	if holder.Cwd == "" {
		holder.Cwd = fallback.Cwd
	}
	return holder
}
