package sshbroker

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"berth/internal/monitor"
	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
)

const (
	maxPoolConns        = 16
	maxChannelsPerHost  = 8
	keepaliveInterval   = 30 * time.Second
	normalIdleTimeout   = 30 * time.Minute
	approvedIdleTimeout = 2 * time.Hour
)

type pooledConn struct {
	hostID       string
	client       *gossh.Client
	rawConn      net.Conn
	agentCloser  io.Closer
	jumpRelease  func()
	activeChans  int
	lastUsedAt   time.Time
	agentSession bool
	closeOnce    sync.Once
}

func (pc *pooledConn) close() {
	if pc == nil {
		return
	}
	pc.closeOnce.Do(func() {
		if pc.client != nil {
			_ = pc.client.Close()
		}
		if pc.agentCloser != nil {
			_ = pc.agentCloser.Close()
		}
		if pc.jumpRelease != nil {
			pc.jumpRelease()
		}
	})
}

type PoolStats struct {
	ActiveConnections int            `json:"active_connections"`
	MaxConnections    int            `json:"max_connections"`
	ActiveChannels    int            `json:"active_channels"`
	Reuses            int64          `json:"reuses"`
	Reconnects        int64          `json:"reconnects"`
	ProdApproved      bool           `json:"prod_approved"`
	ApprovalRemainSec int            `json:"approval_remain_sec"`
	ApprovalScope     string         `json:"approval_scope,omitempty"`
	ApprovedHosts     map[string]int `json:"approved_hosts,omitempty"`
}

type DiskMountUsage struct {
	Mount        string  `json:"mount"`
	UsedGB       float64 `json:"used_gb"`
	TotalGB      float64 `json:"total_gb"`
	Percent      int     `json:"pct"`
	PercentFloat float64 `json:"pct_float,omitempty"`
}

type RemotePanelInfo struct {
	Kind    string `json:"kind"`              // 1panel | bt-panel
	Label   string `json:"label"`             // 1Panel | 宝塔面板
	BaseDir string `json:"base_dir"`          // e.g. /opt/1panel or /www/server/panel
	Version string `json:"version,omitempty"` // e.g. v2.0.5
	Port    int    `json:"port,omitempty"`    // e.g. 8888 or 28096
	Active  bool   `json:"active"`
}

type ProbeTrendPoint struct {
	At         int64 `json:"at"`
	CPUPercent int   `json:"cpu_pct"`
	MemPercent int   `json:"mem_pct"`
	NetRxBps   int64 `json:"net_rx_bps"`
	NetTxBps   int64 `json:"net_tx_bps"`
	LatencyMS  int64 `json:"latency_ms"`
}

type netSampleState struct {
	at      time.Time
	rxBytes uint64
	txBytes uint64
}

type HostProbeSnapshot struct {
	HostID            string            `json:"host_id"`
	Reachable         bool              `json:"reachable"`
	LatencyMS         int64             `json:"latency_ms"`
	OS                string            `json:"os,omitempty"`
	DistroID          string            `json:"distro_id,omitempty"`
	Hostname          string            `json:"hostname,omitempty"`
	Kernel            string            `json:"kernel,omitempty"`
	Arch              string            `json:"arch,omitempty"`
	CPUModel          string            `json:"cpu_model,omitempty"`
	PrimaryIP         string            `json:"primary_ip,omitempty"`
	Timezone          string            `json:"timezone,omitempty"`
	TCPCongestion     string            `json:"tcp_congestion,omitempty"`
	Uptime            string            `json:"uptime,omitempty"`
	LoadAvg           string            `json:"load_avg,omitempty"`
	Load1             float64           `json:"load1"`
	Load5             float64           `json:"load5"`
	Load15            float64           `json:"load15"`
	CPUCores          int               `json:"cpu_cores,omitempty"`
	CPUPercent        int               `json:"cpu_pct"`
	CPUPercentFloat   float64           `json:"cpu_pct_float"`
	MemPercent        int               `json:"mem_pct"`
	MemPercentFloat   float64           `json:"mem_pct_float"`
	MemUsedMB         int               `json:"mem_used_mb,omitempty"`
	MemTotalMB        int               `json:"mem_total_mb,omitempty"`
	SwapUsedMB        int               `json:"swap_used_mb"`
	SwapTotalMB       int               `json:"swap_total_mb"`
	DiskPercent       int               `json:"disk_pct"`
	DiskPercentFloat  float64           `json:"disk_pct_float"`
	DiskUsedGB        float64           `json:"disk_used_gb,omitempty"`
	DiskTotalGB       float64           `json:"disk_total_gb,omitempty"`
	Disks             []DiskMountUsage  `json:"disks,omitempty"`
	NetRxBps          int64             `json:"net_rx_bps"`
	NetTxBps          int64             `json:"net_tx_bps"`
	NetRxTotalBytes   int64             `json:"net_rx_total_bytes,omitempty"`
	NetTxTotalBytes   int64             `json:"net_tx_total_bytes,omitempty"`
	RunningServices   int               `json:"running_services"`
	RunningContainers int               `json:"running_containers"`
	TotalContainers   int               `json:"total_containers"`
	ListeningPorts    int               `json:"listening_ports"`
	Panel             *RemotePanelInfo  `json:"panel,omitempty"`
	Capabilities      []string          `json:"capabilities"`
	SSHDPasswordAuth  *bool             `json:"sshd_password_auth,omitempty"`
	SSHPort           int               `json:"ssh_port,omitempty"`
	SecurityHint      string            `json:"security_hint,omitempty"`
	PendingHardenPort int               `json:"pending_harden_port,omitempty"`
	History           []ProbeTrendPoint `json:"history,omitempty"`
	Alert             string            `json:"alert,omitempty"`
	Failure           string            `json:"failure,omitempty"`
	HostKey           *HostKeyDetail    `json:"host_key,omitempty"`
	Connected         bool              `json:"connected"`
	SampledAt         string            `json:"sampled_at"`
}

func (m *Manager) Close() {
	select {
	case <-m.stopCh:
	default:
		close(m.stopCh)
	}
	m.closeAllTerminals()
	m.closeAllStatefulShells()
	m.closeAllTunnels()
	m.poolMu.Lock()
	m.closed = true
	var toClose []*pooledConn
	for id, pc := range m.pool {
		toClose = append(toClose, pc)
		delete(m.pool, id)
	}
	m.poolMu.Unlock()
	for _, pc := range toClose {
		pc.close()
	}
}

func (m *Manager) evictHost(id string) {
	if id == "" {
		return
	}
	m.closeStatefulShell(id)
	m.poolMu.Lock()
	pc := m.pool[id]
	delete(m.pool, id)
	delete(m.hostGrants, id)
	m.poolMu.Unlock()
	if pc != nil {
		pc.close()
	}
	m.probesMu.Lock()
	delete(m.probes, id)
	delete(m.netSamples, id)
	cb := m.onProbes
	snap := m.cloneProbesLocked()
	m.probesMu.Unlock()
	if cb != nil {
		cb(snap)
	}
}

func (m *Manager) SetOnProbesChange(fn func(map[string]HostProbeSnapshot)) {
	m.probesMu.Lock()
	m.onProbes = fn
	m.probesMu.Unlock()
}

func (m *Manager) cloneProbesLocked() map[string]HostProbeSnapshot {
	out := make(map[string]HostProbeSnapshot, len(m.probes))
	for k, v := range m.probes {
		out[k] = v
	}
	return out
}

func (m *Manager) CachedProbes() map[string]HostProbeSnapshot {
	m.probesMu.RLock()
	defer m.probesMu.RUnlock()
	return m.cloneProbesLocked()
}

func (m *Manager) evictClient(pc *pooledConn) {
	if pc == nil {
		return
	}
	m.poolMu.Lock()
	if cur, ok := m.pool[pc.hostID]; ok && cur == pc {
		delete(m.pool, pc.hostID)
	}
	m.poolMu.Unlock()
	pc.close()
}

