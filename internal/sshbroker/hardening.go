package sshbroker

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

type SSHHardeningOptions struct {
	HostID          string `json:"host_id"`
	DisablePassword bool   `json:"disable_password"`
	NewPort         int    `json:"new_port,omitempty"`
}

type SSHHardeningResult struct {
	HostID           string   `json:"host_id"`
	Stage            string   `json:"stage"` // completed | waiting_firewall | reverted
	KeyDeployed      bool     `json:"key_deployed"`
	KeyVerified      bool     `json:"key_verified"`
	PasswordDisabled bool     `json:"password_disabled"`
	OldPort          int      `json:"old_port"`
	ActivePort       int      `json:"active_port"`
	PendingPort      int      `json:"pending_port,omitempty"`
	FirewallHint     string   `json:"firewall_hint,omitempty"`
	Summary          string   `json:"summary"`
	Steps            []string `json:"steps"`
}

type pendingHardeningState struct {
	OldPort         int
	NewPort         int
	DisablePassword bool
	StartedAt       time.Time
}

type ManagedKeyInfo struct {
	Name        string   `json:"name"`
	Path        string   `json:"path"`
	KeyType     string   `json:"key_type,omitempty"`
	Fingerprint string   `json:"fingerprint,omitempty"`
	PublicKey   string   `json:"public_key,omitempty"`
	Managed     bool     `json:"managed"`
	UsedBy      []string `json:"used_by"`
}

type KnownHostEntryView struct {
	Hosts       string `json:"hosts"`
	KeyType     string `json:"key_type"`
	Fingerprint string `json:"fingerprint"`
	Revoked     bool   `json:"revoked,omitempty"`
	LineNumber  int    `json:"line_number"`
}

func (m *Manager) pendingHardeningPort(hostID string) int {
	m.hardenMu.Lock()
	defer m.hardenMu.Unlock()
	if st, ok := m.pendingHarden[hostID]; ok && st != nil {
		return st.NewPort
	}
	return 0
}

// SuggestUnusedHighPort inspects currently listening TCP ports on the remote host and returns a random unused port in 30000–59999.
func (m *Manager) SuggestUnusedHighPort(ctx context.Context, idOrName string) (int, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return 0, err
	}
	used := map[int]bool{22: true, h.Port: true}
	pctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	if out, _, eErr := m.execViaPool(pctx, h, `sh -c 'ss -tulnH 2>/dev/null || netstat -tuln 2>/dev/null'`); eErr == nil {
		for _, line := range strings.Split(string(out), "\n") {
			for _, field := range strings.Fields(line) {
				if idx := strings.LastIndex(field, ":"); idx >= 0 && idx+1 < len(field) {
					if p, pErr := strconv.Atoi(field[idx+1:]); pErr == nil && p > 0 && p <= 65535 {
						used[p] = true
					}
				}
			}
		}
	}
	for i := 0; i < 64; i++ {
		n, rErr := rand.Int(rand.Reader, big.NewInt(30000))
		if rErr != nil {
			break
		}
		cand := 30000 + int(n.Int64())
		if !used[cand] {
			return cand, nil
		}
	}
	for cand := 38521; cand < 59999; cand += 137 {
		if !used[cand] {
			return cand, nil
		}
	}
	return 38521, nil
}

