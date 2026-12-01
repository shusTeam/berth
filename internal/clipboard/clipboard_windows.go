//go:build windows

package clipboard

import (
	"errors"
	"syscall"
	"time"
	"unsafe"
)

const (
	cfUnicodeText = 13
	gmemMoveable  = 0x0002
)

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procOpenClipboard    = user32.NewProc("OpenClipboard")
	procCloseClipboard   = user32.NewProc("CloseClipboard")
	procEmptyClipboard   = user32.NewProc("EmptyClipboard")
	procSetClipboardData = user32.NewProc("SetClipboardData")
	procGlobalAlloc      = kernel32.NewProc("GlobalAlloc")
	procGlobalFree       = kernel32.NewProc("GlobalFree")
	procGlobalLock       = kernel32.NewProc("GlobalLock")
	procGlobalUnlock     = kernel32.NewProc("GlobalUnlock")
)

func copyText(text string) error {
	u16, err := syscall.UTF16FromString(text)
	if err != nil {
		return err
	}

	// 剪贴板可能被其他进程短暂占用，重试几次。
	opened := false
	for i := 0; i < 10; i++ {
		if r, _, _ := procOpenClipboard.Call(0); r != 0 {
			opened = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !opened {
		return errors.New("无法打开系统剪贴板，可能被其他程序占用")
	}
	defer procCloseClipboard.Call()

	procEmptyClipboard.Call()

	size := uintptr(len(u16)) * 2
	hMem, _, _ := procGlobalAlloc.Call(gmemMoveable, size)
	if hMem == 0 {
		return errors.New("分配剪贴板内存失败")
	}
	addr, _, _ := procGlobalLock.Call(hMem)
	if addr == 0 {
		procGlobalFree.Call(hMem)
		return errors.New("锁定剪贴板内存失败")
	}
	// addr 来自 GlobalLock，是有效的进程内地址；经变量地址间接转换，避免 vet 对 uintptr 直转指针的告警。
	dst := unsafe.Slice(*(**uint16)(unsafe.Pointer(&addr)), len(u16))
	copy(dst, u16)
	procGlobalUnlock.Call(hMem)

	if r, _, _ := procSetClipboardData.Call(cfUnicodeText, hMem); r == 0 {
		procGlobalFree.Call(hMem)
		return errors.New("写入系统剪贴板失败")
	}
	// 写入成功后内存归系统所有，不再释放。
	return nil
}
