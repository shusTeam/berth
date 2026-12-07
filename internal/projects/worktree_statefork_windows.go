package projects

import (
	"errors"
	"io"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

type duplicateExtentsData struct {
	source       windows.Handle
	_            [unsafe.Sizeof(int64(0)) - unsafe.Sizeof(windows.Handle(0))]byte
	sourceOffset int64
	targetOffset int64
	byteCount    int64
}

var forkGetDiskFreeSpace = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetDiskFreeSpaceW")

func forkClusterSize(path string) (int64, error) {
	dir, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	volume := make([]uint16, 32768)
	if err := windows.GetVolumePathName(dir, &volume[0], uint32(len(volume))); err != nil {
		return 0, err
	}
	var sectorsPerCluster, bytesPerSector, freeClusters, totalClusters uint32
	ok, _, callErr := forkGetDiskFreeSpace.Call(uintptr(unsafe.Pointer(&volume[0])),
		uintptr(unsafe.Pointer(&sectorsPerCluster)), uintptr(unsafe.Pointer(&bytesPerSector)),
		uintptr(unsafe.Pointer(&freeClusters)), uintptr(unsafe.Pointer(&totalClusters)))
	if ok == 0 {
		return 0, callErr
	}
	return int64(sectorsPerCluster) * int64(bytesPerSector), nil
}

func cloneForkFile(source *os.File, dest string, info os.FileInfo) (string, error) {
	if info.Size() == 0 {
		return "", nil
	}
	// ReFS requires cluster-aligned extents smaller than 4 GiB.
	alignment, err := forkClusterSize(source.Name())
	if err != nil || alignment <= 0 || alignment > 1<<30 {
		return "", nil
	}
	maxChunk := (1 << 30) / alignment * alignment
	limit := info.Size() / alignment * alignment
	if limit == 0 {
		return "", nil
	}
	out, err := os.OpenFile(dest, os.O_RDWR|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
	if err != nil {
		return "", err
	}
	if err := out.Truncate(info.Size()); err != nil {
		_ = out.Close()
		return "", err
	}
	for offset := int64(0); offset < limit; {
		count := min(maxChunk, limit-offset)
		input := duplicateExtentsData{source: windows.Handle(source.Fd()), sourceOffset: offset, targetOffset: offset, byteCount: count}
		var returned uint32
		err := windows.DeviceIoControl(windows.Handle(out.Fd()), windows.FSCTL_DUPLICATE_EXTENTS_TO_FILE,
			(*byte)(unsafe.Pointer(&input)), uint32(unsafe.Sizeof(input)), nil, 0, &returned, nil)
		if err != nil {
			if closeErr := out.Close(); closeErr != nil {
				return "", closeErr
			}
			if errors.Is(err, windows.ERROR_INVALID_FUNCTION) || errors.Is(err, windows.ERROR_NOT_SUPPORTED) ||
				errors.Is(err, windows.ERROR_NOT_SAME_DEVICE) || errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
				return "", os.Remove(dest)
			}
			return "", err
		}
		offset += count
	}
	section := io.NewSectionReader(source, limit, info.Size()-limit)
	_, seekErr := out.Seek(limit, io.SeekStart)
	if seekErr != nil {
		_ = out.Close()
		return "", seekErr
	}
	_, err = io.Copy(out, section)
	var syncErr error
	if err == nil {
		syncErr = out.Sync()
	}
	if err := errors.Join(err, syncErr, out.Close()); err != nil {
		return "", err
	}
	return "refs_clone", nil
}