func (m *Manager) GrantSessionApproval(minutes int, scope string, tok safety.ConfirmToken) (PoolStats, error) {
	if err := safety.RequireConfirmed(tok, "授予本会话生产主机临时批准"); err != nil {
		return m.Stats(), err
	}
	if minutes <= 0 || minutes > 240 {
		minutes = 30
	}
	until := time.Now().Add(time.Duration(minutes) * time.Minute)
	trimmed := strings.TrimSpace(scope)
	if trimmed == "" {
		trimmed = "session"
	}

	var hostIDs []string
	grantGlobal := false
	switch {
	case trimmed == "session" || trimmed == "agent" || trimmed == "*" || trimmed == "all":
		grantGlobal = true
	case strings.HasPrefix(trimmed, "hosts:"):
		rawList := strings.TrimSpace(strings.TrimPrefix(trimmed, "hosts:"))
		if rawList == "" {
			return m.Stats(), safety.NewInvalidError("hosts: 作用域不能为空，请指定主机 ID 或名称")
		}
		seen := make(map[string]struct{})
		for _, raw := range strings.Split(rawList, ",") {
			part := strings.TrimSpace(raw)
			if part == "" {
				return m.Stats(), safety.NewInvalidError("hosts: 作用域包含空的主机标识")
			}
			h, fErr := m.findHost(part)
			if fErr != nil {
				return m.Stats(), safety.NewInvalidError(fmt.Sprintf("hosts: 未找到主机 %q: %v", part, fErr))
			}
			if _, ok := seen[h.ID]; !ok {
				seen[h.ID] = struct{}{}
				hostIDs = append(hostIDs, h.ID)
			}
		}
	case strings.HasPrefix(trimmed, "host:"):
		target := strings.TrimSpace(strings.TrimPrefix(trimmed, "host:"))
		if target == "" {
			return m.Stats(), safety.NewInvalidError("host: 作用域不能为空，请指定主机 ID 或名称")
		}
		h, fErr := m.findHost(target)
		if fErr != nil {
			return m.Stats(), safety.NewInvalidError(fmt.Sprintf("host: 未找到主机 %q: %v", target, fErr))
		}
		hostIDs = []string{h.ID}
	default:
		h, fErr := m.findHost(trimmed)
		if fErr != nil {
			return m.Stats(), safety.NewInvalidError(fmt.Sprintf("未知的会话授权作用域 %q: %v", trimmed, fErr))
		}
		hostIDs = []string{h.ID}
	}

	m.poolMu.Lock()
	if m.hostGrants == nil {
		m.hostGrants = map[string]time.Time{}
	}
	if grantGlobal {
		m.grantUntil = until
		m.grantScope = trimmed
	} else {
		for _, hid := range hostIDs {
			m.hostGrants[hid] = until
		}
	}
	m.poolMu.Unlock()
	return m.Stats(), nil
}

func (m *Manager) RevokeSessionApproval(scope ...string) PoolStats {
	rawScope := ""
	if len(scope) > 0 {
		rawScope = strings.TrimSpace(scope[0])
	}
	revokeGlobal := rawScope == "" || rawScope == "all" || rawScope == "*" || rawScope == "session" || rawScope == "agent"
	var revokeIDs []string
	if !revokeGlobal {
		switch {
		case strings.HasPrefix(rawScope, "hosts:"):
			rawList := strings.TrimSpace(strings.TrimPrefix(rawScope, "hosts:"))
			if rawList != "" {
				for _, raw := range strings.Split(rawList, ",") {
					part := strings.TrimSpace(raw)
					if part == "" {
						continue
					}
					if h, err := m.findHost(part); err == nil {
						revokeIDs = append(revokeIDs, h.ID)
					} else {
						revokeIDs = append(revokeIDs, part)
					}
				}
			}
		case strings.HasPrefix(rawScope, "host:"):
			target := strings.TrimSpace(strings.TrimPrefix(rawScope, "host:"))
			if target != "" {
				if h, err := m.findHost(target); err == nil {
					revokeIDs = append(revokeIDs, h.ID)
				} else {
					revokeIDs = append(revokeIDs, target)
				}
			}
		default:
			if h, err := m.findHost(rawScope); err == nil {
				revokeIDs = append(revokeIDs, h.ID)
			} else {
				revokeIDs = append(revokeIDs, rawScope)
			}
		}
	}

	m.poolMu.Lock()
	if revokeGlobal {
		m.grantUntil = time.Time{}
		m.grantScope = ""
		clear(m.hostGrants)
	} else {
		for _, id := range revokeIDs {
			delete(m.hostGrants, id)
		}
	}
	m.poolMu.Unlock()
	return m.Stats()
}

// requireHostConfirm 统一按目标主机核验操作授权（有效单机/会话批准或本次确认凭证）。
func (m *Manager) requireHostConfirm(h HostEntry, tok safety.ConfirmToken, action string) error {
	if m.HasActiveApprovalFor(h.ID) {
		return nil
	}
	return safety.RequireConfirmed(tok, action)
}

func (m *Manager) approvalStatusLocked(hostID string) (bool, int) {
	now := time.Now()
	bestRem := 0
	approved := false
	if !m.grantUntil.IsZero() && now.Before(m.grantUntil) {
		approved = true
		bestRem = int(m.grantUntil.Sub(now).Seconds())
	}
	if hostID != "" && m.hostGrants != nil {
		if u, ok := m.hostGrants[hostID]; ok {
			if now.Before(u) {
				approved = true
				if rem := int(u.Sub(now).Seconds()); rem > bestRem {
					bestRem = rem
				}
			} else {
				delete(m.hostGrants, hostID)
			}
		}
	}
	return approved, bestRem
}

func (m *Manager) HasActiveSessionApproval() bool {
	m.poolMu.Lock()
	defer m.poolMu.Unlock()
	return !m.grantUntil.IsZero() && time.Now().Before(m.grantUntil)
}

func (m *Manager) HasActiveApprovalFor(hostID string) bool {
	m.poolMu.Lock()
	defer m.poolMu.Unlock()
	ok, _ := m.approvalStatusLocked(hostID)
	return ok
}

func (m *Manager) Stats() PoolStats {
	m.poolMu.Lock()
	defer m.poolMu.Unlock()
	now := time.Now()
	chans := 0
	for _, pc := range m.pool {
		chans += pc.activeChans
	}
	rem := 0
	approved := false
	if !m.grantUntil.IsZero() && now.Before(m.grantUntil) {
		approved = true
		rem = int(m.grantUntil.Sub(now).Seconds())
	}
	var hostMap map[string]int
	for hid, until := range m.hostGrants {
		if now.Before(until) {
			if hostMap == nil {
				hostMap = map[string]int{}
			}
			sec := int(until.Sub(now).Seconds())
			hostMap[hid] = sec
		} else {
			delete(m.hostGrants, hid)
		}
	}
	return PoolStats{
		ActiveConnections: len(m.pool),
		MaxConnections:    maxPoolConns,
		ActiveChannels:    chans,
		Reuses:            m.reuses,
		Reconnects:        m.reconnects,
		ProdApproved:      approved,
		ApprovalRemainSec: rem,
		ApprovalScope:     m.grantScope,
		ApprovedHosts:     hostMap,
	}
}

func (m *Manager) poolMaintenanceLoop() {
	ticker := time.NewTicker(keepaliveInterval)
	defer ticker.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case <-ticker.C:
			m.maintainPool()
		}
	}
}

func (m *Manager) maintainPool() {
	now := time.Now()
	m.poolMu.Lock()
	approved := !m.grantUntil.IsZero() && now.Before(m.grantUntil)
	type checkItem struct {
		id     string
		pc     *pooledConn
		client *gossh.Client
	}
	var toPing []checkItem
	var idleEvict []*pooledConn
	for id, pc := range m.pool {
		idleLimit := normalIdleTimeout
		if pc.agentSession || approved {
			idleLimit = approvedIdleTimeout
		}
		if pc.activeChans == 0 && now.Sub(pc.lastUsedAt) > idleLimit {
			idleEvict = append(idleEvict, pc)
			delete(m.pool, id)
			continue
		}
		toPing = append(toPing, checkItem{id: id, pc: pc, client: pc.client})
	}
	m.poolMu.Unlock()

	for _, pc := range idleEvict {
		pc.close()
	}

	for _, item := range toPing {
		_, _, err := item.client.SendRequest("keepalive@openssh.com", true, nil)
		if err != nil {
			var dead *pooledConn
			m.poolMu.Lock()
			if cur, ok := m.pool[item.id]; ok && cur == item.pc {
				dead = cur
				delete(m.pool, item.id)
			}
			m.poolMu.Unlock()
			if dead != nil {
				dead.close()
			}
		}
	}
}

func (m *Manager) evictLRUIdleLocked() *pooledConn {
	var oldestID string
	var oldestAt time.Time
	for id, pc := range m.pool {
		if pc.activeChans == 0 && (oldestID == "" || pc.lastUsedAt.Before(oldestAt)) {
			oldestID = id
			oldestAt = pc.lastUsedAt
		}
	}
	if oldestID == "" {
		return nil
	}
	evicted := m.pool[oldestID]
	delete(m.pool, oldestID)
	return evicted
}

