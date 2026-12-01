//go:build windows

package cli

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func spawnTrayDaemon() error {
	selfExe, err := os.Executable()
	if err != nil {
		return err
	}
	guiName := trayGUIExecutableName()
	guiExe := filepath.Join(filepath.Dir(selfExe), guiName)
	if _, err := os.Stat(guiExe); err != nil {
		found, lErr := exec.LookPath(guiName)
		if lErr != nil {
			return fmt.Errorf("未找到同目录或 PATH 中的 %s: %w", guiName, err)
		}
		guiExe = found
	}
	cmd := exec.Command(guiExe, "--tray")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP | 0x00000008, // DETACHED_PROCESS
		HideWindow:    true,
	}
	return cmd.Start()
}
