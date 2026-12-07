//go:build windows

package core

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	batteryKernel32        = windows.NewLazySystemDLL("kernel32.dll")
	procGetSystemPowerStat = batteryKernel32.NewProc("GetSystemPowerStatus")
)

func readBattery() (*float64, bool) {
	var status struct {
		ACLine              byte
		BatteryFlag         byte
		BatteryLifePercent  byte
		SystemStatusFlag    byte
		BatteryLifeTime     uint32
		BatteryFullLifeTime uint32
	}
	ok, _, _ := procGetSystemPowerStat.Call(uintptr(unsafe.Pointer(&status)))
	if ok == 0 {
		return nil, false
	}
	if status.BatteryFlag&128 != 0 || status.BatteryLifePercent > 100 {
		return nil, false
	}
	pct := float64(status.BatteryLifePercent)
	charging := status.ACLine == 1 || status.BatteryFlag&8 != 0
	return &pct, charging
}