func parseProxyJumpSpec(spec, defaultUser string) (user, host string, port int, err error) {
	trimmed := strings.TrimSpace(spec)
	if trimmed == "" {
		return "", "", 0, safety.NewInvalidError("ProxyJump 不能为空")
	}
	if err := validateSSHField(trimmed, "ProxyJump", false); err != nil {
		return "", "", 0, err
	}
	user = strings.TrimSpace(defaultUser)
	hostPort := trimmed
	if at := strings.LastIndex(trimmed, "@"); at >= 0 {
		user = strings.TrimSpace(trimmed[:at])
		hostPort = strings.TrimSpace(trimmed[at+1:])
	}
	if user == "" {
		user = "root"
	}
	if err := validateSSHField(user, "跳板机用户名", true); err != nil {
		return "", "", 0, err
	}
	port = 22
	if strings.Contains(hostPort, ":") {
		h, pStr, sErr := net.SplitHostPort(hostPort)
		if sErr == nil {
			p, pErr := strconv.Atoi(pStr)
			if pErr != nil || p < 1 || p > 65535 {
				return "", "", 0, safety.NewInvalidError("跳板机端口无效: " + pStr)
			}
			host = h
			port = p
		} else {
			host = strings.Trim(hostPort, "[]")
		}
	} else {
		host = hostPort
	}
	if err := validateSSHField(host, "跳板机地址", true); err != nil {
		return "", "", 0, err
	}
	return user, host, port, nil
}

func (m *Manager) buildAdhocJumpConfig(jumpUser, jumpSpec string) (*gossh.ClientConfig, io.Closer, error) {
	var authMethods []gossh.AuthMethod
	var agentCloser io.Closer
	closeAgent := func() {
		if agentCloser != nil {
			_ = agentCloser.Close()
			agentCloser = nil
		}
	}
	if agAuth, closer := openSSHAgent(); agAuth != nil {
		authMethods = append(authMethods, agAuth)
		agentCloser = closer
	}
	homeFn := m.homeDirFn
	if homeFn == nil {
		homeFn = os.UserHomeDir
	}
	if home, err := homeFn(); err == nil && strings.TrimSpace(home) != "" {
		for _, def := range []string{"id_ed25519", "id_ecdsa", "id_rsa"} {
			cand := filepath.Join(home, ".ssh", def)
			pemBytes, rErr := os.ReadFile(cand)
			if rErr != nil {
				continue
			}
			if signer, pErr := gossh.ParsePrivateKey(pemBytes); pErr == nil {
				authMethods = append(authMethods, gossh.PublicKeys(signer))
			}
		}
	}
	if len(authMethods) == 0 {
		closeAgent()
		return nil, nil, safety.NewBlockedError("ssh_credentials_missing", fmt.Sprintf("跳板机 %s 未找到可用的 SSH Agent 或默认私钥", jumpSpec))
	}
	hostKeyCb, hkErr := m.hostKeyCallback()
	if hkErr != nil {
		closeAgent()
		return nil, nil, hkErr
	}
	return &gossh.ClientConfig{
		User:            jumpUser,
		Auth:            authMethods,
		HostKeyCallback: hostKeyCb,
		Timeout:         8 * time.Second,
	}, agentCloser, nil
}

func dialViaSSHClient(ctx context.Context, client *gossh.Client, targetAddr string) (net.Conn, error) {
	type dialRes struct {
		conn net.Conn
		err  error
	}
	ch := make(chan dialRes, 1)
	go func() {
		c, err := client.Dial("tcp", targetAddr)
		ch <- dialRes{conn: c, err: err}
	}()
	select {
	case res := <-ch:
		return res.conn, res.err
	case <-ctx.Done():
		go func() {
			if res := <-ch; res.conn != nil {
				_ = res.conn.Close()
			}
		}()
		return nil, ctx.Err()
	}
}

func (m *Manager) dialTargetConn(ctx context.Context, h HostEntry, targetAddr string, visited map[string]bool) (net.Conn, func(), error) {
	jumpSpec := strings.TrimSpace(h.ProxyJump)
	if jumpSpec == "" {
		d := net.Dialer{Timeout: 8 * time.Second}
		conn, err := d.DialContext(ctx, "tcp", targetAddr)
		if err != nil {
			return nil, nil, fmt.Errorf("连接 %s 失败: %w", targetAddr, err)
		}
		return conn, nil, nil
	}
	if err := validateSSHField(jumpSpec, "ProxyJump", false); err != nil {
		return nil, nil, err
	}

	nextVisited := make(map[string]bool, len(visited)+3)
	for k, v := range visited {
		nextVisited[k] = v
	}
	if h.ID != "" {
		nextVisited["id:"+strings.ToLower(h.ID)] = true
	}
	if h.Name != "" {
		nextVisited["name:"+strings.ToLower(h.Name)] = true
	}
	nextVisited["addr:"+strings.ToLower(targetAddr)] = true

	if jumpEntry, findErr := m.findHost(jumpSpec); findErr == nil {
		if (jumpEntry.ID != "" && nextVisited["id:"+strings.ToLower(jumpEntry.ID)]) ||
			(jumpEntry.Name != "" && nextVisited["name:"+strings.ToLower(jumpEntry.Name)]) {
			return nil, nil, safety.NewInvalidError("检测到 ProxyJump 循环跳板: " + jumpSpec)
		}
		if err := validateSSHField(jumpEntry.Host, "跳板机地址", true); err != nil {
			return nil, nil, err
		}
		if err := validateSSHField(jumpEntry.User, "跳板机用户名", true); err != nil {
			return nil, nil, err
		}
		jumpPC, _, err := m.acquireClientWithVisited(ctx, jumpEntry, nextVisited)
		if err != nil {
			return nil, nil, err
		}
		conn, dErr := dialViaSSHClient(ctx, jumpPC.client, targetAddr)
		if dErr != nil {
			m.releaseClient(jumpPC, false)
			return nil, nil, fmt.Errorf("经由跳板机 %s 连接 %s 失败: %w", jumpEntry.Name, targetAddr, dErr)
		}
		return conn, func() { m.releaseClient(jumpPC, false) }, nil
	}

	jumpUser, jumpHost, jumpPort, pErr := parseProxyJumpSpec(jumpSpec, h.User)
	if pErr != nil {
		return nil, nil, pErr
	}
	jumpAddr := net.JoinHostPort(jumpHost, strconv.Itoa(jumpPort))
	if nextVisited["addr:"+strings.ToLower(jumpAddr)] {
		return nil, nil, safety.NewInvalidError("检测到 ProxyJump 循环跳板: " + jumpSpec)
	}
	jumpCfg, jumpAgentCloser, cfgErr := m.buildAdhocJumpConfig(jumpUser, jumpSpec)
	if cfgErr != nil {
		return nil, nil, cfgErr
	}
	closeJumpAgent := func() {
		if jumpAgentCloser != nil {
			_ = jumpAgentCloser.Close()
		}
	}
	d := net.Dialer{Timeout: 8 * time.Second}
	rawJumpConn, dialErr := d.DialContext(ctx, "tcp", jumpAddr)
	if dialErr != nil {
		closeJumpAgent()
		return nil, nil, fmt.Errorf("连接跳板机 %s 失败: %w", jumpAddr, dialErr)
	}
	jc, jChans, jReqs, hsErr := gossh.NewClientConn(rawJumpConn, jumpAddr, jumpCfg)
	if hsErr != nil {
		_ = rawJumpConn.Close()
		closeJumpAgent()
		return nil, nil, handshakeError(HostEntry{Name: jumpSpec, Host: jumpHost, Port: jumpPort, User: jumpUser}, hsErr)
	}
	jumpClient := gossh.NewClient(jc, jChans, jReqs)
	conn, dErr := dialViaSSHClient(ctx, jumpClient, targetAddr)
	if dErr != nil {
		_ = jumpClient.Close()
		closeJumpAgent()
		return nil, nil, fmt.Errorf("经由跳板机 %s 连接 %s 失败: %w", jumpSpec, targetAddr, dErr)
	}
	return conn, func() {
		_ = jumpClient.Close()
		closeJumpAgent()
	}, nil
}

func (m *Manager) acquireClient(ctx context.Context, h HostEntry) (*pooledConn, bool, error) {
	return m.acquireClientWithVisited(ctx, h, nil)
}

