//go:build !windows

package docker

import "os/exec"

func hideDockerWindow(*exec.Cmd) {}
