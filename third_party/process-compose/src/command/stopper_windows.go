package command

import (
	"os/exec"
	"strconv"
	"syscall"

	"github.com/rs/zerolog/log"
)

var (
	kernel32                     = syscall.NewLazyDLL("kernel32.dll")
	procGenerateConsoleCtrlEvent = kernel32.NewProc("GenerateConsoleCtrlEvent")
)

func (c *CmdWrapper) Stop(sig int, parentOnly bool) error {
	if c.cmd == nil || c.cmd.Process == nil {
		return nil
	}
	pid := c.Pid()
	if pid <= 0 {
		return nil
	}
	log.
		Debug().
		Int("pid", pid).
		Int("signal", sig).
		Bool("parentOnly", parentOnly).
		Msg("Stop Windows process.")

	if sig != int(syscall.SIGKILL) {
		_, _, _ = procGenerateConsoleCtrlEvent.Call(uintptr(syscall.CTRL_BREAK_EVENT), uintptr(uint32(pid)))
		graceArgs := []string{"/PID", strconv.Itoa(pid)}
		if !parentOnly {
			graceArgs = append([]string{"/T"}, graceArgs...)
		}
		graceKill := exec.Command("taskkill", graceArgs...)
		graceKill.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		_ = graceKill.Run()
		return nil
	}

	args := []string{"/F", "/PID", strconv.Itoa(pid)}
	if !parentOnly {
		args = append([]string{"/T"}, args...)
	}

	kill := exec.Command("taskkill", args...)
	kill.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	_ = kill.Run()

	if c.cmd.Process != nil {
		_ = c.cmd.Process.Kill()
	}

	return nil
}

const createNoWindow = 0x08000000

func (c *CmdWrapper) SetCmdArgs() {
	if c.cmd == nil {
		return
	}
	c.cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP,
		HideWindow:    true,
	}
}

func (c *CmdWrapper) SetNoActivate(noActivate bool) {
	if !noActivate || c.cmd == nil {
		return
	}
	if c.cmd.SysProcAttr == nil {
		c.cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	c.cmd.SysProcAttr.CreationFlags |= createNoWindow
}