func (m *Manager) acquireClientWithVisited(ctx context.Context, h HostEntry, visited map[string]bool) (*pooledConn, bool, error) {
	m.poolMu.Lock()
	if m.closed {
		m.poolMu.Unlock()
		return nil, false, safety.NewBlockedError("ssh_pool_closed", "SSH 连接池已关闭")
	}
	if pc, ok := m.pool[h.ID]; ok {
		if pc.activeChans >= maxChannelsPerHost {
			m.poolMu.Unlock()
			return nil, false, safety.NewBlockedError("ssh_channel_limit", fmt.Sprintf("主机 %s 并发通道已达上限 %d", h.Name, maxChannelsPerHost))
		}
		pc.activeChans++
		pc.lastUsedAt = time.Now()
		m.reuses++
		m.poolMu.Unlock()
		return pc, true, nil
	}
	var preEvicted *pooledConn
	if len(m.pool) >= maxPoolConns {
		preEvicted = m.evictLRUIdleLocked()
		if preEvicted == nil {
			m.poolMu.Unlock()
			return nil, false, safety.NewBlockedError("ssh_pool_full", "SSH 常驻连接池已达上限 16 条")
		}
	}
	m.poolMu.Unlock()
	if preEvicted != nil {
		preEvicted.close()
	}

	cfg, agentCloser, err := m.buildClientConfig(h)
	if err != nil {
		return nil, false, err
	}
	closeAgent := func() {
		if agentCloser != nil {
			_ = agentCloser.Close()
		}
	}
	addr := net.JoinHostPort(h.Host, strconv.Itoa(h.Port))
	conn, jumpRelease, err := m.dialTargetConn(ctx, h, addr, visited)
	if err != nil {
		closeAgent()
		return nil, false, err
	}
	c, chans, reqs, err := gossh.NewClientConn(conn, addr, cfg)
	if err != nil {
		_ = conn.Close()
		if jumpRelease != nil {
			jumpRelease()
		}
		closeAgent()
		return nil, false, handshakeError(h, err)
	}
	client := gossh.NewClient(c, chans, reqs)
	pc := &pooledConn{
		hostID:       h.ID,
		client:       client,
		rawConn:      conn,
		agentCloser:  agentCloser,
		jumpRelease:  jumpRelease,
		activeChans:  1,
		lastUsedAt:   time.Now(),
		agentSession: m.HasActiveSessionApproval(),
	}

	var postEvicted *pooledConn
	m.poolMu.Lock()
	if m.closed {
		m.poolMu.Unlock()
		pc.close()
		return nil, false, safety.NewBlockedError("ssh_pool_closed", "SSH 连接池已关闭")
	}
	if existing, ok := m.pool[h.ID]; ok {
		if existing.activeChans >= maxChannelsPerHost {
			m.poolMu.Unlock()
			pc.close()
			return nil, false, safety.NewBlockedError("ssh_channel_limit", fmt.Sprintf("主机 %s 并发通道已达上限 %d", h.Name, maxChannelsPerHost))
		}
		existing.activeChans++
		existing.lastUsedAt = time.Now()
		m.reuses++
		m.poolMu.Unlock()
		pc.close()
		return existing, true, nil
	}
	if len(m.pool) >= maxPoolConns {
		postEvicted = m.evictLRUIdleLocked()
		if postEvicted == nil {
			m.poolMu.Unlock()
			pc.close()
			return nil, false, safety.NewBlockedError("ssh_pool_full", "SSH 常驻连接池已达上限 16 条")
		}
	}
	m.pool[h.ID] = pc
	m.poolMu.Unlock()
	if postEvicted != nil {
		postEvicted.close()
	}
	return pc, false, nil
}

func (m *Manager) releaseClient(pc *pooledConn, drop bool) {
	if pc == nil {
		return
	}
	m.poolMu.Lock()
	if pc.activeChans > 0 {
		pc.activeChans--
	}
	pc.lastUsedAt = time.Now()
	if drop {
		if cur, ok := m.pool[pc.hostID]; ok && cur == pc {
			delete(m.pool, pc.hostID)
		}
	}
	m.poolMu.Unlock()
	if drop {
		pc.close()
	}
}

func (m *Manager) execViaPool(ctx context.Context, h HostEntry, command string) ([]byte, int, error) {
	return m.execViaPoolWithStdin(ctx, h, command, "")
}

func (m *Manager) lookupSudoPassword(h HostEntry) string {
	if m.secrets == nil || h.User == "root" {
		return ""
	}
	if pw, err := m.secrets.Get("ssh-sudo:" + h.ID); err == nil && pw != "" {
		return pw
	}
	if h.AuthMode == "password" {
		if pw, err := m.secrets.Get(secretKeyFor(h.ID)); err == nil && pw != "" {
			return pw
		}
	}
	return ""
}

// execWithAutoSudo 在非 root 账号且命令含 sudo 时，从系统钥匙串安全读取密码并经 stdin 传入 sudo -S，绝不拼入命令行或日志。
func (m *Manager) execWithAutoSudo(ctx context.Context, h HostEntry, command string) ([]byte, int, error) {
	if h.User == "root" || !strings.Contains(command, "sudo") {
		return m.execViaPool(ctx, h, command)
	}
	pw := m.lookupSudoPassword(h)
	if pw == "" {
		return m.execViaPool(ctx, h, command)
	}
	wrapped := "sh -c " + shellQuotePOSIX(`IFS= read -r __berth_pw || true
printf '%s\n' "$__berth_pw" | command sudo -S -v -p '' >/dev/null 2>&1 || true
sudo() {
  if command sudo -n "$@" 2>/dev/null; then
    return 0
  fi
  printf '%s\n' "$__berth_pw" | command sudo -S -p '' "$@"
}
`+command)
	return m.execViaPoolWithStdin(ctx, h, wrapped, pw+"\n")
}

// ExecWithSudo 供核心层配方执行、回滚及安全加固调用，支持 sudo -S 钥匙串免交互注入。
func (m *Manager) ExecWithSudo(ctx context.Context, idOrName, command string) ([]byte, int, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return nil, -1, err
	}
	return m.execWithAutoSudo(ctx, h, command)
}

func (m *Manager) execViaPoolWithStdin(ctx context.Context, h HostEntry, command string, stdinData string) ([]byte, int, error) {
	cctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()

	for attempt := 0; attempt < 2; attempt++ {
		pc, reused, err := m.acquireClient(cctx, h)
		if err != nil {
			return nil, -1, err
		}
		sess, sErr := pc.client.NewSession()
		if sErr != nil {
			m.releaseClient(pc, true)
			if reused && attempt == 0 {
				m.poolMu.Lock()
				m.reconnects++
				m.poolMu.Unlock()
				continue
			}
			return nil, -1, sErr
		}
		if stdinData != "" {
			sess.Stdin = strings.NewReader(stdinData)
		}
		done := make(chan struct{})
		go func() {
			select {
			case <-cctx.Done():
				_ = sess.Close()
			case <-done:
			}
		}()
		out, runErr := sess.CombinedOutput(command)
		close(done)
		_ = sess.Close()
		m.releaseClient(pc, false)

		exitCode := 0
		if runErr != nil {
			var exitErr *gossh.ExitError
			if errors.As(runErr, &exitErr) {
				exitCode = exitErr.ExitStatus()
			} else if reused && attempt == 0 {
				m.evictClient(pc)
				m.poolMu.Lock()
				m.reconnects++
				m.poolMu.Unlock()
				continue
			} else {
				return out, -1, runErr
			}
		}
		return out, exitCode, nil
	}
	return nil, -1, errors.New("SSH 会话重连后仍失败")
}

