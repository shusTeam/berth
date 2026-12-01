//go:build windows

package sshbroker

import (
	"io"
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/sys/windows"
)

func openLocalSSHAgent() (ssh.AuthMethod, io.Closer) {
	pipePath, err := windows.UTF16PtrFromString(`\\.\pipe\openssh-ssh-agent`)
	if err != nil {
		return nil, nil
	}
	handle, err := windows.CreateFile(
		pipePath,
		windows.GENERIC_READ|windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		0,
		0,
	)
	if err != nil {
		return nil, nil
	}
	f := os.NewFile(uintptr(syscall.Handle(handle)), "openssh-ssh-agent")
	if f == nil {
		_ = windows.CloseHandle(handle)
		return nil, nil
	}
	ag := agent.NewClient(f)
	signers, err := ag.Signers()
	if err != nil || len(signers) == 0 {
		_ = f.Close()
		return nil, nil
	}
	return ssh.PublicKeys(signers...), f
}

func hideCmdWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
