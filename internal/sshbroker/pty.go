package sshbroker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
)

const (
	ptyRingBufferCap = 64 * 1024
	ptyMaxIdleAge    = 8 * time.Hour
)

type TerminalSessionInfo struct {
	SessionID    string `json:"session_id"`
	HostID       string `json:"host_id"`
	HostLabel    string `json:"host_label"`
	Container    string `json:"container,omitempty"`
	Cols         int    `json:"cols,omitempty"`
	Rows         int    `json:"rows,omitempty"`
	StartedAt    string `json:"started_at,omitempty"`
	LastActiveAt string `json:"last_active_at,omitempty"`
}

type TerminalAttachResult struct {
	Session TerminalSessionInfo `json:"session"`
	Replay  string              `json:"replay"`
}

type RemoteServiceItem struct {
	Unit        string `json:"unit"`
	Load        string `json:"load"`
	Active      string `json:"active"`
	Sub         string `json:"sub"`
	Enabled     string `json:"enabled,omitempty"`
	Description string `json:"description"`
}

type RemoteContainerItem struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Image      string `json:"image"`
	State      string `json:"state"`
	Status     string `json:"status"`
	Ports      string `json:"ports"`
	CPUPercent string `json:"cpu_pct,omitempty"`
	MemUsage   string `json:"mem_usage,omitempty"`
	Stack      string `json:"stack,omitempty"`
}

type RemotePortItem struct {
	Proto     string `json:"proto"`
	LocalAddr string `json:"local_addr"`
	Port      int    `json:"port"`
	Process   string `json:"process"`
}

type HostOpsSnapshot struct {
	HostID     string                `json:"host_id"`
	SampledAt  string                `json:"sampled_at"`
	Services   []RemoteServiceItem   `json:"services"`
	Containers []RemoteContainerItem `json:"containers"`
	Ports      []RemotePortItem      `json:"ports"`
}

type terminalSession struct {
	id             string
	hostID         string
	hostLabel      string
	container      string
	cols           int
	rows           int
	startedAt      time.Time
	lastActiveUnix atomic.Int64
	pc             *pooledConn
	sess           *gossh.Session
	stdin          io.WriteCloser
	writeMu        sync.Mutex
	cbMu           sync.Mutex
	onData         func(sessionID, data string)
	onExit         func(sessionID, errStr string)
	ringMu         sync.Mutex
	ring           []byte
	closeOnce      sync.Once
	releaseOnce    sync.Once
	closedByClient atomic.Bool
}

func (ts *terminalSession) appendRing(chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	ts.lastActiveUnix.Store(time.Now().Unix())
	ts.ringMu.Lock()
	defer ts.ringMu.Unlock()
	if len(chunk) >= ptyRingBufferCap {
		trimmed := chunk[len(chunk)-ptyRingBufferCap:]
		for len(trimmed) > 0 && !utf8.Valid(trimmed) {
			trimmed = trimmed[1:]
		}
		ts.ring = append(ts.ring[:0], trimmed...)
		return
	}
	if len(ts.ring)+len(chunk) > ptyRingBufferCap {
		drop := len(ts.ring) + len(chunk) - ptyRingBufferCap
		rest := ts.ring[drop:]
		for len(rest) > 0 && !utf8.Valid(rest) {
			rest = rest[1:]
		}
		ts.ring = append(append([]byte(nil), rest...), chunk...)
		return
	}
	ts.ring = append(ts.ring, chunk...)
}

func (ts *terminalSession) snapshotReplay() string {
	ts.ringMu.Lock()
	defer ts.ringMu.Unlock()
	return string(ts.ring)
}

func (ts *terminalSession) info() TerminalSessionInfo {
	la := time.Unix(ts.lastActiveUnix.Load(), 0).UTC().Format(time.RFC3339)
	return TerminalSessionInfo{
		SessionID:    ts.id,
		HostID:       ts.hostID,
		HostLabel:    ts.hostLabel,
		Container:    ts.container,
		Cols:         ts.cols,
		Rows:         ts.rows,
		StartedAt:    ts.startedAt.UTC().Format(time.RFC3339),
		LastActiveAt: la,
	}
}

