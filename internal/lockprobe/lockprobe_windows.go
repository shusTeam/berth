package lockprobe

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

const (
	platformTier  = tierOSRM
	rmMoreData    = 234
	rmFileLimit   = 64
	rmEntryBudget = 512
)

var (
	rmDLL               = syscall.NewLazyDLL("rstrtmgr.dll")
	rmStartSession      = rmDLL.NewProc("RmStartSession")
	rmRegisterResources = rmDLL.NewProc("RmRegisterResources")
	rmGetList           = rmDLL.NewProc("RmGetList")
	rmEndSession        = rmDLL.NewProc("RmEndSession")
	rmSessionSlots      = make(chan struct{}, 4)
)

// The Win32 structure uses DWORD, FILETIME, WCHAR and BOOL, all with
// at most four-byte alignment.
type rmUniqueProcess struct {
	pid       uint32
	startTime syscall.Filetime
}

type rmProcessInfo struct {
	process     rmUniqueProcess
	appName     [256]uint16
	serviceName [64]uint16
	appType     uint32
	appStatus   uint32
	tsSessionID uint32
	restartable int32
}

func comparisonPath(path string) string {
	path = strings.ToLower(filepath.Clean(path))
	if rest, ok := strings.CutPrefix(path, "\\\\?\\unc\\"); ok {
		return "\\\\" + rest
	}
	if rest, ok := strings.CutPrefix(path, "\\\\?\\"); ok && filepath.IsAbs(rest) {
		return rest
	}
	return path
}

func inspectOSLocks(ctx context.Context, target string) ([]LockHolder, error) {
	// Native calls can finish after the caller's deadline. Bound concurrent
	// probes and let their owning workers close any sessions afterwards.
	select {
	case rmSessionSlots <- struct{}{}:
		defer func() { <-rmSessionSlots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	paths, err := rmResources(ctx, target)
	if err != nil || len(paths) == 0 {
		return nil, err
	}
	files := make([]*uint16, len(paths))
	for i, path := range paths {
		files[i], err = syscall.UTF16PtrFromString(path)
		if err != nil {
			return nil, err
		}
	}
	for _, proc := range []*syscall.LazyProc{rmStartSession, rmRegisterResources, rmGetList, rmEndSession} {
		if err := proc.Find(); err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	var handle uint32
	var key [33]uint16
	status, _, _ := rmStartSession.Call(uintptr(unsafe.Pointer(&handle)), 0, uintptr(unsafe.Pointer(&key[0])))
	if status != 0 {
		return nil, fmt.Errorf("RmStartSession: %w", syscall.Errno(status))
	}
	defer rmEndSession.Call(uintptr(handle))
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	status, _, _ = rmRegisterResources.Call(uintptr(handle), uintptr(len(files)), uintptr(unsafe.Pointer(&files[0])), 0, 0, 0)
	runtime.KeepAlive(files)
	if status != 0 {
		return nil, fmt.Errorf("RmRegisterResources: %w", syscall.Errno(status))
	}
	return rmHolders(ctx, handle)
}

func rmResources(ctx context.Context, target string) ([]string, error) {
	info, err := os.Stat(target)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return []string{target}, nil
	}
	paths := make([]string, 0, rmFileLimit)
	dirs := []string{target}
	budget := rmEntryBudget
	for i := 0; i < len(dirs) && len(paths) < rmFileLimit && budget > 0; i++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		entries, err := readRMDirectory(dirs[i], budget)
		if err != nil && i == 0 {
			return nil, err
		}
		for _, entry := range entries {
			budget--
			path := filepath.Join(dirs[i], entry.Name())
			switch {
			case entry.IsDir():
				dirs = append(dirs, path)
			case entry.Type().IsRegular():
				paths = append(paths, path)
			}
			if len(paths) == rmFileLimit {
				break
			}
		}
	}
	return paths, nil
}

func readRMDirectory(path string, count int) ([]os.DirEntry, error) {
	dir, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	entries, err := dir.ReadDir(count)
	if errors.Is(err, io.EOF) {
		err = nil
	}
	return entries, err
}

func rmHolders(ctx context.Context, handle uint32) ([]LockHolder, error) {
	var needed, count, rebootReasons uint32
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	status, _, _ := rmGetList.Call(uintptr(handle), uintptr(unsafe.Pointer(&needed)), uintptr(unsafe.Pointer(&count)), 0, uintptr(unsafe.Pointer(&rebootReasons)))
	if status == 0 {
		return nil, nil
	}
	if status != rmMoreData || needed == 0 {
		return nil, fmt.Errorf("RmGetList: %w", syscall.Errno(status))
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	count = needed
	entries := make([]rmProcessInfo, count)
	status, _, _ = rmGetList.Call(uintptr(handle), uintptr(unsafe.Pointer(&needed)), uintptr(unsafe.Pointer(&count)), uintptr(unsafe.Pointer(&entries[0])), uintptr(unsafe.Pointer(&rebootReasons)))
	if status != 0 {
		return nil, fmt.Errorf("RmGetList: %w", syscall.Errno(status))
	}

	holders := make([]LockHolder, 0, count)
	for _, entry := range entries[:count] {
		if pid := int32(entry.process.pid); pid > 0 {
			holders = append(holders, LockHolder{
				PID: pid, Name: syscall.UTF16ToString(entry.appName[:]), MatchTier: tierOSRM,
				AppType: rmApplicationType(entry.appType), ServiceName: syscall.UTF16ToString(entry.serviceName[:]),
				Restartable: entry.restartable != 0,
			})
		}
	}
	return holders, nil
}

func rmApplicationType(value uint32) string {
	switch value {
	case 1:
		return "main_window"
	case 2:
		return "other_window"
	case 3:
		return "service"
	case 4:
		return "explorer"
	case 5:
		return "console"
	case 1000:
		return "critical"
	default:
		return "unknown"
	}
}
