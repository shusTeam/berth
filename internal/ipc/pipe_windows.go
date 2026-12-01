//go:build windows

package ipc

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	pipeAccessDuplex       = 0x00000003
	pipeTypeByte           = 0x00000000
	pipeReadmodeByte       = 0x00000000
	pipeWait               = 0x00000000
	pipeRejectRemoteClient = 0x00000008
	pipeUnlimitedInstances = 255
)

var (
	kernel32Pipe        = windows.NewLazySystemDLL("kernel32.dll")
	procCreateNamedPipe = kernel32Pipe.NewProc("CreateNamedPipeW")
	procConnectPipe     = kernel32Pipe.NewProc("ConnectNamedPipe")
	procDisconnectPipe  = kernel32Pipe.NewProc("DisconnectNamedPipe")
	procWaitNamedPipe   = kernel32Pipe.NewProc("WaitNamedPipeW")
)

func EndpointFor(dataDir string) (string, string, error) {
	tok := windows.GetCurrentProcessToken()
	user, err := tok.GetTokenUser()
	if err != nil {
		return "", "", err
	}
	sid := user.User.Sid.String()
	clean := strings.ToLower(filepath.Clean(dataDir))
	sum := sha256.Sum256([]byte(clean))
	short := hex.EncodeToString(sum[:5])
	return fmt.Sprintf(`\\.\pipe\berth-%s-%s`, sid, short), sid, nil
}

type winPipeListener struct {
	pipeName string
	sd       *windows.SECURITY_DESCRIPTOR
	mu       sync.Mutex
	closed   bool
	waiting  windows.Handle
}

func listenPlatform(dataDir string) (platformListener, error) {
	pipeName, sid, err := EndpointFor(dataDir)
	if err != nil {
		return nil, err
	}
	// DACL 仅允许当前用户 SID 完全访问 (D:P(A;;GA;;;<SID>))，且拒绝远程客户端
	sddl := fmt.Sprintf("D:P(A;;GA;;;%s)", sid)
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, fmt.Errorf("构建命名管道安全描述符失败: %w", err)
	}
	ln := &winPipeListener{
		pipeName: pipeName,
		sd:       sd,
	}
	h, err := ln.newPipeInstance()
	if err != nil {
		return nil, err
	}
	ln.waiting = h
	return ln, nil
}

func (l *winPipeListener) newPipeInstance() (windows.Handle, error) {
	namePtr, err := windows.UTF16PtrFromString(l.pipeName)
	if err != nil {
		return windows.InvalidHandle, err
	}
	sa := windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: l.sd,
		InheritHandle:      0,
	}
	r1, _, e1 := procCreateNamedPipe.Call(
		uintptr(unsafe.Pointer(namePtr)),
		uintptr(pipeAccessDuplex),
		uintptr(pipeTypeByte|pipeReadmodeByte|pipeWait|pipeRejectRemoteClient),
		uintptr(pipeUnlimitedInstances),
		65536,
		65536,
		0,
		uintptr(unsafe.Pointer(&sa)),
	)
	h := windows.Handle(r1)
	if h == windows.InvalidHandle {
		return windows.InvalidHandle, fmt.Errorf("CreateNamedPipe 失败 (%s): %w", l.pipeName, e1)
	}
	return h, nil
}

func (l *winPipeListener) Accept() (io.ReadWriteCloser, error) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, netErrClosed
	}
	h := l.waiting
	if h == 0 || h == windows.InvalidHandle {
		var err error
		h, err = l.newPipeInstance()
		if err != nil {
			l.mu.Unlock()
			return nil, err
		}
		l.waiting = h
	}
	l.mu.Unlock()

	r1, _, e1 := procConnectPipe.Call(uintptr(h), 0)
	if r1 == 0 && !errors.Is(e1, windows.ERROR_PIPE_CONNECTED) {
		l.mu.Lock()
		own := l.waiting == h
		if own {
			l.waiting = 0
		}
		closed := l.closed
		l.mu.Unlock()
		if own {
			_ = windows.CloseHandle(h)
		}
		if closed {
			return nil, netErrClosed
		}
		return nil, e1
	}

	l.mu.Lock()
	if l.closed {
		own := l.waiting == h
		if own {
			l.waiting = 0
		}
		l.mu.Unlock()
		if own {
			_, _, _ = procDisconnectPipe.Call(uintptr(h))
			_ = windows.CloseHandle(h)
		}
		return nil, netErrClosed
	}
	nextH, nextErr := l.newPipeInstance()
	if nextErr == nil {
		l.waiting = nextH
	} else {
		l.waiting = 0
	}
	l.mu.Unlock()

	return &winPipeConn{h: h, serverSide: true}, nil
}

func (l *winPipeListener) Close() error {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil
	}
	l.closed = true
	pipeName := l.pipeName
	l.mu.Unlock()

	// 自连一次唤醒阻塞中的 ConnectNamedPipe
	if namePtr, err := windows.UTF16PtrFromString(pipeName); err == nil {
		dh, dErr := windows.CreateFile(namePtr, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, 0, 0)
		if dErr == nil {
			_ = windows.CloseHandle(dh)
		}
	}
	l.mu.Lock()
	h := l.waiting
	if h != 0 && h != windows.InvalidHandle {
		l.waiting = 0
	}
	l.mu.Unlock()
	if h != 0 && h != windows.InvalidHandle {
		_ = windows.CloseHandle(h)
	}
	return nil
}

func (l *winPipeListener) Endpoint() string {
	return l.pipeName
}

var netErrClosed = errors.New("ipc listener closed")

func dialPlatform(ctx context.Context, dataDir string) (io.ReadWriteCloser, error) {
	pipeName, _, err := EndpointFor(dataDir)
	if err != nil {
		return nil, err
	}
	namePtr, err := windows.UTF16PtrFromString(pipeName)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(3 * time.Second)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	for {
		h, cErr := windows.CreateFile(
			namePtr,
			windows.GENERIC_READ|windows.GENERIC_WRITE,
			0,
			nil,
			windows.OPEN_EXISTING,
			0,
			0,
		)
		if cErr == nil {
			return &winPipeConn{h: h, serverSide: false}, nil
		}
		if errors.Is(cErr, windows.ERROR_PIPE_BUSY) {
			_, _, _ = procWaitNamedPipe.Call(uintptr(unsafe.Pointer(namePtr)), 250)
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("无法连接本机 Berth 守护进程 (%s): %w", pipeName, cErr)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(60 * time.Millisecond):
		}
	}
}

type winPipeConn struct {
	mu         sync.Mutex
	h          windows.Handle
	serverSide bool
	closed     bool
}

func (c *winPipeConn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	var n uint32
	err := windows.ReadFile(c.h, p, &n, nil)
	if err != nil {
		if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_PIPE_NOT_CONNECTED) {
			return int(n), io.EOF
		}
		return int(n), err
	}
	if n == 0 {
		return 0, io.EOF
	}
	return int(n), nil
}

func (c *winPipeConn) Write(p []byte) (int, error) {
	total := 0
	for total < len(p) {
		var n uint32
		if err := windows.WriteFile(c.h, p[total:], &n, nil); err != nil {
			return total + int(n), err
		}
		total += int(n)
	}
	return total, nil
}

func (c *winPipeConn) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	_ = windows.CancelIoEx(c.h, nil)
	if c.serverSide {
		_ = windows.FlushFileBuffers(c.h)
		_, _, _ = procDisconnectPipe.Call(uintptr(c.h))
	}
	return windows.CloseHandle(c.h)
}