// verifyKeyOnlyLogin dials a brand-new SSH connection using ONLY public-key / ssh-agent authentication (never password),
// verifies the server host key against already-trusted host keys for h.Host:h.Port, and returns the server's public key.
func (m *Manager) verifyKeyOnlyLogin(ctx context.Context, h HostEntry, port int) (gossh.PublicKey, error) {
	var authMethods []gossh.AuthMethod
	var agentCloser func()

	if h.KeyPath != "" {
		cand := expandKeyPath(h.KeyPath)
		rawKey, rErr := os.ReadFile(cand)
		if rErr != nil {
			return nil, fmt.Errorf("读取私钥文件失败 (%s): %w", cand, rErr)
		}
		var signer gossh.Signer
		var pErr error
		var passphrase string
		if m.secrets != nil {
			passphrase, _ = m.secrets.Get(secretKeyFor(h.ID))
		}
		signer, pErr = gossh.ParsePrivateKey(rawKey)
		if pErr != nil && passphrase != "" {
			signer, pErr = gossh.ParsePrivateKeyWithPassphrase(rawKey, []byte(passphrase))
		}
		if pErr != nil {
			return nil, fmt.Errorf("解析私钥失败: %w", pErr)
		}
		authMethods = append(authMethods, gossh.PublicKeys(signer))
	}
	if h.AuthMode == "agent" || len(authMethods) == 0 {
		if agMethod, closer := openSSHAgent(); agMethod != nil {
			authMethods = append(authMethods, agMethod)
			if closer != nil {
				agentCloser = func() { _ = closer.Close() }
			}
		}
	}
	if agentCloser != nil {
		defer agentCloser()
	}
	if len(authMethods) == 0 {
		return nil, safety.NewInvalidError("当前主机尚未配置可用的 SSH 私钥或 ssh-agent")
	}

	origAddr := net.JoinHostPort(h.Host, strconv.Itoa(h.Port))
	khPath, err := m.knownHostsPath()
	if err != nil {
		return nil, err
	}
	khRaw, rErr := os.ReadFile(khPath)
	if rErr != nil {
		return nil, safety.NewBlockedError("host_key_untrusted", "请先信任当前主机指纹后再执行安全加固")
	}
	baseCb, cbErr := knownhosts.New(khPath)
	if cbErr != nil {
		return nil, fmt.Errorf("解析 known_hosts 失败: %w", cbErr)
	}

	var trustedFingerprints = map[string]bool{}
	origLines, _ := relevantKnownHosts(khRaw, hostCandidates(origAddr))
	for _, line := range origLines {
		_, _, pubKey, _, _, parseErr := gossh.ParseKnownHosts([]byte(line))
		if parseErr == nil && pubKey != nil {
			trustedFingerprints[gossh.FingerprintSHA256(pubKey)] = true
		}
	}

	var capturedKey gossh.PublicKey
	hkCallback := func(hostname string, remote net.Addr, key gossh.PublicKey) error {
		capturedKey = key
		if port == h.Port {
			return baseCb(hostname, remote, key)
		}
		fp := gossh.FingerprintSHA256(key)
		if len(trustedFingerprints) > 0 && trustedFingerprints[fp] {
			return nil
		}
		return baseCb(hostname, remote, key)
	}

	targetAddr := net.JoinHostPort(h.Host, strconv.Itoa(port))
	dctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()

	rawConn, jumpRelease, dErr := m.dialTargetConn(dctx, h, targetAddr, nil)
	if dErr != nil {
		return nil, dErr
	}
	if jumpRelease != nil {
		defer jumpRelease()
	}
	cfg := &gossh.ClientConfig{
		User:            h.User,
		Auth:            authMethods,
		HostKeyCallback: hkCallback,
		Timeout:         6 * time.Second,
	}
	cc, chans, reqs, hsErr := gossh.NewClientConn(rawConn, targetAddr, cfg)
	if hsErr != nil {
		_ = rawConn.Close()
		return nil, hsErr
	}
	client := gossh.NewClient(cc, chans, reqs)
	defer func() { _ = client.Close() }()

	sess, sErr := client.NewSession()
	if sErr != nil {
		return nil, sErr
	}
	defer func() { _ = sess.Close() }()

	out, runErr := sess.CombinedOutput("printf berth-key-ok")
	if runErr != nil {
		return nil, runErr
	}
	if strings.TrimSpace(string(out)) != "berth-key-ok" {
		return nil, errors.New("公钥测试会话返回结果异常")
	}
	return capturedKey, nil
}