func (ts *terminalSession) closeStreams() {
	if ts == nil {
		return
	}
	ts.closeOnce.Do(func() {
		if ts.stdin != nil {
			_ = ts.stdin.Close()
		}
		if ts.sess != nil {
			_ = ts.sess.Close()
		}
	})
}

var (
	termSeq           atomic.Uint64
	unitTargetPattern = regexp.MustCompile(`^[a-zA-Z0-9_.@-]{1,128}$`)
)

func nextTerminalSessionID() string {
	if hexID, err := safety.RandomHex(8); err == nil && hexID != "" {
		return "term-" + hexID
	}
	return "term-" + strconv.FormatUint(termSeq.Add(1), 10)
}

// OpenTerminal opens an interactive xterm-256color PTY shell over the host's pooled SSH connection.
func (m *Manager) OpenTerminal(
	ctx context.Context,
	idOrName string,
	cols, rows int,
	tok safety.ConfirmToken,
	onData func(sessionID, data string),
	onExit func(sessionID, errStr string),
) (TerminalSessionInfo, error) {
	ctx, span := m.tel.StartFlow(ctx, "打开 SSH 交互终端")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return TerminalSessionInfo{}, err
	}
	if err := validateSSHField(h.Host, "远程主机地址", true); err != nil {
		retErr = err
		return TerminalSessionInfo{}, err
	}
	if err := validateSSHField(h.User, "SSH 用户名", true); err != nil {
		retErr = err
		return TerminalSessionInfo{}, err
	}
	if (h.RequireConfirm || h.EnvTag == "prod") && !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "打开生产/受保护主机交互终端"); err != nil {
			retErr = err
			return TerminalSessionInfo{}, err
		}
	}
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}

	var pc *pooledConn
	var sess *gossh.Session
	for attempt := 0; attempt < 2; attempt++ {
		var reused bool
		pc, reused, err = m.acquireClient(ctx, h)
		if err != nil {
			retErr = err
			return TerminalSessionInfo{}, err
		}
		sess, err = pc.client.NewSession()
		if err == nil {
			break
		}
		m.releaseClient(pc, true)
		pc = nil
		if reused && attempt == 0 {
			m.poolMu.Lock()
			m.reconnects++
			m.poolMu.Unlock()
			continue
		}
		retErr = err
		return TerminalSessionInfo{}, err
	}

	cleanupOnErr := func(e error) (TerminalSessionInfo, error) {
		if sess != nil {
			_ = sess.Close()
		}
		if pc != nil {
			m.releaseClient(pc, false)
		}
		retErr = e
		return TerminalSessionInfo{}, e
	}

	modes := gossh.TerminalModes{
		gossh.ECHO:          1,
		gossh.TTY_OP_ISPEED: 14400,
		gossh.TTY_OP_OSPEED: 14400,
	}
	if err := sess.RequestPty("xterm-256color", rows, cols, modes); err != nil {
		return cleanupOnErr(fmt.Errorf("请求远程 PTY 失败: %w", err))
	}
	stdin, err := sess.StdinPipe()
	if err != nil {
		return cleanupOnErr(fmt.Errorf("打开终端标准输入失败: %w", err))
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		return cleanupOnErr(fmt.Errorf("打开终端标准输出失败: %w", err))
	}
	stderr, err := sess.StderrPipe()
	if err != nil {
		return cleanupOnErr(fmt.Errorf("打开终端标准错误失败: %w", err))
	}

	sessionID := nextTerminalSessionID()
	now := time.Now()
	ts := &terminalSession{
		id:        sessionID,
		hostID:    h.ID,
		hostLabel: h.Name,
		cols:      cols,
		rows:      rows,
		startedAt: now,
		pc:        pc,
		sess:      sess,
		stdin:     stdin,
		onData:    onData,
		onExit:    onExit,
	}
	ts.lastActiveUnix.Store(now.Unix())

	m.poolMu.Lock()
	poolClosed := m.closed
	m.poolMu.Unlock()
	if poolClosed {
		return cleanupOnErr(safety.NewBlockedError("ssh_pool_closed", "SSH 连接池已关闭"))
	}

	m.termMu.Lock()
	if m.terms == nil {
		m.terms = map[string]*terminalSession{}
	}
	m.terms[sessionID] = ts
	m.termMu.Unlock()

	if err := sess.Shell(); err != nil {
		m.termMu.Lock()
		delete(m.terms, sessionID)
		m.termMu.Unlock()
		return cleanupOnErr(fmt.Errorf("启动远程 Shell 失败: %w", err))
	}

	var pipeWG sync.WaitGroup
	pipeWG.Add(2)
	pump := func(r io.Reader) {
		defer pipeWG.Done()
		buf := make([]byte, 4096)
		for {
			n, rErr := r.Read(buf)
			if n > 0 {
				rawChunk := append([]byte(nil), buf[:n]...)
				ts.appendRing(rawChunk)
				chunk := string(rawChunk)
				ts.cbMu.Lock()
				cb := ts.onData
				ts.cbMu.Unlock()
				if cb != nil {
					cb(sessionID, chunk)
				}
			}
			if rErr != nil {
				return
			}
		}
	}
	go pump(stdout)
	go pump(stderr)

	go func() {
		pipeWG.Wait()
		waitErr := sess.Wait()

		m.termMu.Lock()
		if cur, ok := m.terms[sessionID]; ok && cur == ts {
			delete(m.terms, sessionID)
		}
		m.termMu.Unlock()

		ts.closeStreams()
		ts.releaseOnce.Do(func() {
			m.releaseClient(pc, false)
		})

		errStr := ""
		if waitErr != nil {
			var missingErr *gossh.ExitMissingError
			if ts.closedByClient.Load() && (errors.Is(waitErr, io.EOF) || errors.As(waitErr, &missingErr)) {
				errStr = ""
			} else {
				errStr = waitErr.Error()
			}
		}
		ts.cbMu.Lock()
		exitCb := ts.onExit
		ts.cbMu.Unlock()
		if exitCb != nil {
			exitCb(sessionID, errStr)
		}
	}()

	m.tel.Audit(ctx, "打开 SSH 交互终端", "ssh_pty_open", h.ID, "ok", map[string]string{
		"session_id": sessionID,
	})
	return ts.info(), nil
}

