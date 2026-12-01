//go:build windows

package desktop

import (
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"golang.org/x/sys/windows/registry"
)

const (
	dwmwaUseImmersiveDarkModeLegacy = 19
	dwmwaUseImmersiveDarkMode       = 20
	dwmwaWindowCornerPreference     = 33
	dwmwcpRound                     = 2
)

var (
	dwmapiDLL                 = syscall.NewLazyDLL("dwmapi.dll")
	procDwmSetWindowAttribute = dwmapiDLL.NewProc("DwmSetWindowAttribute")
)

func systemPrefersDark() bool {
	key, err := registry.OpenKey(
		registry.CURRENT_USER,
		`Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`,
		registry.QUERY_VALUE,
	)
	if err != nil {
		return false
	}
	defer key.Close()
	val, _, err := key.GetIntegerValue("AppsUseLightTheme")
	if err != nil {
		return false
	}
	return val == 0
}

func applyWindowDWM(win *application.WebviewWindow, dark bool) bool {
	if win == nil {
		return false
	}
	handle := win.NativeWindow()
	if handle == nil {
		return false
	}
	hwnd := uintptr(handle)
	if hwnd == 0 {
		return false
	}
	if err := procDwmSetWindowAttribute.Find(); err != nil {
		return false
	}
	var darkVal uint32
	if dark {
		darkVal = 1
	}
	hr, _, _ := procDwmSetWindowAttribute.Call(
		hwnd,
		uintptr(dwmwaUseImmersiveDarkMode),
		uintptr(unsafe.Pointer(&darkVal)),
		unsafe.Sizeof(darkVal),
	)
	if hr != 0 {
		_, _, _ = procDwmSetWindowAttribute.Call(
			hwnd,
			uintptr(dwmwaUseImmersiveDarkModeLegacy),
			uintptr(unsafe.Pointer(&darkVal)),
			unsafe.Sizeof(darkVal),
		)
	}
	corner := uint32(dwmwcpRound)
	_, _, _ = procDwmSetWindowAttribute.Call(
		hwnd,
		uintptr(dwmwaWindowCornerPreference),
		uintptr(unsafe.Pointer(&corner)),
		unsafe.Sizeof(corner),
	)
	return true
}

func (s *Service) attachWindowDWM(win *application.WebviewWindow) {
	if win == nil {
		return
	}
	applied := applyWindowDWM(win, s.InitialDarkTheme())
	win.OnWindowEvent(events.Common.WindowShow, func(*application.WindowEvent) {
		applyWindowDWM(win, s.InitialDarkTheme())
	})
	if applied {
		return
	}
	go func() {
		for range 6 {
			time.Sleep(50 * time.Millisecond)
			if s.IsQuitting() {
				return
			}
			if applyWindowDWM(win, s.InitialDarkTheme()) {
				return
			}
		}
	}()
}