func buildRemoteHardeningScript(ports []int, disablePassword bool, allowPort int) string {
	var dropInLines []string
	dropInLines = append(dropInLines, "# Managed by Berth SSH Hardening")
	dropInLines = append(dropInLines, "PubkeyAuthentication yes")
	if disablePassword {
		dropInLines = append(dropInLines,
			"PasswordAuthentication no",
			"KbdInteractiveAuthentication no",
			"ChallengeResponseAuthentication no",
		)
	}
	for _, p := range ports {
		if p > 0 {
			dropInLines = append(dropInLines, fmt.Sprintf("Port %d", p))
		}
	}
	dropInContent := strings.Join(dropInLines, "\n") + "\n"

	var sockLines []string
	if len(ports) > 0 {
		sockLines = append(sockLines, "[Socket]", "ListenStream=")
		for _, p := range ports {
			if p > 0 {
				sockLines = append(sockLines, fmt.Sprintf("ListenStream=%d", p))
			}
		}
	}
	sockContent := strings.Join(sockLines, "\n") + "\n"

	var fwSnippet string
	if allowPort > 0 {
		fwSnippet = fmt.Sprintf(`
if command -v ufw >/dev/null 2>&1; then
  if $SUDO ufw status 2>/dev/null | grep -qi "Status: active"; then
    $SUDO ufw allow %d/tcp >/dev/null 2>&1 || true
  fi
fi
if command -v firewall-cmd >/dev/null 2>&1; then
  if $SUDO firewall-cmd --state >/dev/null 2>&1; then
    $SUDO firewall-cmd --permanent --add-port=%d/tcp >/dev/null 2>&1 || true
    $SUDO firewall-cmd --reload >/dev/null 2>&1 || true
  fi
fi
if command -v semanage >/dev/null 2>&1 && command -v getenforce >/dev/null 2>&1; then
  if [ "$(getenforce 2>/dev/null)" = "Enforcing" ]; then
    $SUDO semanage port -a -t ssh_port_t -p tcp %d >/dev/null 2>&1 || $SUDO semanage port -m -t ssh_port_t -p tcp %d >/dev/null 2>&1 || true
  fi
fi
`, allowPort, allowPort, allowPort, allowPort)
	}

	var mainFallback string
	if disablePassword {
		mainFallback += `
  $SUDO sed -i -E 's/^[[:space:]]*#?[[:space:]]*PasswordAuthentication[[:space:]].*$/PasswordAuthentication no/I' /etc/ssh/sshd_config
  if ! grep -qiE '^[[:space:]]*PasswordAuthentication[[:space:]]+' /etc/ssh/sshd_config; then
    __tmp_pa=$(mktemp)
    cp /etc/ssh/sshd_config "$__tmp_pa"
    printf '\nPasswordAuthentication no\n' >> "$__tmp_pa"
    $SUDO cp "$__tmp_pa" /etc/ssh/sshd_config
    rm -f "$__tmp_pa"
  fi`
	}
	if len(ports) > 0 {
		var portLines string
		for _, p := range ports {
			if p > 0 {
				portLines += fmt.Sprintf("Port %d\\n", p)
			}
		}
		mainFallback += fmt.Sprintf(`
  $SUDO sed -i -E '/^[[:space:]]*Port[[:space:]]+[0-9]+/d' /etc/ssh/sshd_config
  __tmp_pt=$(mktemp)
  cp /etc/ssh/sshd_config "$__tmp_pt"
  printf '%s' >> "$__tmp_pt"
  $SUDO cp "$__tmp_pt" /etc/ssh/sshd_config
  rm -f "$__tmp_pt"`, portLines)
	}

	script := fmt.Sprintf(`set -e
SUDO=""
if [ "$(id -u)" != "0" ]; then
  SUDO="sudo"
fi
SSHD_BIN=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)
if [ -f /etc/ssh/sshd_config ] && [ ! -f /etc/ssh/sshd_config.berth-bak ]; then
  $SUDO cp -p /etc/ssh/sshd_config /etc/ssh/sshd_config.berth-bak
fi
%s
if [ -d /etc/ssh/sshd_config.d ] && grep -qiE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d' /etc/ssh/sshd_config 2>/dev/null; then
  __tmp_di=$(mktemp)
  printf %%s %s > "$__tmp_di"
  $SUDO cp "$__tmp_di" /etc/ssh/sshd_config.d/00-berth-hardening.conf
  rm -f "$__tmp_di"
  $SUDO chmod 644 /etc/ssh/sshd_config.d/00-berth-hardening.conf
  if [ %d -gt 0 ]; then
    $SUDO sed -i -E 's/^[[:space:]]*(Port[[:space:]]+[0-9]+)/# berth-commented \1/' /etc/ssh/sshd_config || true
  fi
else
%s
fi

if ! $SUDO "$SSHD_BIN" -t 2>&1; then
  $SUDO rm -f /etc/ssh/sshd_config.d/00-berth-hardening.conf
  if [ -f /etc/ssh/sshd_config.berth-bak ]; then
    $SUDO cp -p /etc/ssh/sshd_config.berth-bak /etc/ssh/sshd_config
  fi
  echo "sshd -t 配置语法检查未通过，已自动回滚原配置" >&2
  exit 1
fi

if [ %d -gt 0 ] && command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet ssh.socket 2>/dev/null; then
  $SUDO mkdir -p /etc/systemd/system/ssh.socket.d
  __tmp_sk=$(mktemp)
  printf %%s %s > "$__tmp_sk"
  $SUDO cp "$__tmp_sk" /etc/systemd/system/ssh.socket.d/berth-port.conf
  rm -f "$__tmp_sk"
  $SUDO chmod 644 /etc/systemd/system/ssh.socket.d/berth-port.conf
  $SUDO systemctl daemon-reload
  $SUDO systemctl restart ssh.socket
fi

if command -v systemctl >/dev/null 2>&1; then
  $SUDO systemctl reload sshd 2>/dev/null || $SUDO systemctl reload ssh 2>/dev/null || $SUDO systemctl restart sshd 2>/dev/null || $SUDO systemctl restart ssh 2>/dev/null
elif command -v service >/dev/null 2>&1; then
  $SUDO service sshd reload 2>/dev/null || $SUDO service ssh reload 2>/dev/null
fi
echo "BERTH_HARDEN_OK"
`, fwSnippet, shellQuotePOSIX(dropInContent), len(ports), mainFallback, len(ports), shellQuotePOSIX(sockContent))

	return script
}