// ListTerminals returns all daemon-held interactive PTY sessions (surviving UI view switches and window close-to-tray).
func (m *Manager) ListTerminals() []TerminalSessionInfo {
	now := time.Now()
	m.termMu.Lock()
	var stale []*terminalSession
	out := make([]TerminalSessionInfo, 0, len(m.terms))
	for id, ts := range m.terms {
		if now.Sub(time.Unix(ts.lastActiveUnix.Load(), 0)) > ptyMaxIdleAge {
			stale = append(stale, ts)
			delete(m.terms, id)
			continue
		}
		out = append(out, ts.info())
	}
	m.termMu.Unlock()
	for _, ts := range stale {
		ts.closedByClient.Store(true)
		ts.closeStreams()
	}
	return out
}

// AttachTerminal rebinds an existing daemon-managed PTY session and returns its 64KB scrollback ring buffer for seamless UI re-mount or window popout.
func (m *Manager) AttachTerminal(
	sessionID string,
	cols, rows int,
	onData func(sessionID, data string),
	onExit func(sessionID, errStr string),
) (TerminalAttachResult, error) {
	ts, err := m.getTerminal(sessionID)
	if err != nil {
		return TerminalAttachResult{}, err
	}
	if onData != nil || onExit != nil {
		ts.cbMu.Lock()
		if onData != nil {
			ts.onData = onData
		}
		if onExit != nil {
			ts.onExit = onExit
		}
		ts.cbMu.Unlock()
	}
	if cols > 0 && rows > 0 && (cols != ts.cols || rows != ts.rows) {
		ts.cols = cols
		ts.rows = rows
		_ = ts.sess.WindowChange(rows, cols)
	}
	return TerminalAttachResult{
		Session: ts.info(),
		Replay:  ts.snapshotReplay(),
	}, nil
}

