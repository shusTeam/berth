//go:build !windows

package skills

import "os/exec"

func hideSkillWindow(*exec.Cmd) {}
