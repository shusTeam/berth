//go:build windows

package sync

import (
	"os/exec"
	"syscall"
)

func hideSyncWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