// OpenContainerTerminal opens an interactive PTY on the host and immediately attaches into the target Docker container shell.
func (m *Manager) OpenContainerTerminal(
	ctx context.Context,
	idOrName, container string,
	cols, rows int,
	tok safety.ConfirmToken,
	onData func(sessionID, data string),
	onExit func(sessionID, errStr string),
) (TerminalSessionInfo, error) {
	container = strings.TrimSpace(container)
	if container == "" || strings.HasPrefix(container, "-") || !unitTargetPattern.MatchString(container) {
		return TerminalSessionInfo{}, safety.NewInvalidError("无效容器名称")
	}
	info, err := m.OpenTerminal(ctx, idOrName, cols, rows, tok, onData, onExit)
	if err != nil {
		return TerminalSessionInfo{}, err
	}
	if ts, gErr := m.getTerminal(info.SessionID); gErr == nil {
		ts.container = container
		info = ts.info()
	}
	enterCmd := fmt.Sprintf("docker exec -it %s /bin/bash 2>/dev/null || docker exec -it %s /bin/sh\n", shellQuotePOSIX(container), shellQuotePOSIX(container))
	_ = m.WriteTerminal(info.SessionID, enterCmd)
	return info, nil
}

func (m *Manager) getTerminal(sessionID string) (*terminalSession, error) {
	m.termMu.Lock()
	ts := m.terms[sessionID]
	m.termMu.Unlock()
	if ts == nil {
		return nil, safety.NewInvalidError("终端会话不存在或已关闭")
	}
	return ts, nil
}

// WriteTerminal forwards input bytes from the UI terminal to the remote PTY stdin.
func (m *Manager) WriteTerminal(sessionID string, data string) error {
	ts, err := m.getTerminal(sessionID)
	if err != nil {
		return err
	}
	ts.writeMu.Lock()
	defer ts.writeMu.Unlock()
	if ts.closedByClient.Load() {
		return safety.NewInvalidError("终端会话已关闭")
	}
	_, wErr := ts.stdin.Write([]byte(data))
	return wErr
}

// ResizeTerminal updates the remote PTY dimensions via SSH window-change request.
func (m *Manager) ResizeTerminal(sessionID string, cols, rows int) error {
	if cols <= 0 || rows <= 0 {
		return safety.NewInvalidError("终端行列尺寸必须大于 0")
	}
	ts, err := m.getTerminal(sessionID)
	if err != nil {
		return err
	}
	return ts.sess.WindowChange(rows, cols)
}

// CloseTerminal closes an active PTY session idempotently.
func (m *Manager) CloseTerminal(sessionID string) error {
	m.termMu.Lock()
	ts := m.terms[sessionID]
	delete(m.terms, sessionID)
	m.termMu.Unlock()
	if ts == nil {
		return nil
	}
	ts.closedByClient.Store(true)
	ts.closeStreams()
	return nil
}

func (m *Manager) closeAllTerminals() {
	m.termMu.Lock()
	var list []*terminalSession
	for id, ts := range m.terms {
		list = append(list, ts)
		delete(m.terms, id)
	}
	m.termMu.Unlock()
	for _, ts := range list {
		ts.closedByClient.Store(true)
		ts.closeStreams()
	}
}

const inspectHostOpsScript = `sh -c '
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
printf "__BERTH_SERVICES__\n"
systemctl list-units --type=service --all --no-pager --no-legend --plain 2>/dev/null | head -n 120
printf "__BERTH_ENABLED__\n"
systemctl list-unit-files --type=service --no-pager --no-legend 2>/dev/null | head -n 200
printf "__BERTH_DOCKER__\n"
docker ps -a --format "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}\t{{.Ports}}\t{{.Label \"com.docker.compose.project\"}}" 2>/dev/null | head -n 100
printf "__BERTH_DOCKER_STATS__\n"
docker stats --no-stream --format "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}" 2>/dev/null | head -n 100
printf "__BERTH_PORTS__\n"
ss -tulnpH 2>/dev/null | head -n 100
'`

