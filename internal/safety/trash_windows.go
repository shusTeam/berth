//go:build windows

package safety

import (
	"errors"
	"fmt"
	"strings"
	"syscall"
	"unsafe"
)

const (
	foDelete          = 0x0003
	fofSilent         = 0x0004
	fofNoConfirmation = 0x0010
	fofAllowUndo      = 0x0040
	fofNoErrorUI      = 0x0400
)

type shFileOpStructW struct {
	hwnd                  uintptr
	wFunc                 uint32
	pFrom                 *uint16
	pTo                   *uint16
	fFlags                uint16
	fAnyOperationsAborted int32
	hNameMappings         uintptr
	lpszProgressTitle     *uint16
}

var (
	shell32DLL            = syscall.NewLazyDLL("shell32.dll")
	procSHFileOperationW  = shell32DLL.NewProc("SHFileOperationW")
)

func platformMoveToTrash(absPath string) error {
	utf16Path, err := syscall.UTF16FromString(absPath)
	if err != nil {
		return err
	}
	doubleNull := append(utf16Path, 0)
	op := shFileOpStructW{
		wFunc:  foDelete,
		pFrom:  &doubleNull[0],
		fFlags: fofAllowUndo | fofNoConfirmation | fofNoErrorUI | fofSilent,
	}
	ret, _, _ := procSHFileOperationW.Call(uintptr(unsafe.Pointer(&op)))
	if ret != 0 || op.fAnyOperationsAborted != 0 {
		return fmt.Errorf("Windows 回收站移动失败 (code=0x%x, aborted=%d): %s", ret, op.fAnyOperationsAborted, absPath)
	}
	return nil
}

// isTransientSharingError 判断 Windows 上目录/文件移动失败是否由瞬时占用引起：
// 扫描器、杀毒软件或刚退出的子进程在树内短暂持有的句柄通常几秒内释放。
func isTransientSharingError(err error) bool {
	return errors.Is(err, syscall.Errno(32)) || // ERROR_SHARING_VIOLATION
		errors.Is(err, syscall.Errno(5)) || // ERROR_ACCESS_DENIED
		errors.Is(err, syscall.Errno(33)) || // ERROR_LOCK_VIOLATION
		strings.Contains(err.Error(), "being used by another process") ||
		strings.Contains(err.Error(), "回收站移动失败")
}
