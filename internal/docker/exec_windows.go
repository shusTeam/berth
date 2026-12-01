//go:build windows

package docker

import (
	"os/exec"
	"syscall"
)

func hideDockerWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