const probeScript = `sh -c '
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/www/server/nginx/sbin:/www/server/mysql/bin:/www/server/php/sbin:$PATH"
sys=$(uname -s 2>/dev/null)
hn=$(hostname 2>/dev/null)
krn=$(uname -r 2>/dev/null)
arch=$(uname -m 2>/dev/null)
distro=""
cpu_model=""
ip_addr=""
tz_name=""
tcp_cc=""
load1="0"
load5="0"
load15="0"
cpu_f="-1"
mem_f="0"
mem_used=0
mem_tot=0
swap_used=0
swap_tot=0
net_rx=0
net_tx=0
if [ "$sys" = "Darwin" ]; then
  distro="darwin"
  pn=$(sw_vers -productName 2>/dev/null)
  pv=$(sw_vers -productVersion 2>/dev/null)
  os=$(printf "%s %s" "$pn" "$pv" | sed "s/^ //;s/ $//")
  [ -z "$os" ] && os=$(uname -sr 2>/dev/null)
  cpu_model=$(sysctl -n machdep.cpu.brand_string 2>/dev/null)
  up=$(uptime 2>/dev/null | sed -E "s/^.*up ([^,]+(, [^,]+)?), [0-9]+ user.*$/\1/" | sed "s/^ *//")
  cores=$(sysctl -n hw.ncpu 2>/dev/null || echo 1)
  loads=$(sysctl -n vm.loadavg 2>/dev/null | awk "{gsub(/[{}]/,\"\"); printf \"%s %s %s\",\$1,\$2,\$3}")
  load1=$(printf "%s" "$loads" | awk "{print \$1}")
  load5=$(printf "%s" "$loads" | awk "{print \$2}")
  load15=$(printf "%s" "$loads" | awk "{print \$3}")
  cpu_f=$(ps -A -o %cpu 2>/dev/null | awk -v c="$cores" "NR>1{s+=\$1}END{if(c<1)c=1; v=s/c; if(v>100)v=100; printf \"%.2f\",v}")
  cpu=$(printf "%s" "$cpu_f" | awk "{printf \"%d\",\$1+0.5}")
  mem_bytes=$(sysctl -n hw.memsize 2>/dev/null || echo 0)
  mem_tot=$((mem_bytes / 1048576))
  mem_f=$(vm_stat 2>/dev/null | awk "
    /Pages active:/{gsub(/\\./,\"\",\$3); a=\$3}
    /Pages wired down:/{gsub(/\\./,\"\",\$4); w=\$4}
    /Pages occupied by compressor:/{gsub(/\\./,\"\",\$5); c=\$5}
    /Pages free:/{gsub(/\\./,\"\",\$3); f=\$3}
    /Pages inactive:/{gsub(/\\./,\"\",\$3); i=\$3}
    /Pages speculative:/{gsub(/\\./,\"\",\$3); sp=\$3}
    END{used=a+w+c; tot=used+f+i+sp; if(tot>0)printf \"%.2f\",used*100/tot; else print \"0\"}")
  mem=$(printf "%s" "$mem_f" | awk "{printf \"%d\",\$1+0.5}")
  mem_used=$(printf "%s %s" "$mem_tot" "$mem_f" | awk "{printf \"%d\",\$1*\$2/100}")
else
  os=$(grep -s "^PRETTY_NAME=" /etc/os-release | cut -d= -f2 | tr -d "\"")
  distro=$(grep -s "^ID=" /etc/os-release | cut -d= -f2 | tr -d "\"'\'' ")
  [ -z "$os" ] && os=$(uname -sr 2>/dev/null)
  [ -z "$distro" ] && distro="linux"
  cpu_model=$(awk -F: "/^model name|^Hardware|^Model/{gsub(/^[ \t]+/,\"\",\$2); print \$2; exit}" /proc/cpuinfo 2>/dev/null)
  ip_addr=$(hostname -I 2>/dev/null | awk "{print \$1}")
  tz_name=$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null | head -n1)
  tcp_cc=$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || cat /proc/sys/net/ipv4/tcp_congestion_control 2>/dev/null)
  up=$(uptime -p 2>/dev/null | sed "s/^up //")
  [ -z "$up" ] && up=$(awk "{d=int(\$1/86400);h=int((\$1%86400)/3600);m=int((\$1%3600)/60); if(d>0)printf \"%dd %dh\",d,h; else printf \"%dh %dm\",h,m}" /proc/uptime 2>/dev/null)
  cores=$(nproc 2>/dev/null || grep -c "^processor" /proc/cpuinfo 2>/dev/null || echo 1)
  if [ -r /proc/loadavg ]; then
    read -r load1 load5 load15 _ < /proc/loadavg
  fi
  if [ -r /proc/stat ]; then
    s1=$(awk "/^cpu /{print \$2+\$3+\$4+\$5+\$6+\$7+\$8, \$5+\$6}" /proc/stat)
    sleep 0.12 2>/dev/null || true
    s2=$(awk "/^cpu /{print \$2+\$3+\$4+\$5+\$6+\$7+\$8, \$5+\$6}" /proc/stat)
    cpu_f=$(printf "%s %s\n" "$s1" "$s2" | awk "{dt=\$3-\$1; di=\$4-\$2; if(dt>0)printf \"%.2f\",(dt-di)*100/dt; else print \"-1\"}")
    cpu=$(printf "%s" "$cpu_f" | awk "{if(\$1>=0)printf \"%d\",\$1+0.5; else print -1}")
  else
    cpu=-1
  fi
  mem_line=$(awk "/^MemTotal:/{t=\$2}/^MemAvailable:/{a=\$2}/^SwapTotal:/{st=\$2}/^SwapFree:/{sf=\$2}END{if(t>0){u=t-a; su=st-sf; if(su<0)su=0; printf \"%.2f %d %d %d %d %d\",u*100/t,int(u*100/t+0.5),u/1024,t/1024,su/1024,st/1024}else print \"0 0 0 0 0 0\"}" /proc/meminfo 2>/dev/null)
  mem_f=$(printf "%s" "$mem_line" | awk "{print \$1}")
  mem=$(printf "%s" "$mem_line" | awk "{print \$2}")
  mem_used=$(printf "%s" "$mem_line" | awk "{print \$3}")
  mem_tot=$(printf "%s" "$mem_line" | awk "{print \$4}")
  swap_used=$(printf "%s" "$mem_line" | awk "{print \$5}")
  swap_tot=$(printf "%s" "$mem_line" | awk "{print \$6}")
  if [ -r /proc/net/dev ]; then
    net_line=$(awk -F"[: ]+" "NR>2 && \$2!=\"lo\" && \$2!~/^(veth|docker|br-|virbr|tun|tap)/{rx+=\$3; tx+=\$11}END{printf \"%.0f %.0f\",rx+0,tx+0}" /proc/net/dev 2>/dev/null)
    net_rx=$(printf "%s" "$net_line" | awk "{print \$1}")
    net_tx=$(printf "%s" "$net_line" | awk "{print \$2}")
  fi
fi
root_df=$(df -Pk / 2>/dev/null | awk "NR==2{u=\$3; t=\$2; gsub(/%/,\"\",\$5); if(t>0) printf \"%d %.2f %.2f %.2f\",\$5,u/1048576,t/1048576,u*100/t; else print \"0 0 0 0\"}")
dsk=$(printf "%s" "$root_df" | awk "{print \$1}")
dsk_u=$(printf "%s" "$root_df" | awk "{print \$2}")
dsk_t=$(printf "%s" "$root_df" | awk "{print \$3}")
dsk_f=$(printf "%s" "$root_df" | awk "{print \$4}")
mounts=$(df -Pk 2>/dev/null | awk "NR>1 && \$1!~/^(tmpfs|devtmpfs|overlay|squashfs|udev|none|shm|efivarfs)/ && \$6!~/^\/(proc|sys|dev|run|snap|var\/lib\/docker)/{gsub(/%/,\"\",\$5); if(\$2>0) printf \"%s|%d|%d|%d|%.2f;\",\$6,\$3,\$2,\$5,\$3*100/\$2}" | head -c 640)
pw_auth=$( { sshd -T 2>/dev/null || /usr/sbin/sshd -T 2>/dev/null; } | awk "/^passwordauthentication /{print \$2; exit}" )
if [ -z "$pw_auth" ]; then
  pw_auth=$(grep -hEi "^[[:space:]]*PasswordAuthentication[[:space:]]+" /etc/ssh/sshd_config.d/*.conf /etc/ssh/sshd_config 2>/dev/null | awk "{print tolower(\$2); exit}")
fi
caps=""
for c in systemctl:systemd docker:docker nginx:nginx caddy:caddy ufw:ufw firewall-cmd:firewalld crontab:cron sftp:sftp rsync:rsync; do
  bin=${c%:*}; tag=${c#*:}
  command -v "$bin" >/dev/null 2>&1 && caps="$caps $tag"
done
[ -x /www/server/nginx/sbin/nginx ] && caps="$caps nginx"
[ -f /usr/lib/openssh/sftp-server ] || [ -f /usr/libexec/sftp-server ] && caps="$caps sftp"
cnt_svc=0
command -v systemctl >/dev/null 2>&1 && cnt_svc=$(systemctl list-units --type=service --state=running --no-legend --no-pager 2>/dev/null | wc -l | tr -d " ")
cnt_dk_run=0
cnt_dk_all=0
if command -v docker >/dev/null 2>&1; then
  dk_stat=$(docker ps -a --format "{{.State}}" 2>/dev/null)
  if [ -n "$dk_stat" ]; then
    cnt_dk_all=$(printf "%s\n" "$dk_stat" | wc -l | tr -d " ")
    cnt_dk_run=$(printf "%s\n" "$dk_stat" | grep -c "^running$" || true)
  fi
fi
cnt_ports=0
command -v ss >/dev/null 2>&1 && cnt_ports=$(ss -tulnH 2>/dev/null | wc -l | tr -d " ")
panel_kind=""
panel_dir=""
panel_port=0
panel_act=0
panel_ver=""
if [ -f /usr/local/bin/1pctl ] || [ -d /opt/1panel ]; then
  panel_kind="1panel"
  panel_dir=$(grep -E "^ORIGINAL_DIR=|^BASE_DIR=" /usr/local/bin/1pctl 2>/dev/null | head -n1 | cut -d= -f2 | tr -d "\"'\'' ")
  [ -z "$panel_dir" ] && panel_dir="/opt/1panel"
  panel_dir="${panel_dir%/}/1panel"
  [ ! -d "$panel_dir" ] && [ -d /opt/1panel ] && panel_dir="/opt/1panel"
  panel_ver=$(grep -E "^ORIGINAL_VERSION=" /usr/local/bin/1pctl 2>/dev/null | head -n1 | cut -d= -f2 | tr -d "\"'\'' ")
  panel_port=$(grep -E "^ORIGINAL_PORT=" /usr/local/bin/1pctl 2>/dev/null | head -n1 | cut -d= -f2 | tr -d "\"'\'' ")
  if systemctl is-active 1panel >/dev/null 2>&1 || systemctl is-active 1panel-core >/dev/null 2>&1; then
    panel_act=1
  fi
  [ -d "$panel_dir/apps/openresty" ] && caps="$caps nginx"
elif [ -d /www/server/panel ]; then
  panel_kind="bt-panel"
  panel_dir="/www/server/panel"
  [ -f /www/server/panel/data/port.pl ] && panel_port=$(tr -d " \r\n" < /www/server/panel/data/port.pl 2>/dev/null)
  panel_ver=$(grep -Eo "[0-9]+\.[0-9]+\.[0-9]+" /www/server/panel/class/common.py 2>/dev/null | head -n1)
  if pgrep -f "BT-Panel|btpanel" >/dev/null 2>&1 || [ -f /www/server/panel/logs/panel.pid ]; then
    panel_act=1
  fi
fi
printf "OS=%s\nDISTRO=%s\nHN=%s\nKRN=%s\nARCH=%s\nCPUMODEL=%s\nIP=%s\nTZ=%s\nTCPCC=%s\nUP=%s\nCORES=%s\nLOAD=%s\nLOAD5=%s\nLOAD15=%s\nCPU=%s\nCPUF=%s\nMEM=%s\nMEMF=%s\nMEM_USED=%s\nMEM_TOT=%s\nSWAP_USED=%s\nSWAP_TOT=%s\nDSK=%s\nDSKF=%s\nDSK_U=%s\nDSK_T=%s\nMOUNTS=%s\nNET_RX=%s\nNET_TX=%s\nCNT_SVC=%s\nCNT_DK_RUN=%s\nCNT_DK_ALL=%s\nCNT_PORTS=%s\nPANEL_KIND=%s\nPANEL_DIR=%s\nPANEL_PORT=%s\nPANEL_ACT=%s\nPANEL_VER=%s\nSSHD_PW=%s\nCAPS=%s\n__BERTH_PROBE_OK__=1\n" "$os" "$distro" "$hn" "$krn" "$arch" "$cpu_model" "$ip_addr" "$tz_name" "$tcp_cc" "$up" "$cores" "$load1" "$load5" "$load15" "$cpu" "$cpu_f" "$mem" "$mem_f" "$mem_used" "$mem_tot" "$swap_used" "$swap_tot" "$dsk" "$dsk_f" "$dsk_u" "$dsk_t" "$mounts" "$net_rx" "$net_tx" "$cnt_svc" "$cnt_dk_run" "$cnt_dk_all" "$cnt_ports" "$panel_kind" "$panel_dir" "$panel_port" "$panel_act" "$panel_ver" "$pw_auth" "$caps"
'`

