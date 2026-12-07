//go:build !windows

package core

import (
	"os"
	"syscall"
)

func allocatedFileSize(st os.FileInfo) uint64 {
	if st == nil {
		return 0
	}
	if sys, ok := st.Sys().(*syscall.Stat_t); ok && sys.Blocks > 0 {
		return uint64(sys.Blocks) * 512
	}
	if st.Size() > 0 {
		return uint64(st.Size())
	}
	return 0
}
