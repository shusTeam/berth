//go:build windows

package skills

import (
	"os/exec"
	"syscall"
)

func hideSkillWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
