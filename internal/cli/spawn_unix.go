//go:build !windows

package cli

import (
	"os"
	"os/exec"
	"syscall"
)

func spawnTrayDaemon() error {
	selfExe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(selfExe, "--tray")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return cmd.Start()
}