func normalizeDistroID(raw, osName string) string {
	d := strings.ToLower(strings.TrimSpace(raw))
	if d != "" && d != "linux" {
		switch {
		case strings.Contains(d, "ubuntu"):
			return "ubuntu"
		case strings.Contains(d, "debian"):
			return "debian"
		case strings.Contains(d, "alpine"):
			return "alpine"
		case strings.Contains(d, "rocky"):
			return "rocky"
		case strings.Contains(d, "centos"):
			return "centos"
		case strings.Contains(d, "alma"):
			return "almalinux"
		case strings.Contains(d, "fedora"):
			return "fedora"
		case strings.Contains(d, "arch"):
			return "arch"
		case strings.Contains(d, "suse"):
			return "opensuse"
		case strings.Contains(d, "kali"):
			return "kali"
		case strings.Contains(d, "amzn"), strings.Contains(d, "amazon"):
			return "amazon"
		case strings.Contains(d, "darwin"), strings.Contains(d, "macos"):
			return "darwin"
		case strings.Contains(d, "freebsd"):
			return "freebsd"
		}
	}
	lowerOS := strings.ToLower(osName)
	for _, kw := range []string{"ubuntu", "debian", "alpine", "rocky", "centos", "alma", "fedora", "arch", "suse", "kali", "darwin", "mac os", "freebsd"} {
		if strings.Contains(lowerOS, kw) {
			if kw == "alma" {
				return "almalinux"
			}
			if kw == "suse" {
				return "opensuse"
			}
			if kw == "mac os" {
				return "darwin"
			}
			return kw
		}
	}
	return "linux"
}

func parseProbeMounts(raw string) []DiskMountUsage {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []DiskMountUsage
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, ";") {
		if part == "" {
			continue
		}
		cols := strings.Split(part, "|")
		if len(cols) < 4 {
			continue
		}
		mnt := strings.TrimSpace(cols[0])
		if mnt == "" || seen[mnt] {
			continue
		}
		usedKB, err1 := strconv.ParseFloat(cols[1], 64)
		totKB, err2 := strconv.ParseFloat(cols[2], 64)
		pct, err3 := strconv.Atoi(cols[3])
		if err1 != nil || err2 != nil || err3 != nil || totKB <= 0 {
			continue
		}
		pctFloat := float64(pct)
		if len(cols) >= 5 {
			if pf, pfErr := strconv.ParseFloat(cols[4], 64); pfErr == nil {
				pctFloat = pf
			}
		} else {
			pctFloat = usedKB * 100 / totKB
		}
		seen[mnt] = true
		out = append(out, DiskMountUsage{
			Mount:        mnt,
			UsedGB:       float64(int(usedKB/1048576*100+0.5)) / 100,
			TotalGB:      float64(int(totKB/1048576*100+0.5)) / 100,
			Percent:      min(100, max(0, pct)),
			PercentFloat: float64(int(pctFloat*100+0.5)) / 100,
		})
		if len(out) >= 6 {
			break
		}
	}
	return out
}

