//go:build windows

package desktop

import (
	"syscall"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"golang.org/x/sys/windows/registry"
)

const (
	dwmwaUseImmersiveDarkModeLegacy = 19
	dwmwaUseImmersiveDarkMode       = 20
	dwmwaWindowCornerPreference     = 33
	dwmwaSystemBackdropType         = 38
	dwmwcpRound                     = 2
	dwmsbtAuto                      = 0
	dwmsbtNone                      = 1
	dwmsbtMainWindow                = 2
	dwmsbtTransientWindow           = 3
	dwmsbtTabbedWindow              = 4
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

func windowDWMHandle(win *application.WebviewWindow) uintptr {
	if win == nil {
		return 0
	}
	hwnd := uintptr(win.NativeWindow())
	if hwnd == 0 || procDwmSetWindowAttribute.Find() != nil {
		return 0
	}
	return hwnd
}

func applyDWMFrame(hwnd uintptr, dark bool) {
	var darkMode uint32
	if dark {
		darkMode = 1
	}
	if !setDWMAttribute(hwnd, dwmwaUseImmersiveDarkMode, darkMode) {
		setDWMAttribute(hwnd, dwmwaUseImmersiveDarkModeLegacy, darkMode)
	}
	setDWMAttribute(hwnd, dwmwaWindowCornerPreference, dwmwcpRound)
}

func setDWMAttribute(hwnd, attribute uintptr, value uint32) bool {
	status, _, _ := procDwmSetWindowAttribute.Call(hwnd, attribute, uintptr(unsafe.Pointer(&value)), unsafe.Sizeof(value))
	return status == 0
}

func planWindowsBackdrop(renderTier string) uint32 {
	if renderTier == "low" {
		return dwmsbtNone
	}
	return dwmsbtMainWindow
}

// ApplyWindowAppearance applies the effective theme and render tier to a live window.
func ApplyWindowAppearance(win *application.WebviewWindow, dark bool, renderTier string) bool {
	if windowDWMHandle(win) == 0 {
		return false
	}
	return application.InvokeSyncWithResult(func() bool {
		hwnd := windowDWMHandle(win)
		if hwnd == 0 {
			return false
		}
		applyDWMFrame(hwnd, dark)
		backdrop := planWindowsBackdrop(renderTier)
		applied := setDWMAttribute(hwnd, dwmwaSystemBackdropType, backdrop)
		if !applied && backdrop == dwmsbtMainWindow {
			applied = setDWMAttribute(hwnd, dwmwaSystemBackdropType, dwmsbtTransientWindow)
		}
		background := windowBackgroundForTheme(dark)
		if applied && backdrop != dwmsbtNone {
			background = application.RGBA{}
		}
		win.SetBackgroundColour(background)
		return true
	})
}
