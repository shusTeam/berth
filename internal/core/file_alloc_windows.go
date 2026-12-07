//go:build windows

package core

import "os"

func allocatedFileSize(st os.FileInfo) uint64 {
	if st == nil || st.Size() <= 0 {
		return 0
	}
	return uint64(st.Size())
}
