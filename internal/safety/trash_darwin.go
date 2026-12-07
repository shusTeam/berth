//go:build darwin

package safety

/*
#cgo darwin CFLAGS: -x objective-c -fobjc-arc
#cgo darwin LDFLAGS: -framework Foundation

#import <Foundation/Foundation.h>
#include <stdlib.h>

static int berthMoveToTrashDarwin(const char *cpath, char **errOut) {
	@autoreleasepool {
		if (!cpath) {
			if (errOut) {
				*errOut = strdup("empty path");
			}
			return -1;
		}
		NSString *path = [NSString stringWithUTF8String:cpath];
		if (!path) {
			if (errOut) {
				*errOut = strdup("invalid utf-8 path");
			}
			return -1;
		}
		NSURL *url = [NSURL fileURLWithPath:path];
		NSError *err = nil;
		NSURL *resulting = nil;
		BOOL ok = [[NSFileManager defaultManager] trashItemAtURL:url resultingItemURL:&resulting error:&err];
		if (!ok) {
			if (errOut) {
				NSString *msg = err ? [err localizedDescription] : @"trashItemAtURL failed";
				*errOut = strdup([msg UTF8String] ?: "trashItemAtURL failed");
			}
			return -1;
		}
		return 0;
	}
}
*/
import "C"
import (
	"fmt"
	"unsafe"
)

func platformMoveToTrash(absPath string) error {
	cpath := C.CString(absPath)
	defer C.free(unsafe.Pointer(cpath))
	var cerr *C.char
	if C.berthMoveToTrashDarwin(cpath, &cerr) != 0 {
		msg := "未知错误"
		if cerr != nil {
			msg = C.GoString(cerr)
			C.free(unsafe.Pointer(cerr))
		}
		return fmt.Errorf("移入废纸篓失败 (%s): %s", absPath, msg)
	}
	return nil
}

// isTransientSharingError macOS 平台占用极少见，一律按不可重试处理。
func isTransientSharingError(err error) bool {
	return false
}
