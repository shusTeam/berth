package projects

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

func cloneForkFile(source *os.File, dest string, _ os.FileInfo) (string, error) {
	err := unix.Clonefile(source.Name(), dest, unix.CLONE_NOFOLLOW)
	if err == nil {
		return "apfs_clone", nil
	}
	if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EXDEV) || errors.Is(err, unix.ENOSYS) {
		return "", nil
	}
	return "", err
}
