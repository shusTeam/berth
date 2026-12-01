//go:build !windows

package placement

import "os/exec"

func hidePlacementWindow(*exec.Cmd) {}
