//go:build windows

package desktop

import (
	"unsafe"

	"berth/internal/core"

	"golang.org/x/sys/windows"
)

var (
	powerUser32          = windows.NewLazySystemDLL("user32.dll")
	powerKernel32        = windows.NewLazySystemDLL("kernel32.dll")
	pOpenInputDesktop    = powerUser32.NewProc("OpenInputDesktop")
	pCloseDesktop        = powerUser32.NewProc("CloseDesktop")
	pGetUserObjectInfo   = powerUser32.NewProc("GetUserObjectInformationW")
	pGetSystemPowerState = powerKernel32.NewProc("GetSystemPowerStatus")
)

// powerState reads two cheap facts: whether the input desktop is still the
// user's (it is Winlogon's while locked) and whether the machine saves power.
func powerState() core.PowerState {
	var state core.PowerState
	desktop, _, _ := pOpenInputDesktop.Call(0, 0, 0x0001)
	if desktop == 0 {
		state.Locked = true
	} else {
		var name [64]uint16
		var needed uint32
		if ok, _, _ := pGetUserObjectInfo.Call(desktop, 2, uintptr(unsafe.Pointer(&name[0])), unsafe.Sizeof(name), uintptr(unsafe.Pointer(&needed))); ok != 0 {
			state.Locked = windows.UTF16ToString(name[:]) != "Default"
		}
		pCloseDesktop.Call(desktop)
	}
	var status struct {
		ACLine, BatteryFlag, BatteryLifePercent, SystemStatusFlag byte
		BatteryLifeTime, BatteryFullLifeTime                      uint32
	}
	if ok, _, _ := pGetSystemPowerState.Call(uintptr(unsafe.Pointer(&status))); ok != 0 {
		state.Saver = status.ACLine == 0 || status.SystemStatusFlag == 1
	}
	return state
}
