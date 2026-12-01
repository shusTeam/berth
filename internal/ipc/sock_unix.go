//go:build !windows

package ipc

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

func EndpointFor(dataDir string) string {
	sock := filepath.Join(dataDir, "state", "berth.sock")
	if len(sock) <= 96 {
		return sock
	}
	sum := sha256.Sum256([]byte(filepath.Clean(dataDir)))
	return fmt.Sprintf("/tmp/berth-%d-%s.sock", os.Getuid(), hex.EncodeToString(sum[:6]))
}

type unixListener struct {
	ln   *net.UnixListener
	path string
}

func listenPlatform(dataDir string) (platformListener, error) {
	sock := EndpointFor(dataDir)
	if err := os.MkdirAll(filepath.Dir(sock), 0o700); err != nil {
		return nil, err
	}
	_ = os.Remove(sock)
	addr, err := net.ResolveUnixAddr("unix", sock)
	if err != nil {
		return nil, err
	}
	ln, err := net.ListenUnix("unix", addr)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		_ = ln.Close()
		return nil, err
	}
	return &unixListener{ln: ln, path: sock}, nil
}

func (u *unixListener) Accept() (io.ReadWriteCloser, error) {
	conn, err := u.ln.AcceptUnix()
	if err != nil {
		return nil, err
	}
	rawConn, err := conn.SyscallConn()
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	var peerUID uint32
	var credErr error
	_ = rawConn.Control(func(fd uintptr) {
		cred, gErr := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		if gErr != nil {
			credErr = gErr
			return
		}
		peerUID = cred.Uid
	})
	if credErr == nil && peerUID != uint32(os.Getuid()) {
		_ = conn.Close()
		return nil, fmt.Errorf("拒绝非当前用户 (uid=%d) 的 IPC 连接", peerUID)
	}
	return conn, nil
}

func (u *unixListener) Close() error {
	err := u.ln.Close()
	_ = os.Remove(u.path)
	return err
}

func (u *unixListener) Endpoint() string {
	return u.path
}

func dialPlatform(ctx context.Context, dataDir string) (io.ReadWriteCloser, error) {
	sock := EndpointFor(dataDir)
	d := net.Dialer{Timeout: 3 * time.Second}
	return d.DialContext(ctx, "unix", sock)
}
