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

const (
	darwinLaunchAgentLabel       = "team.shus.berth"
	darwinLaunchAgentPlist       = "team.shus.berth.plist"
	darwinLegacyLaunchAgentPlist = "io.berth.desktop.plist"
)

func launchAgentPaths() (currentPath string, legacyPath string, err error) {
	if runtime.GOOS != "darwin" {
		return "", "", safety.NewInvalidError("该平台不支持开机自启")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", "", err
	}
	dir := filepath.Join(home, "Library", "LaunchAgents")
	return filepath.Join(dir, darwinLaunchAgentPlist), filepath.Join(dir, darwinLegacyLaunchAgentPlist), nil
}

func launchAgent(exe string) (string, []byte, error) {
	currentPath, _, err := launchAgentPaths()
	if err != nil {
		return "", nil, err
	}
	var escaped bytes.Buffer
	if err := xml.EscapeText(&escaped, []byte(exe)); err != nil {
		return "", nil, err
	}
	body := fmt.Sprintf(
		"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"+
			"<plist version=\"1.0\"><dict>"+
			"<key>Label</key><string>%s</string>"+
			"<key>AssociatedBundleIdentifiers</key><array><string>%s</string></array>"+
			"<key>ProgramArguments</key><array><string>%s</string><string>--tray</string></array>"+
			"<key>RunAtLoad</key><true/>"+
			"</dict></plist>\n",
		darwinLaunchAgentLabel,
		darwinLaunchAgentLabel,
		escaped.String(),
	)
	return currentPath, []byte(body), nil
}

func readAutostart(exe string) (bool, error) {
	path, expected, err := launchAgent(exe)
	if err != nil {
		return false, err
	}
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		_, legacyPath, lErr := launchAgentPaths()
		if lErr == nil {
			if _, stErr := os.Stat(legacyPath); stErr == nil {
				return true, nil
			}
		}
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
	_, legacyPath, _ := launchAgentPaths()
	if legacyPath != "" {
		if _, stErr := os.Stat(legacyPath); stErr == nil {
			_ = safety.MoveToTrash(legacyPath, safety.ConfirmToken{Confirmed: true})
		}
	}
	if enabled {
		return safety.WriteFileAtomic(path, data, 0o600)
	}
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return nil
	}
	return safety.MoveToTrash(path, safety.ConfirmToken{Confirmed: true})
}
