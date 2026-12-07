//go:build !windows && !darwin

package placement

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"reflect"
)

type fastScanFS struct {
	volume uint64
}

func (s *fastScanFS) root(path string) (fastScanEntry, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return fastScanEntry{}, err
	}
	entry := fastScanStatEntry(info)
	s.volume = entry.id.volume
	return entry, nil
}

func (s *fastScanFS) readDir(ctx context.Context, path string, visit func(fastScanEntry)) error {
	before, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !before.IsDir() || fastScanStatEntry(before).id.volume != s.volume {
		return fs.ErrInvalid
	}
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	opened, err := dir.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(before, opened) {
		return fs.ErrInvalid
	}
	for ctx.Err() == nil {
		entries, err := dir.ReadDir(128)
		for _, raw := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			info, err := raw.Info()
			if err != nil {
				visit(fastScanEntry{name: raw.Name(), isDir: raw.IsDir(), boundary: true, err: err})
				continue
			}
			entry := fastScanStatEntry(info)
			if entry.id.volume != s.volume {
				entry.boundary = true
				entry.logical = 0
			}
			visit(entry)
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return ctx.Err()
}

func fastScanStatEntry(info fs.FileInfo) fastScanEntry {
	entry := fastScanEntry{
		name: info.Name(), isDir: info.IsDir(),
		boundary: !info.IsDir() && !info.Mode().IsRegular(),
	}
	if info.Mode().IsRegular() {
		entry.logical, entry.allocated = info.Size(), info.Size()
	}
	// Linux and the BSDs expose these fields with different integer types.
	// The portable fallback uses logical sizes when a system has no block count.
	stat := reflect.Indirect(reflect.ValueOf(info.Sys()))
	if stat.Kind() != reflect.Struct {
		return entry
	}
	entry.id = fastScanFileID{volume: fastScanStatUint(stat.FieldByName("Dev")), low: fastScanStatUint(stat.FieldByName("Ino"))}
	if blocks := stat.FieldByName("Blocks"); info.Mode().IsRegular() && blocks.IsValid() {
		entry.allocated = int64(fastScanStatUint(blocks)) * 512
	}
	return entry
}

func fastScanStatUint(value reflect.Value) uint64 {
	if value.CanUint() {
		return value.Uint()
	}
	if value.CanInt() {
		return uint64(value.Int())
	}
	return 0
}