// InspectHostOps probes systemd services, Docker containers, and listening ports in one pooled command without a remote agent.
func (m *Manager) InspectHostOps(ctx context.Context, idOrName string) (HostOpsSnapshot, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return HostOpsSnapshot{}, err
	}
	ictx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, _, err := m.execViaPool(ictx, h, inspectHostOpsScript)
	if err != nil {
		return HostOpsSnapshot{}, err
	}
	return parseHostOpsOutput(h.ID, string(out)), nil
}

func parseHostOpsOutput(hostID, raw string) HostOpsSnapshot {
	snap := HostOpsSnapshot{
		HostID:     hostID,
		SampledAt:  time.Now().UTC().Format(time.RFC3339),
		Services:   []RemoteServiceItem{},
		Containers: []RemoteContainerItem{},
		Ports:      []RemotePortItem{},
	}

	section := ""
	enabledMap := map[string]string{}
	statsMap := map[string][2]string{}
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	for _, line := range strings.Split(normalized, "\n") {
		trimmed := strings.TrimSpace(line)
		switch trimmed {
		case "__BERTH_SERVICES__":
			section = "services"
			continue
		case "__BERTH_ENABLED__":
			section = "enabled"
			continue
		case "__BERTH_DOCKER__":
			section = "docker"
			continue
		case "__BERTH_DOCKER_STATS__":
			section = "docker_stats"
			continue
		case "__BERTH_PORTS__":
			section = "ports"
			continue
		}
		if trimmed == "" {
			continue
		}
		switch section {
		case "services":
			if item, ok := parseSystemdServiceLine(trimmed); ok {
				snap.Services = append(snap.Services, item)
			}
		case "enabled":
			fields := strings.Fields(trimmed)
			if len(fields) >= 2 {
				enabledMap[fields[0]] = fields[1]
			}
		case "docker":
			if item, ok := parseDockerContainerLine(trimmed); ok {
				snap.Containers = append(snap.Containers, item)
			}
		case "docker_stats":
			parts := strings.Split(trimmed, "\t")
			if len(parts) >= 3 {
				statsMap[strings.TrimSpace(parts[0])] = [2]string{strings.TrimSpace(parts[1]), strings.TrimSpace(parts[2])}
			}
		case "ports":
			if item, ok := parseSSPortLine(trimmed); ok {
				snap.Ports = append(snap.Ports, item)
			}
		}
	}
	for i := range snap.Services {
		if st, ok := enabledMap[snap.Services[i].Unit]; ok {
			snap.Services[i].Enabled = st
		}
	}
	for i := range snap.Containers {
		if st, ok := statsMap[snap.Containers[i].Name]; ok {
			snap.Containers[i].CPUPercent = st[0]
			snap.Containers[i].MemUsage = st[1]
		}
	}
	return snap
}

func parseSystemdServiceLine(line string) (RemoteServiceItem, bool) {
	clean := strings.TrimLeft(line, "●* \t")
	fields := strings.Fields(clean)
	if len(fields) < 4 {
		return RemoteServiceItem{}, false
	}
	desc := ""
	if len(fields) > 4 {
		desc = strings.Join(fields[4:], " ")
	}
	return RemoteServiceItem{
		Unit:        fields[0],
		Load:        fields[1],
		Active:      fields[2],
		Sub:         fields[3],
		Description: desc,
	}, true
}

func parseDockerContainerLine(line string) (RemoteContainerItem, bool) {
	parts := strings.Split(line, "\t")
	if len(parts) < 5 {
		return RemoteContainerItem{}, false
	}
	id := strings.TrimSpace(parts[0])
	name := strings.TrimSpace(parts[1])
	if id == "" || name == "" {
		return RemoteContainerItem{}, false
	}
	ports := ""
	if len(parts) >= 6 {
		ports = strings.TrimSpace(parts[5])
	}
	stack := ""
	if len(parts) >= 7 {
		stack = strings.TrimSpace(parts[6])
	}
	return RemoteContainerItem{
		ID:     id,
		Name:   name,
		Image:  strings.TrimSpace(parts[2]),
		State:  strings.TrimSpace(parts[3]),
		Status: strings.TrimSpace(parts[4]),
		Ports:  ports,
		Stack:  stack,
	}, true
}