// ApplySSHHardening executes the lockout-proof SSH hardening workflow:
// 1. Deploys managed Ed25519 key automatically if host still uses password mode;
// 2. Verifies key-only login on a fresh connection BEFORE changing sshd;
// 3. Applies decoupled password-disable and/or dual-port staging + live dial verification before dropping old port.
func (m *Manager) ApplySSHHardening(ctx context.Context, opts SSHHardeningOptions, tok safety.ConfirmToken) (SSHHardeningResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "加固远程SSH")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "执行远程主机 SSH 安全加固"); err != nil {
		retErr = err
		return SSHHardeningResult{}, err
	}
	h, err := m.findHost(opts.HostID)
	if err != nil {
		retErr = err
		return SSHHardeningResult{}, err
	}
	targetPort := opts.NewPort
	if targetPort < 0 || (targetPort > 0 && (targetPort < 1024 || targetPort > 65535)) {
		retErr = safety.NewInvalidError("SSH 高位端口请设置在 1024–65535 之间")
		return SSHHardeningResult{}, retErr
	}
	if !opts.DisablePassword && (targetPort == 0 || targetPort == h.Port) && h.AuthMode != "password" {
		retErr = safety.NewInvalidError("请至少勾选「关闭密码登录」或指定新的高位端口")
		return SSHHardeningResult{}, retErr
	}

	res := SSHHardeningResult{
		HostID:     h.ID,
		OldPort:    h.Port,
		ActivePort: h.Port,
	}

	if h.AuthMode == "password" || (h.AuthMode == "key" && strings.TrimSpace(h.KeyPath) == "") {
		hv, dErr := m.GenerateAndDeployEd25519(ctx, h.ID, tok)
		if dErr != nil {
			retErr = fmt.Errorf("自动生成并部署 Ed25519 密钥失败: %w", dErr)
			return res, retErr
		}
		h = hv.HostEntry
		res.KeyDeployed = true
		res.Steps = append(res.Steps, "已生成本机托管 Ed25519 密钥并写入远端 ~/.ssh/authorized_keys")
	}

	if _, vErr := m.verifyKeyOnlyLogin(ctx, h, h.Port); vErr != nil {
		retErr = safety.NewBlockedError("ssh_key_verify_failed", fmt.Sprintf("纯密钥独立拨号验证未通过，已中止修改 sshd 防止锁死: %v", vErr))
		return res, retErr
	}
	res.KeyVerified = true
	res.Steps = append(res.Steps, fmt.Sprintf("已独立拨号验证 %s:%d 纯密钥登录可用", h.Host, h.Port))

	// Path A: Only disable password login (no port change -> zero cloud security group dependency)
	if targetPort == 0 || targetPort == h.Port {
		if opts.DisablePassword {
			script := buildRemoteHardeningScript(nil, true, 0)
			out, exitCode, eErr := m.execWithAutoSudo(ctx, h, script)
			if eErr != nil || exitCode != 0 {
				detail := strings.TrimSpace(string(out))
				if eErr != nil && detail == "" {
					detail = eErr.Error()
				}
				retErr = fmt.Errorf("写入 sshd 禁密码配置失败: %s", detail)
				return res, retErr
			}
			res.PasswordDisabled = true
			res.Steps = append(res.Steps, "已写入 00-berth-hardening.conf 关闭密码认证并通过 sshd -t 语法核验")
		}
		res.Stage = "completed"
		res.Summary = "已完成仅密钥登录加固（端口保持不变，无需调整云安全组）"
		_, _ = m.ProbeHost(ctx, h.ID)
		m.tel.Audit(ctx, "加固远程SSH", "ssh_harden_key_only", h.ID, "ok", nil)
		return res, nil
	}

	// Path B: Dual-port staging (oldPort + targetPort both active) before live client dial check
	stageScript := buildRemoteHardeningScript([]int{h.Port, targetPort}, false, targetPort)
	out, exitCode, eErr := m.execWithAutoSudo(ctx, h, stageScript)
	if eErr != nil || exitCode != 0 {
		detail := strings.TrimSpace(string(out))
		if eErr != nil && detail == "" {
			detail = eErr.Error()
		}
		retErr = fmt.Errorf("配置双端口过渡监听失败: %s", detail)
		return res, retErr
	}
	res.Steps = append(res.Steps, fmt.Sprintf("已在主机内部同时开启端口 %d 与 %d 并放行系统防火墙", h.Port, targetPort))

	time.Sleep(150 * time.Millisecond)
	serverPubKey, dialErr := m.verifyKeyOnlyLogin(ctx, h, targetPort)
	if dialErr != nil {
		m.hardenMu.Lock()
		m.pendingHarden[h.ID] = &pendingHardeningState{
			OldPort:         h.Port,
			NewPort:         targetPort,
			DisablePassword: opts.DisablePassword,
			StartedAt:       time.Now(),
		}
		m.hardenMu.Unlock()
		_, _ = m.ProbeHost(ctx, h.ID)

		res.Stage = "waiting_firewall"
		res.PendingPort = targetPort
		res.FirewallHint = fmt.Sprintf("服务器内部已监听 TCP %d，但本机直连超时。请前往云厂商控制台（如腾讯云安全组 / 轻量防火墙）放行 TCP %d 后点击「重试完成切换」；原端口 %d 仍保持在线，不会失联。", targetPort, targetPort, h.Port)
		res.Summary = fmt.Sprintf("等待云安全组放行 TCP %d（原端口 %d 保持在线）", targetPort, h.Port)
		m.tel.Audit(ctx, "加固远程SSH", "ssh_harden_waiting_firewall", h.ID, "ok", map[string]string{
			"new_port": strconv.Itoa(targetPort),
		})
		return res, nil
	}

	return m.completePortCutover(ctx, h, targetPort, opts.DisablePassword, serverPubKey, res.Steps, res.KeyDeployed, tok)
}

