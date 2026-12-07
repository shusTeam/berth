//go:build darwin

package placement

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	fastScanDarwinCommon = unix.ATTR_CMN_NAME | unix.ATTR_CMN_DEVID |
		unix.ATTR_CMN_OBJTYPE | unix.ATTR_CMN_FLAGS | unix.ATTR_CMN_FILEID
	fastScanDarwinFile        = unix.ATTR_FILE_ALLOCSIZE | unix.ATTR_FILE_DATALENGTH
	fastScanDarwinMountStatus = 0x4 // ATTR_DIR_MOUNTSTATUS
)

type fastScanFS struct {
	volume uint64
	buffer []byte
}

func (s *fastScanFS) root(path string) (fastScanEntry, error) {
	restore, err := disableFastScanMaterialization()
	if err != nil {
		return fastScanEntry{}, err
	}
	defer restore()
	entry, err := fastScanDarwinStat(path, filepath.Base(path))
	s.volume = entry.id.volume
	return entry, err
}

func fastScanDarwinStat(path, name string) (fastScanEntry, error) {
	var st unix.Stat_t
	if err := unix.Lstat(path, &st); err != nil {
		return fastScanEntry{name: name, boundary: true}, err
	}
	mode := st.Mode & unix.S_IFMT
	entry := fastScanEntry{
		name:     name,
		isDir:    mode == unix.S_IFDIR,
		boundary: st.Flags&unix.SF_FIRMLINK != 0 || (mode != unix.S_IFDIR && mode != unix.S_IFREG),
		cloud:    st.Flags&unix.SF_DATALESS != 0,
		id:       fastScanFileID{volume: uint64(uint32(st.Dev)), low: st.Ino},
	}
	if mode == unix.S_IFREG || entry.cloud {
		entry.logical = st.Size
		entry.allocated = st.Blocks * 512
	}
	return entry, nil
}

func (s *fastScanFS) readDir(ctx context.Context, path string, visit func(fastScanEntry)) error {
	restore, err := disableFastScanMaterialization()
	if err != nil {
		return err
	}
	defer restore()
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	dir := os.NewFile(uintptr(fd), path)
	defer dir.Close()

	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return err
	}
	if uint64(uint32(st.Dev)) != s.volume || st.Flags&(unix.SF_DATALESS|unix.SF_FIRMLINK) != 0 {
		return unix.EXDEV
	}
	if s.buffer == nil {
		s.buffer = make([]byte, 64*1024)
	}
	request := unix.Attrlist{
		Bitmapcount: unix.ATTR_BIT_MAP_COUNT,
		Commonattr:  fastScanDarwinCommon | unix.ATTR_CMN_RETURNED_ATTRS | unix.ATTR_CMN_ERROR,
		Dirattr:     fastScanDarwinMountStatus,
		Fileattr:    fastScanDarwinFile,
	}
	first := true
	for ctx.Err() == nil {
		count, _, errno := unix.Syscall6(unix.SYS_GETATTRLISTBULK, uintptr(fd),
			uintptr(unsafe.Pointer(&request)), uintptr(unsafe.Pointer(&s.buffer[0])),
			uintptr(len(s.buffer)), unix.FSOPT_NOFOLLOW, 0)
		if errno != 0 {
			if first && (errno == unix.ENOTSUP || errno == unix.ENOSYS) {
				return s.readDirStat(ctx, dir, visit)
			}
			return errno
		}
		if count == 0 {
			return nil
		}
		first = false
		data := s.buffer
		for i := uintptr(0); i < count; i++ {
			if err := ctx.Err(); err != nil {
				return err
			}
			if len(data) < 24 {
				return unix.EIO
			}
			length := int(binary.LittleEndian.Uint32(data[:4]))
			if length < 24 || length > len(data) {
				return unix.EIO
			}
			entry, needsStat, err := parseFastScanDarwinEntry(data[:length])
			if err != nil {
				return err
			}
			if needsStat {
				fallback, statErr := fastScanDarwinStat(filepath.Join(path, entry.name), entry.name)
				fallback.boundary = fallback.boundary || entry.boundary
				fallback.cloud = fallback.cloud || entry.cloud
				fallback.err = statErr
				entry = fallback
			}
			s.visitEntry(entry, visit)
			data = data[length:]
		}
	}
	return ctx.Err()
}

