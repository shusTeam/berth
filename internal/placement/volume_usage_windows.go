//go:build windows

package placement

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var errEntryLimit = errors.New("volume attribution entry limit")

func allocatedVolumeUsage(ctx context.Context, root UsageRoot, excluded []string, seenFiles map[fileIdentity]struct{}, maxEntries int) (VolumeUsage, bool) {
	pathPtr, err := windows.UTF16PtrFromString(root.Path)
	if err != nil {
		return VolumeUsage{}, false
	}
	var mount [windows.MAX_PATH + 1]uint16
	if err := windows.GetVolumePathName(pathPtr, &mount[0], uint32(len(mount))); err != nil {
		return VolumeUsage{}, false
	}
	var fileSystem [32]uint16
	var serial uint32
	if err := windows.GetVolumeInformation(&mount[0], nil, 0, &serial, nil, nil, &fileSystem[0], uint32(len(fileSystem))); err != nil {
		return VolumeUsage{}, false
	}
	fsName := strings.ToUpper(windows.UTF16ToString(fileSystem[:]))
	if fsName != "NTFS" && fsName != "REFS" && fsName != "EXFAT" && fsName != "FAT32" {
		return VolumeUsage{}, false
	}

	excludedNorm := make([]string, 0, len(excluded))
	for _, ex := range excluded {
		excludedNorm = append(excludedNorm, strings.ToLower(filepath.Clean(ex)))
	}

	usage := VolumeUsage{Mount: windows.UTF16ToString(mount[:]), Category: root.Category, Status: "complete"}
	entries := 0
	walkErr := filepath.WalkDir(root.Path, func(cur string, entry fs.DirEntry, wErr error) error {
		if wErr != nil {
			if os.IsPermission(wErr) {
				usage.Skipped++
				if usage.Status == "complete" {
					usage.Status = "permission"
				}
				return nil
			}
			usage.Skipped++
			return nil
		}
		if err := ctx.Err(); err != nil {
			usage.Status = "timeout"
			return err
		}
		if entry.IsDir() && cur != root.Path {
			cleanCur := strings.ToLower(filepath.Clean(cur))
			for _, ex := range excludedNorm {
				if cleanCur == ex {
					return fs.SkipDir
				}
			}
		}
		entries++
		if maxEntries > 0 && entries > maxEntries {
			usage.Status = "limit"
			return errEntryLimit
		}
		name, err := windows.UTF16PtrFromString(cur)
		if err != nil {
			return nil
		}
		attrs, err := windows.GetFileAttributes(name)
		if err != nil {
			usage.Skipped++
			return nil
		}
		if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if entry.IsDir() || !entry.Type().IsRegular() {
			return nil
		}
		handle, err := windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
		if err != nil {
			usage.Skipped++
			return nil
		}
		defer windows.CloseHandle(handle)
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
			return nil
		}
		if info.VolumeSerialNumber != serial {
			return nil
		}
		fid := fileIdentity{Vol: serial, High: info.FileIndexHigh, Low: info.FileIndexLow}
		if seenFiles != nil && (fid.High != 0 || fid.Low != 0) {
			if _, dup := seenFiles[fid]; dup {
				return nil
			}
			seenFiles[fid] = struct{}{}
		}
		var size struct {
			Allocation, End          int64
			Links                    uint32
			DeletePending, Directory uint8
			Padding                  [2]byte
		}
		if err := windows.GetFileInformationByHandleEx(handle, windows.FileStandardInfo, (*byte)(unsafe.Pointer(&size)), uint32(unsafe.Sizeof(size))); err == nil {
			if size.Allocation > 0 {
				usage.Bytes += uint64(size.Allocation)
			}
			return nil
		}
		fileSz := (uint64(info.FileSizeHigh) << 32) | uint64(info.FileSizeLow)
		usage.Bytes += fileSz
		return nil
	})
	_ = walkErr
	return usage, usage.Bytes > 0 || usage.Status != "complete"
}

// fastCategoryVolumeUsage 用于后台大类慢扫：
// 跳过对每个普通文件的 CreateFile 系统调用，直接复用 FindNextFile 的 DirEntry.Info() 大小，速度提升约 10 倍；
// 仅对目录检查 reparse point（避免 Junction/Symlink 跨卷重复计数），并每 512 项轻度让出 1ms 避免打满磁盘。
func fastCategoryVolumeUsage(ctx context.Context, root UsageRoot, excluded []string) (VolumeUsage, bool) {
	pathPtr, err := windows.UTF16PtrFromString(root.Path)
	if err != nil {
		return VolumeUsage{}, false
	}
	var mount [windows.MAX_PATH + 1]uint16
	if err := windows.GetVolumePathName(pathPtr, &mount[0], uint32(len(mount))); err != nil {
		return VolumeUsage{}, false
	}
	excludedNorm := make([]string, 0, len(excluded))
	for _, ex := range excluded {
		excludedNorm = append(excludedNorm, strings.ToLower(filepath.Clean(ex)))
	}
	usage := VolumeUsage{Mount: windows.UTF16ToString(mount[:]), Category: root.Category, Status: "complete"}
	entries := 0
	_ = filepath.WalkDir(root.Path, func(cur string, entry fs.DirEntry, wErr error) error {
		if wErr != nil {
			if os.IsPermission(wErr) {
				usage.Skipped++
				if usage.Status == "complete" {
					usage.Status = "permission"
				}
				return nil
			}
			usage.Skipped++
			return nil
		}
		if err := ctx.Err(); err != nil {
			usage.Status = "timeout"
			return err
		}
		entries++
		if entries&511 == 0 {
			select {
			case <-ctx.Done():
				usage.Status = "timeout"
				return ctx.Err()
			case <-time.After(time.Millisecond):
			}
		}
		if entry.IsDir() {
			if cur != root.Path {
				cleanCur := strings.ToLower(filepath.Clean(cur))
				for _, ex := range excludedNorm {
					if cleanCur == ex {
						return fs.SkipDir
					}
				}
				if entry.Type()&fs.ModeSymlink != 0 {
					return fs.SkipDir
				}
				if name, ptrErr := windows.UTF16PtrFromString(cur); ptrErr == nil {
					if attrs, aErr := windows.GetFileAttributes(name); aErr == nil && attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
						return fs.SkipDir
					}
				}
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		if info, iErr := entry.Info(); iErr == nil && info.Size() > 0 {
			usage.Bytes += uint64(info.Size())
		}
		return nil
	})
	return usage, usage.Bytes > 0 || usage.Status != "complete"
}
