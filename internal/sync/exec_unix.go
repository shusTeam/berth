//go:build !windows

package sync

import "os/exec"

func hideSyncWindow(*exec.Cmd) {}