// The thread-scoped XNU policy prevents a lookup or open from materializing a
// dataless ancestor or a directory that changed after its metadata was read.
func disableFastScanMaterialization() (func(), error) {
	const (
		ioPolicyGet                     = 1
		ioPolicySet                     = 2
		ioPolicyScopeThread             = 1
		ioPolicyTypeMaterializeDataless = 3
		ioPolicyDatalessOff             = 1
	)
	runtime.LockOSThread()
	policy := struct{ scope, kind, value int32 }{ioPolicyScopeThread, ioPolicyTypeMaterializeDataless, 0}
	_, _, errno := unix.Syscall(unix.SYS_IOPOLICYSYS, ioPolicyGet, uintptr(unsafe.Pointer(&policy)), 0)
	if errno == 0 {
		previous := policy.value
		policy.value = ioPolicyDatalessOff
		_, _, errno = unix.Syscall(unix.SYS_IOPOLICYSYS, ioPolicySet, uintptr(unsafe.Pointer(&policy)), 0)
		if errno == 0 {
			return func() {
				policy.value = previous
				unix.Syscall(unix.SYS_IOPOLICYSYS, ioPolicySet, uintptr(unsafe.Pointer(&policy)), 0)
				runtime.UnlockOSThread()
			}, nil
		}
	}
	runtime.UnlockOSThread()
	return nil, errno
}

func (s *fastScanFS) visitEntry(entry fastScanEntry, visit func(fastScanEntry)) {
	if entry.id.volume != 0 && entry.id.volume != s.volume {
		entry.boundary = true
		entry.logical = 0
	}
	visit(entry)
}

func (s *fastScanFS) readDirStat(ctx context.Context, dir *os.File, visit func(fastScanEntry)) error {
	for ctx.Err() == nil {
		names, err := dir.Readdirnames(128)
		for _, name := range names {
			if err := ctx.Err(); err != nil {
				return err
			}
			entry, err := fastScanDarwinStat(filepath.Join(dir.Name(), name), name)
			entry.err = err
			s.visitEntry(entry, visit)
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

func parseFastScanDarwinEntry(data []byte) (entry fastScanEntry, needsStat bool, err error) {
	common := binary.LittleEndian.Uint32(data[4:8])
	dir := binary.LittleEndian.Uint32(data[12:16])
	file := binary.LittleEndian.Uint32(data[16:20])
	// Each attrreference offset is relative to the attrreference itself.
	// Returned masks describe which values the kernel laid out after the header.
	cursor := 24
	read := func(width int) uint64 {
		if width > len(data)-cursor {
			err = unix.EIO
			return 0
		}
		field := data[cursor : cursor+width]
		cursor += width
		if width == 4 {
			return uint64(binary.LittleEndian.Uint32(field))
		}
		return binary.LittleEndian.Uint64(field)
	}
	if common&unix.ATTR_CMN_ERROR != 0 {
		if errno := unix.Errno(read(4)); errno != 0 {
			entry.err = errno
			entry.boundary = true
		}
	}
	if common&unix.ATTR_CMN_NAME == 0 {
		return entry, false, unix.EIO
	}
	reference := cursor
	offset := int(int32(read(4)))
	nameLength := int(read(4))
	nameStart := reference + offset
	if err != nil || offset < 8 || nameLength < 2 || nameStart > len(data) || nameLength > len(data)-nameStart ||
		data[nameStart+nameLength-1] != 0 {
		return entry, false, unix.EIO
	}
	entry.name = string(data[nameStart : nameStart+nameLength-1])
	if entry.err != nil {
		return entry, false, nil
	}

	if common&unix.ATTR_CMN_DEVID != 0 {
		entry.id.volume = read(4)
	}
	if common&unix.ATTR_CMN_OBJTYPE != 0 {
		const regular, directory = 1, 2 // vnode vtype
		kind := read(4)
		entry.isDir = kind == directory
		entry.boundary = kind != directory && kind != regular
	}
	if common&unix.ATTR_CMN_FLAGS != 0 {
		flags := read(4)
		entry.cloud = flags&unix.SF_DATALESS != 0
		entry.boundary = entry.boundary || flags&unix.SF_FIRMLINK != 0
	}
	if common&unix.ATTR_CMN_FILEID != 0 {
		entry.id.low = read(8)
	}
	if dir&fastScanDarwinMountStatus != 0 {
		mountStatus := read(4) // DIR_MNTSTATUS_MNTPOINT | DIR_MNTSTATUS_TRIGGER
		entry.boundary = entry.boundary || mountStatus&3 != 0
	}
	if file&unix.ATTR_FILE_ALLOCSIZE != 0 {
		entry.allocated = int64(read(8))
	}
	if file&unix.ATTR_FILE_DATALENGTH != 0 {
		entry.logical = int64(read(8))
	}
	// ATTR_FILE_ALLOCSIZE provides allocation in bytes in the bulk path.
	// Fall back to stat's blocks × 512 when an attribute is unavailable.
	needsStat = common&fastScanDarwinCommon != fastScanDarwinCommon ||
		(!entry.isDir && !entry.boundary && file&fastScanDarwinFile != fastScanDarwinFile) ||
		(entry.isDir && entry.cloud)
	if entry.boundary && !entry.cloud {
		entry.logical = 0
	}
	return entry, needsStat, err
}