func parseSSPortLine(line string) (RemotePortItem, bool) {
	fields := strings.Fields(line)
	if len(fields) < 5 {
		return RemotePortItem{}, false
	}
	proto := strings.ToLower(fields[0])
	if proto == "netid" || proto == "proto" {
		return RemotePortItem{}, false
	}
	localToken := fields[4]
	idx := strings.LastIndex(localToken, ":")
	if idx < 0 {
		return RemotePortItem{}, false
	}
	portStr := localToken[idx+1:]
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		return RemotePortItem{}, false
	}
	localAddr := localToken[:idx]
	if strings.HasPrefix(localAddr, "[") && strings.HasSuffix(localAddr, "]") && len(localAddr) >= 2 {
		localAddr = localAddr[1 : len(localAddr)-1]
	}
	proc := ""
	if len(fields) >= 7 {
		proc = extractSSProcessName(strings.Join(fields[6:], " "))
	}
	return RemotePortItem{
		Proto:     proto,
		LocalAddr: localAddr,
		Port:      port,
		Process:   proc,
	}, true
}

func extractSSProcessName(tail string) string {
	const marker = `users:(("`
	start := strings.Index(tail, marker)
	if start < 0 {
		return strings.TrimSpace(tail)
	}
	rest := tail[start+len(marker):]
	end := strings.IndexByte(rest, '"')
	if end < 0 {
		return strings.TrimSpace(tail)
	}
	return rest[:end]
}

// ControlHostUnit validates and runs a controlled start/stop/restart/reload command for systemd or docker units.
func (m *Manager) ControlHostUnit(ctx context.Context, idOrName, kind, action, target string, tok safety.ConfirmToken) (ExecResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "控制远程服务或容器")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	kind = strings.TrimSpace(kind)
	action = strings.TrimSpace(action)
	target = strings.TrimSpace(target)

	if kind != "systemd" && kind != "docker" {
		retErr = safety.NewInvalidError("不支持的运维控制类型: " + kind)
		return ExecResult{}, retErr
	}
	switch action {
	case "start", "stop", "restart", "reload", "enable", "disable", "rm":
	default:
		retErr = safety.NewInvalidError("不支持的运维控制动作: " + action)
		return ExecResult{}, retErr
	}
	if strings.HasPrefix(target, "-") || !unitTargetPattern.MatchString(target) {
		retErr = safety.NewInvalidError("目标服务或容器名称包含非法字符")
		return ExecResult{}, retErr
	}

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return ExecResult{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "控制远程服务或容器"); err != nil {
			retErr = err
			return ExecResult{}, err
		}
	}

	var cmd string
	if kind == "systemd" {
		if h.User == "root" {
			cmd = fmt.Sprintf("systemctl %s -- %s 2>&1", action, target)
		} else {
			cmd = fmt.Sprintf("sudo systemctl %s -- %s 2>&1", action, target)
		}
	} else {
		dockerAction := action
		if dockerAction == "reload" {
			dockerAction = "restart"
		}
		if h.User == "root" {
			cmd = fmt.Sprintf("docker %s -- %s 2>&1", dockerAction, target)
		} else {
			cmd = fmt.Sprintf("(docker %s -- %s 2>&1 || sudo docker %s -- %s 2>&1)", dockerAction, target, dockerAction, target)
		}
	}

	start := time.Now()
	outBytes, exitCode, err := m.execWithAutoSudo(ctx, h, cmd)
	if err != nil {
		retErr = err
		return ExecResult{}, err
	}
	res := ExecResult{
		HostID:     h.ID,
		HostLabel:  h.Name,
		Command:    cmd,
		ExitCode:   exitCode,
		Output:     string(outBytes),
		DurationMS: time.Since(start).Milliseconds(),
	}
	m.tel.Audit(ctx, "控制远程服务或容器", "ssh_ops_control", h.ID, "ok", map[string]string{
		"kind":   kind,
		"action": action,
		"target": target,
		"exit":   strconv.Itoa(exitCode),
	})
	return res, nil
}