// ProbeHost opens a single channel on the persistent connection to sample system metrics and capabilities without installing any server agent.
func (m *Manager) ProbeHost(ctx context.Context, idOrName string) (HostProbeSnapshot, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return HostProbeSnapshot{}, err
	}
	start := time.Now()
	pctx, cancel := context.WithTimeout(ctx, 9*time.Second)
	defer cancel()
	out, exitCode, err := m.execViaPool(pctx, h, probeScript)
	now := time.Now()
	prevCached := m.CachedProbe(h.ID)
	snap := HostProbeSnapshot{
		HostID:       h.ID,
		SSHPort:      h.Port,
		LatencyMS:    now.Sub(start).Milliseconds(),
		Capabilities: []string{},
		SampledAt:    now.UTC().Format(time.RFC3339),
	}
	if err != nil {
		snap.Reachable = false
		kind, hke := classifyHandshakeErr(err)
		var coded *safety.CodedError
		if errors.As(err, &coded) {
			kind = FailureConfig
		}
		snap.Failure = kind
		if hke != nil {
			addr := net.JoinHostPort(h.Host, strconv.Itoa(h.Port))
			hk := m.buildHostKeyDetail(h, addr, hke)
			snap.HostKey = &hk
			snap.Alert = "待核对主机密钥"
		} else if kind == FailureAuth {
			snap.Alert = "认证失败"
		} else if kind == FailureConfig {
			snap.Alert = "配置待完善"
		} else {
			snap.Alert = "连接不可达"
		}
		if len(prevCached.Capabilities) > 0 {
			snap.Capabilities = append([]string(nil), prevCached.Capabilities...)
		}
		m.storeProbeSnapshot(snap, now, 0, 0, false)
		return snap, nil
	}
	snap.Reachable = true
	snap.Connected = true
	parsedCPU := -1
	parsedCPUFloat := -1.0
	probeComplete := false
	var rawDistro string
	var panelKind, panelDir, panelVer string
	var panelPort int
	var panelAct bool
	var netRxBytes, netTxBytes uint64
	hasNetBytes := false
	for _, line := range strings.Split(string(out), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		switch k {
		case "__BERTH_PROBE_OK__":
			probeComplete = v == "1"
		case "OS":
			snap.OS = v
		case "DISTRO":
			rawDistro = v
		case "HN":
			snap.Hostname = v
		case "KRN":
			snap.Kernel = v
		case "ARCH":
			snap.Arch = v
		case "CPUMODEL":
			snap.CPUModel = v
		case "IP":
			snap.PrimaryIP = v
		case "TZ":
			snap.Timezone = v
		case "TCPCC":
			snap.TCPCongestion = v
		case "UP":
			snap.Uptime = v
		case "CORES":
			snap.CPUCores, _ = strconv.Atoi(v)
		case "LOAD":
			snap.LoadAvg = v
			snap.Load1, _ = strconv.ParseFloat(v, 64)
		case "LOAD5":
			snap.Load5, _ = strconv.ParseFloat(v, 64)
		case "LOAD15":
			snap.Load15, _ = strconv.ParseFloat(v, 64)
		case "CPU":
			if cv, cErr := strconv.Atoi(v); cErr == nil && cv >= 0 {
				parsedCPU = min(100, max(0, cv))
			}
		case "CPUF":
			if cf, cfErr := strconv.ParseFloat(v, 64); cfErr == nil && cf >= 0 {
				if cf > 100 {
					cf = 100
				}
				parsedCPUFloat = cf
			}
		case "MEM":
			snap.MemPercent, _ = strconv.Atoi(v)
		case "MEMF":
			snap.MemPercentFloat, _ = strconv.ParseFloat(v, 64)
		case "MEM_USED":
			snap.MemUsedMB, _ = strconv.Atoi(v)
		case "MEM_TOT":
			snap.MemTotalMB, _ = strconv.Atoi(v)
		case "SWAP_USED":
			snap.SwapUsedMB, _ = strconv.Atoi(v)
		case "SWAP_TOT":
			snap.SwapTotalMB, _ = strconv.Atoi(v)
		case "DSK":
			snap.DiskPercent, _ = strconv.Atoi(v)
		case "DSKF":
			snap.DiskPercentFloat, _ = strconv.ParseFloat(v, 64)
		case "DSK_U":
			snap.DiskUsedGB, _ = strconv.ParseFloat(v, 64)
		case "DSK_T":
			snap.DiskTotalGB, _ = strconv.ParseFloat(v, 64)
		case "MOUNTS":
			snap.Disks = parseProbeMounts(v)
		case "NET_RX":
			if rxv, rErr := strconv.ParseUint(strings.TrimSpace(v), 10, 64); rErr == nil {
				netRxBytes = rxv
				snap.NetRxTotalBytes = int64(rxv)
				hasNetBytes = true
			}
		case "NET_TX":
			if txv, tErr := strconv.ParseUint(strings.TrimSpace(v), 10, 64); tErr == nil {
				netTxBytes = txv
				snap.NetTxTotalBytes = int64(txv)
				hasNetBytes = true
			}
		case "CNT_SVC":
			snap.RunningServices, _ = strconv.Atoi(v)
		case "CNT_DK_RUN":
			snap.RunningContainers, _ = strconv.Atoi(v)
		case "CNT_DK_ALL":
			snap.TotalContainers, _ = strconv.Atoi(v)
		case "CNT_PORTS":
			snap.ListeningPorts, _ = strconv.Atoi(v)
		case "PANEL_KIND":
			panelKind = strings.TrimSpace(v)
		case "PANEL_DIR":
			panelDir = strings.TrimSpace(v)
		case "PANEL_PORT":
			panelPort, _ = strconv.Atoi(strings.TrimSpace(v))
		case "PANEL_ACT":
			panelAct = strings.TrimSpace(v) == "1"
		case "PANEL_VER":
			panelVer = strings.TrimSpace(v)
		case "SSHD_PW":
			lv := strings.ToLower(strings.TrimSpace(v))
			if lv == "yes" || lv == "no" {
				b := lv == "yes"
				snap.SSHDPasswordAuth = &b
			}
		case "CAPS":
			seen := map[string]bool{}
			for _, capName := range strings.Fields(v) {
				if !seen[capName] {
					seen[capName] = true
					snap.Capabilities = append(snap.Capabilities, capName)
				}
			}
			sort.Strings(snap.Capabilities)
		}
	}
	// 若远端受限 Shell 未能完整跑完探针脚本（如退出码非零且无结束标记），保留上次已知能力集避免误隐藏功能
	if (!probeComplete && exitCode != 0) && len(snap.Capabilities) == 0 && len(prevCached.Capabilities) > 0 {
		snap.Capabilities = append([]string(nil), prevCached.Capabilities...)
	}
	if panelKind != "" {
		lbl := "1Panel"
		if panelKind == "bt-panel" {
			lbl = "宝塔面板"
		}
		snap.Panel = &RemotePanelInfo{
			Kind:    panelKind,
			Label:   lbl,
			BaseDir: panelDir,
			Version: panelVer,
			Port:    panelPort,
			Active:  panelAct,
		}
	}
	snap.DistroID = normalizeDistroID(rawDistro, snap.OS)
	if parsedCPU >= 0 {
		snap.CPUPercent = parsedCPU
		if parsedCPUFloat >= 0 {
			snap.CPUPercentFloat = parsedCPUFloat
		} else {
			snap.CPUPercentFloat = float64(parsedCPU)
		}
	} else if lf, fErr := strconv.ParseFloat(snap.LoadAvg, 64); fErr == nil {
		cores := max(1, snap.CPUCores)
		snap.CPUPercentFloat = min(100, max(0, lf*100/float64(cores)))
		snap.CPUPercent = min(100, max(0, int(snap.CPUPercentFloat+0.5)))
	}
	if snap.MemPercentFloat == 0 && snap.MemPercent > 0 {
		snap.MemPercentFloat = float64(snap.MemPercent)
	}
	if snap.DiskPercentFloat == 0 && snap.DiskPercent > 0 {
		snap.DiskPercentFloat = float64(snap.DiskPercent)
	}
	if snap.DiskTotalGB == 0 && len(snap.Disks) > 0 && snap.Disks[0].Mount == "/" {
		snap.DiskUsedGB = snap.Disks[0].UsedGB
		snap.DiskTotalGB = snap.Disks[0].TotalGB
	}
	if h.AuthMode == "password" {
		snap.SecurityHint = "password_mode"
	} else if snap.SSHDPasswordAuth != nil && *snap.SSHDPasswordAuth {
		snap.SecurityHint = "password_auth_open"
	} else if h.Port == 22 {
		snap.SecurityHint = "default_port_22"
	}
	if pPort := m.pendingHardeningPort(h.ID); pPort > 0 {
		snap.PendingHardenPort = pPort
	}
	if snap.DiskPercent >= 90 {
		snap.Alert = fmt.Sprintf("磁盘 %d%%", snap.DiskPercent)
	} else if snap.MemPercent >= 90 {
		snap.Alert = fmt.Sprintf("内存 %d%%", snap.MemPercent)
	} else if snap.CPUPercent >= 95 {
		snap.Alert = fmt.Sprintf("CPU %d%%", snap.CPUPercent)
	}
	m.storeProbeSnapshot(snap, now, netRxBytes, netTxBytes, hasNetBytes)
	return m.CachedProbe(h.ID), nil
}

func (m *Manager) CachedProbe(hostID string) HostProbeSnapshot {
	m.probesMu.RLock()
	defer m.probesMu.RUnlock()
	return m.probes[hostID]
}

// probeHistory projects the RingStore points onto the embedded snapshot history.
func probeHistory(points []monitor.HistoryPoint) []ProbeTrendPoint {
	out := make([]ProbeTrendPoint, 0, len(points))
	for _, p := range points {
		out = append(out, ProbeTrendPoint{
			At:         p.TS * 1000,
			CPUPercent: int(math.Round(p.Value(monitor.HostCPUPct))),
			MemPercent: int(math.Round(p.Value(monitor.HostMemPct))),
			NetRxBps:   int64(p.Value(monitor.HostNetRxBps)),
			NetTxBps:   int64(p.Value(monitor.HostNetTxBps)),
			LatencyMS:  int64(p.Value(monitor.HostLatencyMS)),
		})
	}
	return out
}

