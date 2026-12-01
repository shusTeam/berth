//go:build windows

package placement

import (
	"os/exec"
	"syscall"
)

func hidePlacementWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
