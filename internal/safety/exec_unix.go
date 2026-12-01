//go:build !windows

package safety

import "os/exec"

func hideCmdWindow(*exec.Cmd) {}

func HideChildWindow(*exec.Cmd) {}
