package desktop

import (
	"github.com/wailsapp/wails/v3/pkg/application"
	"golang.org/x/sys/windows"
)

func prepareActivityWindow(_ *application.WebviewWindowOptions, _ bool) {}

var (
	activityUser32   = windows.NewLazySystemDLL("user32.dll")
	activityGetStyle = activityUser32.NewProc("GetWindowLongW")
	activitySetStyle = activityUser32.NewProc("SetWindowLongW")
)

func showActivityWithoutFocus(win *application.WebviewWindow) {
	handle := win.NativeWindow()
	if handle == nil {
		return
	}
	const noActivate = 0x08000000
	index := int32(-20)
	hwnd := uintptr(handle)
	style, _, _ := activityGetStyle.Call(hwnd, uintptr(index))
	_, _, err := activitySetStyle.Call(hwnd, uintptr(index), style|noActivate)
	if err != windows.ERROR_SUCCESS && style == 0 {
		return
	}
	defer activitySetStyle.Call(hwnd, uintptr(index), style)
	win.Show()
}