// FinalizeSSHHardening retries dialing the staged high port after the user opens the cloud security group, and completes cutover once reachable.
func (m *Manager) FinalizeSSHHardening(ctx context.Context, hostID string, newPort int, disablePassword bool, tok safety.ConfirmToken) (SSHHardeningResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "加固远程SSH")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "完成远程主机 SSH 高位端口切换"); err != nil {
		retErr = err
		return SSHHardeningResult{}, err
	}
	h, err := m.findHost(hostID)
	if err != nil {
		retErr = err
		return SSHHardeningResult{}, err
	}
	m.hardenMu.Lock()
	st := m.pendingHarden[h.ID]
	m.hardenMu.Unlock()
	if newPort <= 0 && st != nil {
		newPort = st.NewPort
		disablePassword = st.DisablePassword
	}
	if newPort <= 0 || newPort == h.Port {
		retErr = safety.NewInvalidError("当前没有待切换的新 SSH 端口")
		return SSHHardeningResult{}, retErr
	}

	serverPubKey, dialErr := m.verifyKeyOnlyLogin(ctx, h, newPort)
	if dialErr != nil {
		return SSHHardeningResult{
			HostID:       h.ID,
			Stage:        "waiting_firewall",
			OldPort:      h.Port,
			ActivePort:   h.Port,
			PendingPort:  newPort,
			KeyVerified:  true,
			FirewallHint: fmt.Sprintf("本机连接 %s:%d 仍未接通（%v）。请确认云安全组/防火墙已放行 TCP %d 后再试，或点击「一键还原」撤回。", h.Host, newPort, dialErr, newPort),
			Summary:      fmt.Sprintf("TCP %d 仍未放行，原端口 %d 正常在线", newPort, h.Port),
		}, nil
	}

	steps := []string{fmt.Sprintf("本机直连新端口 %s:%d 纯密钥验证通过", h.Host, newPort)}
	return m.completePortCutover(ctx, h, newPort, disablePassword, serverPubKey, steps, false, tok)
}

