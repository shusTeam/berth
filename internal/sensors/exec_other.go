//go:build !windows

package sensors

import "os/exec"

func hideWindow(*exec.Cmd) {}
