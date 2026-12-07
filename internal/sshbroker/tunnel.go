package sshbroker

import (
	"context"
	"fmt"
	"io"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type TunnelSpec struct {
	HostID     string `json:"host_id"`
	LocalPort  int    `json:"local_port,omitempty"`
	RemoteHost string `json:"remote_host,omitempty"`
	RemotePort int    `json:"remote_port"`
	Label      string `json:"label,omitempty"`
}

type TunnelView struct {
	ID               string `json:"id"`
	HostID           string `json:"host_id"`
	HostName         string `json:"host_name"`
	LocalAddr        string `json:"local_addr"`
	LocalPort        int    `json:"local_port"`
	RemoteAddr       string `json:"remote_addr"`
	RemotePort       int    `json:"remote_port"`
	Label            string `json:"label,omitempty"`
	ActiveConns      int32  `json:"active_conns"`
	BytesTransferred int64  `json:"bytes_transferred"`
	StartedAt        string `json:"started_at"`
	LastError        string `json:"last_error,omitempty"`
}

type localTunnel struct {
	id          string
	hostID      string
	hostName    string
	localPort   int
	localAddr   string
	remoteAddr  string
	remotePort  int
	label       string
	startedAt   string
	listener    net.Listener
	cancel      context.CancelFunc
	activeConns atomic.Int32
	bytesMoved  atomic.Int64
	errMu       sync.RWMutex
	lastErr     string
	closeOnce   sync.Once
}

func (lt *localTunnel) setLastError(msg string) {
	lt.errMu.Lock()
	lt.lastErr = msg
	lt.errMu.Unlock()
}

func (lt *localTunnel) view() TunnelView {
	lt.errMu.RLock()
	lastErr := lt.lastErr
	lt.errMu.RUnlock()
	return TunnelView{
		ID:               lt.id,
		HostID:           lt.hostID,
		HostName:         lt.hostName,
		LocalAddr:        lt.localAddr,
		LocalPort:        lt.localPort,
		RemoteAddr:       lt.remoteAddr,
		RemotePort:       lt.remotePort,
		Label:            lt.label,
		ActiveConns:      lt.activeConns.Load(),
		BytesTransferred: lt.bytesMoved.Load(),
		StartedAt:        lt.startedAt,
		LastError:        lastErr,
	}
}

func (lt *localTunnel) stop() {
	if lt == nil {
		return
	}
	lt.closeOnce.Do(func() {
		if lt.cancel != nil {
			lt.cancel()
		}
		if lt.listener != nil {
			_ = lt.listener.Close()
		}
	})
}

// StartTunnel opens a loopback-only (127.0.0.1) TCP port forward to a remote address over the pooled SSH connection.
func (m *Manager) StartTunnel(ctx context.Context, spec TunnelSpec, tok safety.ConfirmToken) (TunnelView, error) {
	ctx, span := m.tel.StartFlow(ctx, "转发远程端口")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(spec.HostID)
	if err != nil {
		retErr = err
		return TunnelView{}, err
	}
	if err := m.requireHostConfirm(h, tok, "开启 SSH 本地端口转发 (127.0.0.1)"); err != nil {
		retErr = err
		return TunnelView{}, err
	}
	if spec.RemotePort <= 0 || spec.RemotePort > 65535 {
		retErr = safety.NewInvalidError("远端目标端口必须在 1–65535 之间")
		return TunnelView{}, retErr
	}
	if spec.LocalPort < 0 || spec.LocalPort > 65535 {
		retErr = safety.NewInvalidError("本地监听端口必须在 0–65535 之间")
		return TunnelView{}, retErr
	}
	remoteHost := strings.TrimSpace(spec.RemoteHost)
	if remoteHost == "" || remoteHost == "0.0.0.0" || remoteHost == "*" || remoteHost == "::" {
		remoteHost = "127.0.0.1"
	}
	if err := validateSSHField(remoteHost, "远端转发目标地址", true); err != nil {
		retErr = err
		return TunnelView{}, err
	}

	// Ensure SSH connection to host works before binding local port
	pc, _, err := m.acquireClient(ctx, h)
	if err != nil {
		retErr = err
		return TunnelView{}, err
	}
	m.releaseClient(pc, false)

	bindAddr := net.JoinHostPort("127.0.0.1", strconv.Itoa(spec.LocalPort))
	ln, err := net.Listen("tcp", bindAddr)
	if err != nil && spec.LocalPort != 0 {
		retErr = safety.NewBlockedError("tunnel_port_busy", fmt.Sprintf("本地回环端口 %s 已被占用: %v", bindAddr, err))
		return TunnelView{}, retErr
	}
	if err != nil {
		retErr = fmt.Errorf("监听本地回环端口失败: %w", err)
		return TunnelView{}, retErr
	}

	actualPort := spec.LocalPort
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		actualPort = tcpAddr.Port
	}
	localAddr := net.JoinHostPort("127.0.0.1", strconv.Itoa(actualPort))
	remoteAddr := net.JoinHostPort(remoteHost, strconv.Itoa(spec.RemotePort))
	hexID, _ := safety.RandomHex(6)
	if hexID == "" {
		hexID = strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	label := strings.TrimSpace(spec.Label)
	if label == "" {
		label = fmt.Sprintf("%s:%d", h.Name, spec.RemotePort)
	}

	tunCtx, cancel := context.WithCancel(context.Background())
	lt := &localTunnel{
		id:         "tun-" + hexID,
		hostID:     h.ID,
		hostName:   h.Name,
		localPort:  actualPort,
		localAddr:  localAddr,
		remoteAddr: remoteAddr,
		remotePort: spec.RemotePort,
		label:      label,
		startedAt:  time.Now().UTC().Format(time.RFC3339),
		listener:   ln,
		cancel:     cancel,
	}

	m.tunnelMu.Lock()
	if m.tunnels == nil {
		m.tunnels = map[string]*localTunnel{}
	}
	m.tunnels[lt.id] = lt
	m.tunnelMu.Unlock()

	go m.acceptTunnelLoop(tunCtx, lt)

	m.tel.Audit(ctx, "转发远程端口", "ssh_tunnel_start", h.ID, "ok", map[string]string{
		"local":  localAddr,
		"remote": remoteAddr,
	})
	return lt.view(), nil
}

func (m *Manager) acceptTunnelLoop(ctx context.Context, lt *localTunnel) {
	for {
		localConn, err := lt.listener.Accept()
		if err != nil {
			select {
			case <-ctx.Done():
				return
			default:
				lt.setLastError(err.Error())
				return
			}
		}
		go m.handleTunnelConn(ctx, lt, localConn)
	}
}

func (m *Manager) handleTunnelConn(ctx context.Context, lt *localTunnel, localConn net.Conn) {
	lt.activeConns.Add(1)
	defer func() {
		lt.activeConns.Add(-1)
		_ = localConn.Close()
	}()

	h, err := m.findHost(lt.hostID)
	if err != nil {
		lt.setLastError(err.Error())
		return
	}

	var remoteConn net.Conn
	var pc *pooledConn
	for attempt := 0; attempt < 2; attempt++ {
		dctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		var reused bool
		pc, reused, err = m.acquireClient(dctx, h)
		if err != nil {
			cancel()
			lt.setLastError(err.Error())
			return
		}
		remoteConn, err = dialViaSSHClient(dctx, pc.client, lt.remoteAddr)
		cancel()
		if err == nil {
			break
		}
		m.releaseClient(pc, reused && attempt == 0)
		pc = nil
		if !reused || attempt > 0 {
			lt.setLastError(fmt.Sprintf("连接远端 %s 失败: %v", lt.remoteAddr, err))
			return
		}
	}
	if pc != nil {
		defer m.releaseClient(pc, false)
	}
	if remoteConn == nil {
		return
	}
	defer func() { _ = remoteConn.Close() }()
	lt.setLastError("")

	type halfCloser interface {
		CloseWrite() error
	}
	var wg sync.WaitGroup
	wg.Add(2)
	pipe := func(dst net.Conn, src net.Conn) {
		defer wg.Done()
		n, _ := io.Copy(dst, src)
		if n > 0 {
			lt.bytesMoved.Add(n)
		}
		if hc, ok := dst.(halfCloser); ok {
			_ = hc.CloseWrite()
		} else {
			_ = dst.Close()
		}
	}
	go pipe(remoteConn, localConn)
	go pipe(localConn, remoteConn)
	wg.Wait()
}

// ListTunnels returns all active local port-forwarding rules.
func (m *Manager) ListTunnels() []TunnelView {
	m.tunnelMu.Lock()
	list := make([]TunnelView, 0, len(m.tunnels))
	for _, lt := range m.tunnels {
		list = append(list, lt.view())
	}
	m.tunnelMu.Unlock()
	sort.Slice(list, func(i, j int) bool {
		if list[i].HostName != list[j].HostName {
			return list[i].HostName < list[j].HostName
		}
		return list[i].LocalPort < list[j].LocalPort
	})
	return list
}

// StopTunnel closes an active local port-forwarding listener.
func (m *Manager) StopTunnel(id string) error {
	m.tunnelMu.Lock()
	lt := m.tunnels[strings.TrimSpace(id)]
	delete(m.tunnels, strings.TrimSpace(id))
	m.tunnelMu.Unlock()
	if lt == nil {
		return nil
	}
	lt.stop()
	return nil
}

func (m *Manager) closeAllTunnels() {
	m.tunnelMu.Lock()
	var all []*localTunnel
	for id, lt := range m.tunnels {
		all = append(all, lt)
		delete(m.tunnels, id)
	}
	m.tunnelMu.Unlock()
	for _, lt := range all {
		lt.stop()
	}
}