func (m *Manager) completePortCutover(
	ctx context.Context,
	h HostEntry,
	newPort int,
	disablePassword bool,
	serverPubKey gossh.PublicKey,
	steps []string,
	keyDeployed bool,
	tok safety.ConfirmToken,
) (SSHHardeningResult, error) {
	oldPort := h.Port
	finalScript := buildRemoteHardeningScript([]int{newPort}, disablePassword, 0)
	out, exitCode, eErr := m.execWithAutoSudo(ctx, h, finalScript)
	if eErr != nil || exitCode != 0 {
		detail := strings.TrimSpace(string(out))
		if eErr != nil && detail == "" {
			detail = eErr.Error()
		}
		return SSHHardeningResult{}, fmt.Errorf("收口切换单端口 %d 失败: %s", newPort, detail)
	}
	steps = append(steps, fmt.Sprintf("已收口切换至单端口 %d%s", newPort, map[bool]string{true: " 并关闭密码登录", false: ""}[disablePassword]))

	if serverPubKey != nil {
		if err := m.recordNewPortHostKey(ctx, h.Host, newPort, serverPubKey); err != nil {
			return SSHHardeningResult{}, err
		}
		steps = append(steps, fmt.Sprintf("已同步记录 [%s]:%d 主机密钥指纹至 known_hosts", h.Host, newPort))
	}

	m.hardenMu.Lock()
	delete(m.pendingHarden, h.ID)
	m.hardenMu.Unlock()

	h.Port = newPort
	if _, sErr := m.SaveHost(ctx, h, "", tok); sErr != nil {
		return SSHHardeningResult{}, sErr
	}
	steps = append(steps, fmt.Sprintf("已原子更新 Berth 主机台账端口 %d -> %d", oldPort, newPort))

	_, _ = m.ProbeHost(ctx, h.ID)
	m.tel.Audit(ctx, "加固远程SSH", "ssh_harden_completed", h.ID, "ok", map[string]string{
		"old_port": strconv.Itoa(oldPort),
		"new_port": strconv.Itoa(newPort),
	})
	return SSHHardeningResult{
		HostID:           h.ID,
		Stage:            "completed",
		KeyDeployed:      keyDeployed,
		KeyVerified:      true,
		PasswordDisabled: disablePassword,
		OldPort:          oldPort,
		ActivePort:       newPort,
		Summary:          fmt.Sprintf("已安全切换至端口 %d%s", newPort, map[bool]string{true: " 并启用仅密钥登录", false: ""}[disablePassword]),
		Steps:            steps,
	}, nil
}

func (m *Manager) recordNewPortHostKey(ctx context.Context, host string, newPort int, pubKey gossh.PublicKey) error {
	path, err := m.knownHostsPath()
	if err != nil {
		return err
	}
	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		return err
	}
	defer lock.Release()

	before, rErr := os.ReadFile(path)
	existed := rErr == nil
	if rErr != nil && !os.IsNotExist(rErr) {
		return rErr
	}
	newAddr := net.JoinHostPort(host, strconv.Itoa(newPort))
	cands := hostCandidates(newAddr)
	newContent := rewriteKnownHosts(before, cands, knownhosts.Line([]string{knownhosts.Normalize(newAddr)}, pubKey))
	backup := knownHostsBackup{Path: path, Existed: existed, Before: string(before)}

	_, err = safety.RunJournaledLocked(ctx, m.dataDir, "同步 SSH 新端口主机密钥", telemetry.TraceIDFromContext(ctx), []safety.TxStep{{
		Kind:               "ssh_known_hosts_write",
		Target:             path,
		Summary:            fmt.Sprintf("写入 %s 主机密钥记录", newAddr),
		Payload:            backup,
		RollbackOnApplyErr: true,
		Apply: func(context.Context) error {
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				return err
			}
			return m.writeKnownHosts(path, newContent)
		},
		Rollback: func(context.Context) error {
			raw, mErr := json.Marshal(backup)
			if mErr != nil {
				return mErr
			}
			return restoreKnownHosts(raw)
		},
	}})
	return err
}

