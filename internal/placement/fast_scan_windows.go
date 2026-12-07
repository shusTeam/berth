//go:build windows

package placement

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	fastScanKernel32            = windows.NewLazySystemDLL("kernel32.dll")
	fastScanFindFirstFileEx     = fastScanKernel32.NewProc("FindFirstFileExW")
	fastScanFindNextFile        = fastScanKernel32.NewProc("FindNextFileW")
	fastScanCompressedFileSize  = fastScanKernel32.NewProc("GetCompressedFileSizeW")
	errFastScanDirectoryChanged = errors.New("directory changed during enumeration")
)

const fastScanWindowsOpenFlags = windows.FILE_FLAG_BACKUP_SEMANTICS |
	windows.FILE_FLAG_OPEN_REPARSE_POINT | windows.FILE_FLAG_OPEN_NO_RECALL

type fastScanFS struct {
	volume uint32
	buffer []byte
}

func (s *fastScanFS) root(path string) (fastScanEntry, error) {
	if strings.ContainsAny(path[len(filepath.VolumeName(path)):], "*?") {
		return fastScanEntry{}, windows.ERROR_INVALID_NAME
	}
	name, err := fastScanWindowsPath(path)
	if err != nil {
		return fastScanEntry{}, err
	}
	var entry fastScanEntry
	if filepath.VolumeName(path)+`\` == path || filepath.VolumeName(path) == path {
		// FindFirstFileExW cannot query a volume or UNC share root directly.
		attrs, err := windows.GetFileAttributes(name)
		if err != nil {
			return entry, err
		}
		entry = fastScanWindowsEntry(filepath.Base(path), attrs, 0, 0)
	} else {
		var data fastScanFindData
		find, err := startFastScanFind(name, &data, 0)
		if err != nil {
			return entry, err
		}
		windows.FindClose(find)
		entry = data.entry()
		if !entry.isDir && !entry.boundary && !entry.cloud {
			entry = fastScanWindowsFile(name, entry, 0)
		}
	}
	// Preserve the explicitly supplied root's spelling in the result.
	entry.name = filepath.Base(path)
	return entry, nil
}

func (s *fastScanFS) readDir(ctx context.Context, path string, visit func(fastScanEntry)) error {
	name, err := fastScanWindowsPath(path)
	if err != nil {
		return err
	}
	dir, err := windows.CreateFile(name, windows.FILE_LIST_DIRECTORY|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, fastScanWindowsOpenFlags, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(dir)

	// Opening the reparse point itself lets us reject a directory replaced
	// between its enumeration in the parent and the open above.
	info, err := fastScanWindowsInfo(dir)
	if err != nil {
		return err
	}
	attrs := info.FileAttributes
	if attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		isWindowsCloudPlaceholder(attrs, 0) || (s.volume != 0 && s.volume != info.VolumeSerialNumber) {
		return errFastScanDirectoryChanged
	}
	s.volume = info.VolumeSerialNumber
	if s.buffer == nil {
		s.buffer = make([]byte, 64*1024)
	}

	first := true
	for ctx.Err() == nil {
		err := windows.GetFileInformationByHandleEx(dir, windows.FileIdExtdDirectoryInfo, &s.buffer[0], uint32(len(s.buffer)))
		switch {
		case errors.Is(err, windows.ERROR_NO_MORE_FILES):
			return nil
		case err == nil:
			first = false
		case first && fastScanWindowsUnsupported(err):
			return s.findDir(ctx, path, visit)
		default:
			return err
		}
		if err := s.readWindowsBatch(ctx, visit); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func (s *fastScanFS) readWindowsBatch(ctx context.Context, visit func(fastScanEntry)) error {
	// FILE_ID_EXTD_DIR_INFO has a fixed 88-byte prefix, followed by a
	// length-delimited UTF-16 name. NextEntryOffset includes record padding.
	const nameOffset = 88
	for data := s.buffer; ctx.Err() == nil; {
		if len(data) < nameOffset {
			return fmt.Errorf("truncated FILE_ID_EXTD_DIR_INFO")
		}
		next := int(binary.LittleEndian.Uint32(data[0:4]))
		nameBytes := int(binary.LittleEndian.Uint32(data[60:64]))
		if nameBytes <= 0 || nameBytes%2 != 0 || nameBytes > len(data)-nameOffset ||
			(next != 0 && (next < nameOffset+nameBytes || next > len(data))) {
			return fmt.Errorf("invalid FILE_ID_EXTD_DIR_INFO record")
		}
		name := windows.UTF16ToString(unsafe.Slice((*uint16)(unsafe.Pointer(&data[nameOffset])), nameBytes/2))
		attrs := binary.LittleEndian.Uint32(data[56:60])
		tag := uint32(0)
		if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			tag = binary.LittleEndian.Uint32(data[68:72])
		}
		entry := fastScanWindowsEntry(name, attrs, tag, int64(binary.LittleEndian.Uint64(data[40:48])))
		entry.allocated = int64(binary.LittleEndian.Uint64(data[48:56]))
		entry.id = fastScanWindowsID(uint64(s.volume), data[72:88])
		visit(entry)
		if next == 0 {
			return nil
		}
		data = data[next:]
	}
	return ctx.Err()
}

func fastScanWindowsEntry(name string, attrs, tag uint32, logical int64) fastScanEntry {
	entry := fastScanEntry{
		name:    name,
		isDir:   attrs&windows.FILE_ATTRIBUTE_DIRECTORY != 0,
		cloud:   isWindowsCloudPlaceholder(attrs, tag),
		logical: logical,
	}
	// All directory reparse points are opaque. The name-surrogate bit marks
	// file reparse points that also redirect to a different filesystem entry.
	entry.boundary = attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 &&
		(entry.isDir || tag == 0 || tag&0x20000000 != 0)
	if (entry.boundary || entry.isDir) && !entry.cloud {
		entry.logical = 0
	}
	return entry
}

func fastScanWindowsUnsupported(err error) bool {
	return errors.Is(err, windows.ERROR_INVALID_PARAMETER) || errors.Is(err, windows.ERROR_INVALID_FUNCTION) ||
		errors.Is(err, windows.ERROR_NOT_SUPPORTED) || errors.Is(err, windows.ERROR_CALL_NOT_IMPLEMENTED) ||
		errors.Is(err, windows.ERROR_INVALID_LEVEL)
}

func fastScanWindowsPath(path string) (*uint16, error) {
	if !strings.HasPrefix(path, `\\?\`) && !strings.HasPrefix(path, `\\.\`) {
		if strings.HasPrefix(path, `\\`) {
			path = `\\?\UNC\` + path[2:]
		} else {
			path = `\\?\` + path
		}
	}
	return windows.UTF16PtrFromString(path)
}

func fastScanWindowsInfo(handle windows.Handle) (windows.ByHandleFileInformation, error) {
	var info windows.ByHandleFileInformation
	err := windows.GetFileInformationByHandle(handle, &info)
	return info, err
}

func fastScanWindowsID(volume uint64, data []byte) fastScanFileID {
	return fastScanFileID{
		volume: volume,
		low:    binary.LittleEndian.Uint64(data[:8]),
		high:   binary.LittleEndian.Uint64(data[8:16]),
	}
}

// WIN32_FIND_DATAW. windows.Win32finddata exposes a legacy Go layout.
type fastScanFindData struct {
	attrs                            uint32
	times                            [3]windows.Filetime
	sizeHigh, sizeLow, tag, reserved uint32
	name                             [260]uint16
	alternate                        [14]uint16
}

func (d *fastScanFindData) entry() fastScanEntry {
	tag := uint32(0)
	if d.attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		tag = d.tag
	}
	return fastScanWindowsEntry(windows.UTF16ToString(d.name[:]), d.attrs, tag, int64(d.sizeHigh)<<32|int64(d.sizeLow))
}

func startFastScanFind(name *uint16, data *fastScanFindData, flags uintptr) (windows.Handle, error) {
	// FindExInfoBasic omits extra work for short names.
	const findExInfoBasic = 1
	result, _, err := fastScanFindFirstFileEx.Call(uintptr(unsafe.Pointer(name)), findExInfoBasic, uintptr(unsafe.Pointer(data)), 0, 0, flags)
	handle := windows.Handle(result)
	if handle == windows.InvalidHandle {
		return handle, err
	}
	return handle, nil
}

func (s *fastScanFS) findDir(ctx context.Context, path string, visit func(fastScanEntry)) error {
	search, err := fastScanWindowsPath(filepath.Join(path, "*"))
	if err != nil {
		return err
	}
	const findFirstExLargeFetch = 2
	var data fastScanFindData
	handle, err := startFastScanFind(search, &data, findFirstExLargeFetch)
	if fastScanWindowsUnsupported(err) {
		handle, err = startFastScanFind(search, &data, 0)
	}
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
		return nil
	}
	if err != nil {
		return err
	}
	defer windows.FindClose(handle)
	for ctx.Err() == nil {
		entry := data.entry()
		if !entry.isDir && !entry.boundary && !entry.cloud {
			name, err := fastScanWindowsPath(filepath.Join(path, entry.name))
			if err != nil {
				entry.err = err
			} else {
				entry = fastScanWindowsFile(name, entry, s.volume)
			}
		}
		visit(entry)
		if err := ctx.Err(); err != nil {
			return err
		}
		ok, _, err := fastScanFindNextFile.Call(uintptr(handle), uintptr(unsafe.Pointer(&data)))
		if ok == 0 {
			if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
				return nil
			}
			return err
		}
	}
	return ctx.Err()
}

func fastScanWindowsFile(name *uint16, entry fastScanEntry, volume uint32) fastScanEntry {
	handle, err := windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, fastScanWindowsOpenFlags, 0)
	if err != nil {
		entry.err = err
		return entry
	}
	defer windows.CloseHandle(handle)
	info, err := fastScanWindowsInfo(handle)
	if err != nil {
		entry.err = err
		return entry
	}
	var tagInfo struct{ attrs, tag uint32 }
	attrs := info.FileAttributes
	tag := uint32(0)
	if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 &&
		windows.GetFileInformationByHandleEx(handle, windows.FileAttributeTagInfo,
			(*byte)(unsafe.Pointer(&tagInfo)), uint32(unsafe.Sizeof(tagInfo))) == nil {
		attrs, tag = tagInfo.attrs, tagInfo.tag
	}
	entry = fastScanWindowsEntry(entry.name, attrs, tag, int64(info.FileSizeHigh)<<32|int64(info.FileSizeLow))
	if entry.cloud || entry.boundary || entry.isDir || (volume != 0 && volume != info.VolumeSerialNumber) {
		entry.boundary = true
		return entry
	}
	entry.id = fastScanFileID{volume: uint64(info.VolumeSerialNumber), low: uint64(info.FileIndexHigh)<<32 | uint64(info.FileIndexLow)}
	var idInfo struct {
		volume uint64
		id     [16]byte
	}
	if windows.GetFileInformationByHandleEx(handle, windows.FileIdInfo,
		(*byte)(unsafe.Pointer(&idInfo)), uint32(unsafe.Sizeof(idInfo))) == nil {
		entry.id = fastScanWindowsID(uint64(info.VolumeSerialNumber), idInfo.id[:])
	}

	// Prefer a handle query to preserve physical allocation for ordinary files
	// and to keep the size bound to the identity above. Only use the path-based
	// fallback for entries verified to be local and free of any reparse tag.
	var standard struct {
		allocation, end          int64
		links                    uint32
		deletePending, directory uint8
		padding                  [2]byte
	}
	err = windows.GetFileInformationByHandleEx(handle, windows.FileStandardInfo,
		(*byte)(unsafe.Pointer(&standard)), uint32(unsafe.Sizeof(standard)))
	if err == nil {
		entry.allocated = standard.allocation
	} else if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 && fastScanWindowsUnsupported(err) {
		var high uint32
		low, _, sizeErr := fastScanCompressedFileSize.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&high)))
		if uint32(low) == 0xffffffff && sizeErr != syscall.Errno(0) {
			entry.err = sizeErr
		} else {
			entry.allocated = int64(high)<<32 | int64(uint32(low))
		}
	} else {
		entry.err = err
	}
	return entry
}
