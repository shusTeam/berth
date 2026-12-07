//go:build !windows && !darwin

package lockprobe

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

const platformTier = tierOSProc

func comparisonPath(path string) string { return filepath.Clean(path) }

func inspectOSLocks(ctx context.Context, target string) ([]LockHolder, error) {
	if runtime.GOOS != "linux" {
		return nil, errors.New("OS lock inspection is unavailable on " + runtime.GOOS)
	}
	resolved, err := filepath.EvalSymlinks(target)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return nil, err
	}
	tree := newPathTree(resolved)
	match := func(path string) bool {
		if info.IsDir() {
			return tree.contains(path)
		}
		return path == resolved
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var holders []LockHolder
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		pid, err := strconv.ParseInt(entry.Name(), 10, 32)
		if err != nil || pid <= 0 {
			continue
		}
		proc := filepath.Join("/proc", entry.Name())
		cwd, _ := os.Readlink(filepath.Join(proc, "cwd"))
		exe, _ := os.Readlink(filepath.Join(proc, "exe"))
		if !match(cwd) && !match(exe) && !procHasMatchingFD(ctx, filepath.Join(proc, "fd"), match) {
			continue
		}
		name, _ := os.ReadFile(filepath.Join(proc, "comm"))
		holders = append(holders, LockHolder{
			PID: int32(pid), Name: strings.TrimSuffix(string(name), "\n"), ExePath: exe, Cwd: cwd, MatchTier: tierOSProc,
		})
	}
	return holders, nil
}

func procHasMatchingFD(ctx context.Context, dir string, match func(string) bool) bool {
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if ctx.Err() != nil {
			return false
		}
		path, err := os.Readlink(filepath.Join(dir, entry.Name()))
		if err == nil && match(path) {
			return true
		}
	}
	return false
}
