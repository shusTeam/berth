//go:build darwin

package placement

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

var errEntryLimit = errors.New("volume attribution entry limit")

func allocatedVolumeUsage(ctx context.Context, root UsageRoot, excluded []string, seenFiles map[fileIdentity]struct{}, maxEntries int) (VolumeUsage, bool) {
	var base syscall.Stat_t
	if err := syscall.Lstat(root.Path, &base); err != nil {
		return VolumeUsage{}, false
	}
	var fsInfo syscall.Statfs_t
	if err := syscall.Statfs(root.Path, &fsInfo); err != nil {
		return VolumeUsage{}, false
	}
	mount := make([]byte, 0, len(fsInfo.Mntonname))
	for _, c := range fsInfo.Mntonname {
		if c == 0 {
			break
		}
		mount = append(mount, byte(c))
	}
	excludedSet := map[string]bool{}
	for _, ex := range excluded {
		excludedSet[filepath.Clean(ex)] = true
	}
	mountStr := string(mount)
	if mountStr == "/System/Volumes/Data" {
		mountStr = "/"
	}
	usage := VolumeUsage{Mount: mountStr, Category: root.Category, Status: "complete"}
	entries := 0
	_ = filepath.WalkDir(root.Path, func(cur string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if os.IsPermission(walkErr) {
				usage.Skipped++
				if usage.Status == "complete" {
					usage.Status = "permission"
				}
			}
			return nil
		}
		if err := ctx.Err(); err != nil {
			usage.Status = "timeout"
			return err
		}
		if entry.IsDir() && cur != root.Path && excludedSet[filepath.Clean(cur)] {
			return fs.SkipDir
		}
		entries++
		if maxEntries > 0 && entries > maxEntries {
			usage.Status = "limit"
			return errEntryLimit
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		var st syscall.Stat_t
		if err := syscall.Lstat(cur, &st); err != nil {
			return nil
		}
		if st.Dev != base.Dev {
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if entry.IsDir() || !entry.Type().IsRegular() {
			return nil
		}
		fid := fileIdentity{Vol: uint32(st.Dev), High: uint32(st.Ino >> 32), Low: uint32(st.Ino)}
		if seenFiles != nil {
			if _, dup := seenFiles[fid]; dup {
				return nil
			}
			seenFiles[fid] = struct{}{}
		}
		usage.Bytes += uint64(st.Blocks) * 512
		return nil
	})
	return usage, usage.Bytes > 0 || usage.Status != "complete"
}

func fastCategoryVolumeUsage(ctx context.Context, root UsageRoot, excluded []string) (VolumeUsage, bool) {
	return allocatedVolumeUsage(ctx, root, excluded, nil, 0)
}
