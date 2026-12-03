//go:build darwin

package safety

/*
#cgo darwin CFLAGS: -x objective-c -fobjc-arc
#cgo darwin LDFLAGS: -framework Foundation
#include <stdlib.h>
#include "trash_darwin.h"
*/
import "C"
import (
	"fmt"
	"unsafe"
)

func platformMoveToTrash(absPath string) error {
	cPath := C.CString(absPath)
	defer C.free(unsafe.Pointer(cPath))

	var cErr *C.char
	rc := C.berthMoveToTrash(cPath, &cErr)
	if rc != 0 {
		msg := "trashItemAtURL failed"
		if cErr != nil {
			msg = C.GoString(cErr)
			C.free(unsafe.Pointer(cErr))
		}
		return fmt.Errorf("移入废纸篓失败 (%s): %s", absPath, msg)
	}
	return nil
}

// isTransientSharingError 非 Windows 平台占用极少见，一律按不可重试处理。
func isTransientSharingError(err error) bool {
	return false
}
