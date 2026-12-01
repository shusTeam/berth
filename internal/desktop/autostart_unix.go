//go:build !windows

package desktop

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"os"
	"path/filepath"
	"runtime"

	"berth/internal/safety"
)

func launchAgent(exe string) (string, []byte, error) {
	if runtime.GOOS != "darwin" {
		return "", nil, safety.NewInvalidError("该平台不支持开机自启")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", nil, err
	}
	var escaped bytes.Buffer
	if err := xml.EscapeText(&escaped, []byte(exe)); err != nil {
		return "", nil, err
	}
	body := fmt.Sprintf("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\"><dict><key>Label</key><string>io.berth.desktop</string><key>ProgramArguments</key><array><string>%s</string><string>--tray</string></array><key>RunAtLoad</key><true/></dict></plist>\n", escaped.String())
	return filepath.Join(home, "Library", "LaunchAgents", "io.berth.desktop.plist"), []byte(body), nil
}

func readAutostart(exe string) (bool, error) {
	path, expected, err := launchAgent(exe)
	if err != nil {
		return false, err
	}
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !bytes.Equal(raw, expected) {
		return false, fmt.Errorf("已有其他 Berth 安装的启动项")
	}
	return true, nil
}

func writeAutostart(exe string, enabled bool) error {
	path, data, err := launchAgent(exe)
	if err != nil {
		return err
	}
	if enabled {
		return safety.WriteFileAtomic(path, data, 0o600)
	}
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return nil
	}
	return safety.MoveToTrash(path, safety.ConfirmToken{Confirmed: true})
}