// RevertSSHHardening rolls back staged sshd hardening changes on the remote server while the original port is still active.
func (m *Manager) RevertSSHHardening(ctx context.Context, hostID string, tok safety.ConfirmToken) (SSHHardeningResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "加固远程SSH")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "还原远程主机 SSH 配置"); err != nil {
		retErr = err
		return SSHHardeningResult{}, err
	}
	h, err := m.findHost(hostID)
	if err != nil {
		retErr = err
		return SSHHardeningResult{}, err
	}
	revertScript := `set -e
SUDO=""
if [ "$(id -u)" != "0" ]; then
  SUDO="sudo"
fi
$SUDO rm -f /etc/ssh/sshd_config.d/00-berth-hardening.conf
if [ -f /etc/ssh/sshd_config.berth-bak ]; then
  $SUDO cp -p /etc/ssh/sshd_config.berth-bak /etc/ssh/sshd_config
fi
if [ -f /etc/systemd/system/ssh.socket.d/berth-port.conf ]; then
  $SUDO rm -f /etc/systemd/system/ssh.socket.d/berth-port.conf
  $SUDO systemctl daemon-reload 2>/dev/null || true
  $SUDO systemctl restart ssh.socket 2>/dev/null || true
fi
if command -v systemctl >/dev/null 2>&1; then
  $SUDO systemctl reload sshd 2>/dev/null || $SUDO systemctl reload ssh 2>/dev/null || $SUDO systemctl restart sshd 2>/dev/null || $SUDO systemctl restart ssh 2>/dev/null
elif command -v service >/dev/null 2>&1; then
  $SUDO service sshd reload 2>/dev/null || $SUDO service ssh reload 2>/dev/null
fi
echo "BERTH_REVERT_OK"
`
	out, exitCode, eErr := m.execWithAutoSudo(ctx, h, revertScript)
	if eErr != nil || exitCode != 0 {
		detail := strings.TrimSpace(string(out))
		if eErr != nil && detail == "" {
			detail = eErr.Error()
		}
		retErr = fmt.Errorf("还原远端 sshd 配置失败: %s", detail)
		return SSHHardeningResult{}, retErr
	}
	m.hardenMu.Lock()
	delete(m.pendingHarden, h.ID)
	m.hardenMu.Unlock()
	_, _ = m.ProbeHost(ctx, h.ID)

	m.tel.Audit(ctx, "加固远程SSH", "ssh_harden_reverted", h.ID, "ok", nil)
	return SSHHardeningResult{
		HostID:     h.ID,
		Stage:      "reverted",
		OldPort:    h.Port,
		ActivePort: h.Port,
		Summary:    fmt.Sprintf("已还原 %s 的远端 sshd 配置，继续保持端口 %d", h.Name, h.Port),
		Steps:      []string{"已移除 00-berth-hardening.conf 并恢复 sshd_config.berth-bak"},
	}, nil
}

