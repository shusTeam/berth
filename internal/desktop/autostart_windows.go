//go:build windows

package desktop

import (
	"errors"
	"fmt"
	"golang.org/x/sys/windows/registry"
)

const runKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Run"
const runName = "Berth"

func readAutostart(exe string) (bool, error) {
	key, err := registry.OpenKey(registry.CURRENT_USER, runKey, registry.QUERY_VALUE)
	if errors.Is(err, registry.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer key.Close()
	value, _, err := key.GetStringValue(runName)
	if errors.Is(err, registry.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if value != fmt.Sprintf("\"%s\" --tray", exe) {
		return false, fmt.Errorf("已有其他 Berth 安装的启动项")
	}
	return true, nil
}

func writeAutostart(exe string, enabled bool) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, runKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	if enabled {
		return key.SetStringValue(runName, fmt.Sprintf("\"%s\" --tray", exe))
	}
	err = key.DeleteValue(runName)
	if errors.Is(err, registry.ErrNotExist) {
		return nil
	}
	return err
}