func (m *Manager) storeProbeSnapshot(snap HostProbeSnapshot, now time.Time, rxBytes, txBytes uint64, hasNet bool) {
	m.probesMu.Lock()
	if m.probes == nil {
		m.probes = map[string]HostProbeSnapshot{}
	}
	if m.netSamples == nil {
		m.netSamples = map[string]netSampleState{}
	}
	netKnown := false
	if snap.Reachable && hasNet {
		if prev, ok := m.netSamples[snap.HostID]; ok {
			dt := now.Sub(prev.at).Seconds()
			if dt >= 0.25 && rxBytes >= prev.rxBytes && txBytes >= prev.txBytes {
				snap.NetRxBps = int64(float64(rxBytes-prev.rxBytes) / dt)
				snap.NetTxBps = int64(float64(txBytes-prev.txBytes) / dt)
				netKnown = true
			}
		}
		m.netSamples[snap.HostID] = netSampleState{at: now, rxBytes: rxBytes, txBytes: txBytes}
	}
	key := monitor.HostHistoryKey(snap.HostID)
	if snap.Reachable {
		rx, tx := math.NaN(), math.NaN()
		if netKnown {
			rx, tx = float64(snap.NetRxBps), float64(snap.NetTxBps)
		}
		m.history.Record(key, monitor.HostProbeSpec, now, float64(snap.CPUPercent), float64(snap.MemPercent), rx, tx, float64(snap.LatencyMS))
	} else {
		m.history.RecordGap(key, monitor.HostProbeSpec, now)
	}
	snap.History = probeHistory(m.history.Recent(key, monitor.RecentHistoryPoints))
	m.probes[snap.HostID] = snap
	cb := m.onProbes
	cloned := m.cloneProbesLocked()
	m.probesMu.Unlock()
	if cb != nil {
		cb(cloned)
	}
}

// ProbeDueHosts samples hosts whose cached snapshot is older than maxAge.
// Hosts blocked on missing credentials or unverified host keys are skipped during background polling to avoid auth lockouts.
func (m *Manager) ProbeDueHosts(ctx context.Context, maxAge time.Duration, onlyConnectedOrKnown bool) map[string]HostProbeSnapshot {
	hosts, err := m.load()
	if err != nil || len(hosts) == 0 {
		return m.CachedProbes()
	}
	now := time.Now()
	var due []HostEntry
	m.probesMu.RLock()
	for _, h := range hosts {
		prev, hasPrev := m.probes[h.ID]
		if hasPrev {
			// Skip repeating failed auth / config / host_key probes in automatic background loops
			if prev.Failure == FailureAuth || prev.Failure == FailureConfig ||
				prev.Failure == FailureHostKeyUnknown || prev.Failure == FailureHostKeyChanged || prev.Failure == FailureHostKeyRevoked {
				continue
			}
			if t, pErr := time.Parse(time.RFC3339, prev.SampledAt); pErr == nil && now.Sub(t) < maxAge {
				continue
			}
		} else if onlyConnectedOrKnown {
			m.poolMu.Lock()
			_, inPool := m.pool[h.ID]
			m.poolMu.Unlock()
			if !inPool {
				continue
			}
		}
		due = append(due, h)
	}
	m.probesMu.RUnlock()

	if len(due) == 0 {
		return m.CachedProbes()
	}
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for _, h := range due {
		wg.Add(1)
		go func(entry HostEntry) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}
			_, _ = m.ProbeHost(ctx, entry.ID)
		}(h)
	}
	wg.Wait()
	return m.CachedProbes()
}

// HostAlertSummary returns human-readable alert summaries across probed remote hosts, VPS expiry warnings, and backup failures.
func (m *Manager) HostAlertSummary() []string {
	hosts, err := m.load()
	if err != nil || len(hosts) == 0 {
		return nil
	}
	names := make(map[string]string, len(hosts))
	var alerts []string
	for _, h := range hosts {
		names[h.ID] = h.Name
		if days := computeDaysUntilExpiry(h.ExpiresAt); days != nil {
			if *days < 0 {
				alerts = append(alerts, fmt.Sprintf("%s: VPS 已逾期 %d 天（%s）", h.Name, -*days, h.ExpiresAt))
			} else if *days <= 7 {
				alerts = append(alerts, fmt.Sprintf("%s: VPS 将于 %d 天后到期（%s）", h.Name, *days, h.ExpiresAt))
			}
		}
	}
	m.probesMu.RLock()
	for id, snap := range m.probes {
		name := names[id]
		if name == "" {
			continue
		}
		if snap.Alert != "" {
			alerts = append(alerts, fmt.Sprintf("%s: %s", name, snap.Alert))
		}
	}
	m.probesMu.RUnlock()
	if policies, bErr := m.ListBackupPolicies(); bErr == nil {
		for _, p := range policies {
			if p.Enabled && p.LastStatus == "failed" {
				alerts = append(alerts, fmt.Sprintf("备份告警 %s: %s", p.Title, p.LastSummary))
			}
		}
	}
	sort.Strings(alerts)
	return alerts
}

// GenerateAndDeployEd25519 generates a managed ed25519 keypair and appends its public key to remote ~/.ssh/authorized_keys under Journal protection.
func (m *Manager) GenerateAndDeployEd25519(ctx context.Context, idOrName string, tok safety.ConfirmToken) (HostView, error) {
	ctx, span := m.tel.StartFlow(ctx, "管理远程主机")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "生成 ed25519 密钥并部署到远程主机"); err != nil {
		retErr = err
		return HostView{}, err
	}
	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return HostView{}, err
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		retErr = err
		return HostView{}, err
	}
	pemBlock, err := gossh.MarshalPrivateKey(priv, "berth-"+h.ID)
	if err != nil {
		retErr = err
		return HostView{}, err
	}
	privBytes := pem.EncodeToMemory(pemBlock)
	sshPub, err := gossh.NewPublicKey(pub)
	if err != nil {
		retErr = err
		return HostView{}, err
	}
	pubLine := strings.TrimSpace(string(gossh.MarshalAuthorizedKey(sshPub))) + " berth@" + h.ID

	keysDir := filepath.Join(m.dataDir, "keys")
	keyFile := filepath.Join(keysDir, h.ID+"-ed25519.pem")
	prevKey, prevKeyErr := os.ReadFile(keyFile)
	keyBackup := sshFileBackupPayload{
		Path:       keyFile,
		Existed:    prevKeyErr == nil,
		TightenKey: true,
	}
	if prevKeyErr == nil {
		keyBackup.BeforeBase64 = base64.StdEncoding.EncodeToString(prevKey)
	}

	steps := []safety.TxStep{
		{
			Kind:    "ssh_private_key_import",
			Target:  keyFile,
			Summary: "生成托管 ed25519 私钥 " + filepath.Base(keyFile),
			Payload: keyBackup,
			Apply: func(context.Context) error {
				if err := os.MkdirAll(keysDir, 0o700); err != nil {
					return err
				}
				if err := safety.WriteFileAtomic(keyFile, privBytes, 0o600); err != nil {
					return err
				}
				return tightenPrivateKeyPerms(keyFile)
			},
			Rollback: func(context.Context) error {
				if prevKeyErr != nil {
					if rmErr := os.Remove(keyFile); rmErr != nil && !os.IsNotExist(rmErr) {
						return rmErr
					}
					return nil
				}
				if wErr := safety.WriteFileAtomic(keyFile, prevKey, 0o600); wErr != nil {
					return wErr
				}
				return tightenPrivateKeyPerms(keyFile)
			},
		},
		{
			Kind:    "ssh_deploy_authorized_key",
			Target:  h.ID,
			Summary: "写入远端 ~/.ssh/authorized_keys " + h.Name,
			Apply: func(stepCtx context.Context) error {
				qLine := shellQuotePOSIX(pubLine)
				deployCmd := fmt.Sprintf("mkdir -p ~/.ssh && chmod 700 ~/.ssh && (grep -qxF %s ~/.ssh/authorized_keys 2>/dev/null || printf '%%s\\n' %s >> ~/.ssh/authorized_keys) && chmod 600 ~/.ssh/authorized_keys", qLine, qLine)
				out, exitCode, dErr := m.execViaPool(stepCtx, h, deployCmd)
				if dErr != nil {
					return dErr
				}
				if exitCode != 0 {
					return fmt.Errorf("部署公钥失败 (退出码 %d): %s", exitCode, strings.TrimSpace(string(out)))
				}
				return nil
			},
		},
	}

	if _, err := safety.RunJournaled(ctx, m.dataDir, "部署托管 SSH 密钥", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
		retErr = err
		return HostView{}, err
	}
	h.AuthMode = "key"
	h.KeyPath = keyFile
	saved, sErr := m.SaveHost(ctx, h, "", tok)
	retErr = sErr
	return saved, sErr
}