// ListManagedKeys inspects Berth-managed private keys and ~/.ssh/*.pub keys without exposing any private key material.
func (m *Manager) ListManagedKeys() ([]ManagedKeyInfo, error) {
	hosts, _ := m.load()
	usedMap := map[string][]string{}
	for _, h := range hosts {
		if h.KeyPath != "" {
			clean := filepath.Clean(expandKeyPath(h.KeyPath))
			usedMap[clean] = append(usedMap[clean], h.Name)
		}
	}

	var out []ManagedKeyInfo
	seen := map[string]bool{}
	addKeyFile := func(privPath string, managed bool) {
		clean := filepath.Clean(privPath)
		if seen[clean] {
			return
		}
		seen[clean] = true
		info := ManagedKeyInfo{
			Name:    filepath.Base(clean),
			Path:    clean,
			Managed: managed,
			UsedBy:  usedMap[clean],
		}
		if info.UsedBy == nil {
			info.UsedBy = []string{}
		}
		if pubRaw, err := os.ReadFile(clean + ".pub"); err == nil {
			if pub, _, _, _, pErr := gossh.ParseAuthorizedKey(pubRaw); pErr == nil {
				info.KeyType = pub.Type()
				info.Fingerprint = gossh.FingerprintSHA256(pub)
				info.PublicKey = strings.TrimSpace(string(pubRaw))
			}
		}
		if info.PublicKey == "" {
			if privRaw, err := os.ReadFile(clean); err == nil && len(privRaw) <= 128*1024 {
				if signer, sErr := gossh.ParsePrivateKey(privRaw); sErr == nil && signer != nil {
					pub := signer.PublicKey()
					info.KeyType = pub.Type()
					info.Fingerprint = gossh.FingerprintSHA256(pub)
					info.PublicKey = strings.TrimSpace(string(gossh.MarshalAuthorizedKey(pub)))
				}
			}
		}
		out = append(out, info)
	}

	keysDir := filepath.Join(m.dataDir, "keys")
	if entries, err := os.ReadDir(keysDir); err == nil {
		for _, e := range entries {
			if e.IsDir() || strings.HasSuffix(e.Name(), ".pub") {
				continue
			}
			addKeyFile(filepath.Join(keysDir, e.Name()), true)
		}
	}
	homeFn := m.homeDirFn
	if homeFn == nil {
		homeFn = os.UserHomeDir
	}
	if home, err := homeFn(); err == nil && home != "" {
		sshDir := filepath.Join(home, ".ssh")
		if entries, dErr := os.ReadDir(sshDir); dErr == nil {
			for _, e := range entries {
				name := e.Name()
				if e.IsDir() || !strings.HasSuffix(name, ".pub") {
					continue
				}
				priv := filepath.Join(sshDir, strings.TrimSuffix(name, ".pub"))
				if st, sErr := os.Stat(priv); sErr == nil && !st.IsDir() {
					addKeyFile(priv, false)
				}
			}
		}
	}
	for clean := range usedMap {
		if !seen[clean] {
			if st, err := os.Stat(clean); err == nil && !st.IsDir() {
				addKeyFile(clean, false)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Managed != out[j].Managed {
			return out[i].Managed
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// ListKnownHostsEntries parses ~/.ssh/known_hosts into structured fingerprint rows.
func (m *Manager) ListKnownHostsEntries() ([]KnownHostEntryView, error) {
	path, err := m.knownHostsPath()
	if err != nil {
		return []KnownHostEntryView{}, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return []KnownHostEntryView{}, nil
		}
		return nil, err
	}
	var out []KnownHostEntryView
	for idx, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		marker, hosts, pubKey, _, _, pErr := gossh.ParseKnownHosts([]byte(trimmed))
		if pErr != nil || pubKey == nil {
			continue
		}
		displayHosts := strings.Join(hosts, ", ")
		if strings.HasPrefix(displayHosts, "|1|") {
			displayHosts = "(哈希主机记录)"
		}
		out = append(out, KnownHostEntryView{
			Hosts:       displayHosts,
			KeyType:     pubKey.Type(),
			Fingerprint: gossh.FingerprintSHA256(pubKey),
			Revoked:     marker == "revoked",
			LineNumber:  idx + 1,
		})
	}
	return out, nil
}

// RemoveKnownHostEntry removes a specific line from ~/.ssh/known_hosts by 1-based line number + fingerprint match under Journal protection.
func (m *Manager) RemoveKnownHostEntry(ctx context.Context, lineNumber int, fingerprint string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "移除 known_hosts 主机指纹记录"); err != nil {
		return err
	}
	path, err := m.knownHostsPath()
	if err != nil {
		return err
	}
	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		return err
	}
	defer lock.Release()

	before, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	lines := strings.Split(strings.ReplaceAll(string(before), "\r\n", "\n"), "\n")
	if lineNumber <= 0 || lineNumber > len(lines) {
		return safety.NewInvalidError("指定的 known_hosts 行号超出范围")
	}
	targetLine := strings.TrimSpace(lines[lineNumber-1])
	_, _, pubKey, _, _, pErr := gossh.ParseKnownHosts([]byte(targetLine))
	if pErr != nil || pubKey == nil || (fingerprint != "" && gossh.FingerprintSHA256(pubKey) != fingerprint) {
		return safety.NewBlockedError("known_hosts_changed", "known_hosts 内容已变化，请刷新后再移除")
	}

	var next bytes.Buffer
	for i, l := range lines {
		if i == lineNumber-1 {
			continue
		}
		if i == len(lines)-1 && l == "" {
			continue
		}
		next.WriteString(l)
		next.WriteByte('\n')
	}
	backup := knownHostsBackup{Path: path, Existed: true, Before: string(before)}
	_, err = safety.RunJournaledLocked(ctx, m.dataDir, "移除 known_hosts 指纹", telemetry.TraceIDFromContext(ctx), []safety.TxStep{{
		Kind:               "ssh_known_hosts_write",
		Target:             path,
		Summary:            fmt.Sprintf("移除 known_hosts 第 %d 行 (%s)", lineNumber, fingerprint),
		Payload:            backup,
		RollbackOnApplyErr: true,
		Apply: func(context.Context) error {
			return m.writeKnownHosts(path, next.Bytes())
		},
		Rollback: func(context.Context) error {
			raw, mErr := json.Marshal(backup)
			if mErr != nil {
				return mErr
			}
			return restoreKnownHosts(raw)
		},
	}})
	return err
}

// SaveSudoPassword stores or clears the dedicated sudo password in the OS keyring (`ssh-sudo:<id>`) without ever writing plaintext to disk.
func (m *Manager) SaveSudoPassword(ctx context.Context, idOrName, password string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "更新远程主机 sudo 托管口令"); err != nil {
		return err
	}
	h, err := m.findHost(idOrName)
	if err != nil {
		return err
	}
	if m.secrets == nil {
		return safety.NewBlockedError("keyring_unavailable", "当前环境未挂载系统钥匙串")
	}
	key := "ssh-sudo:" + h.ID
	if password == "" {
		if err := m.secrets.Delete(key); err != nil {
			return err
		}
		m.tel.Audit(ctx, "保存主机配置", "ssh_sudo_secret_cleared", h.ID, "ok", nil)
		return nil
	}
	if err := m.secrets.Set(key, password); err != nil {
		return err
	}
	m.tel.Audit(ctx, "保存主机配置", "ssh_sudo_secret_saved", h.ID, "ok", nil)
	return nil
}
