package sshbroker

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

// 测连与连接池共用的失败分类。
const (
	FailureHostKeyChanged = "host_key_changed"
	FailureHostKeyUnknown = "host_key_unknown"
	FailureHostKeyRevoked = "host_key_revoked"
	FailureAuth           = "auth"
	FailureNetwork        = "network"
	FailureConfig         = "config"

	trustPlanKind = "ssh_trust_host_key"
)

// RecordedHostKey 是 known_hosts 中已记录的一条密钥。
type RecordedHostKey struct {
	Type        string `json:"type"`
	Fingerprint string `json:"fingerprint"`
	Source      string `json:"source,omitempty"`
}

// HostKeyDetail 描述主机密钥失败：服务器当前给出的密钥、已记录的密钥，以及可用于信任的计划凭证。
type HostKeyDetail struct {
	Address     string            `json:"address"`
	KeyType     string            `json:"key_type"`
	Fingerprint string            `json:"fingerprint"`
	PublicKey   string            `json:"public_key,omitempty"`
	Recorded    []RecordedHostKey `json:"recorded,omitempty"`
	PlanID      string            `json:"plan_id,omitempty"`
	PlanDigest  string            `json:"plan_digest,omitempty"`
}

// HostKeyError 是主机密钥校验失败时 HostKeyCallback 返回的带类型错误。
type HostKeyError struct {
	Kind   string
	Detail HostKeyDetail
}

func (e *HostKeyError) Error() string {
	d := e.Detail
	switch e.Kind {
	case FailureHostKeyChanged:
		rec := make([]string, 0, len(d.Recorded))
		for _, r := range d.Recorded {
			rec = append(rec, r.Fingerprint)
		}
		return fmt.Sprintf("远程主机 %s 的 %s 指纹 %s 与 known_hosts 已记录的 %s 不一致", d.Address, d.KeyType, d.Fingerprint, strings.Join(rec, "、"))
	case FailureHostKeyRevoked:
		return fmt.Sprintf("远程主机 %s 的 %s 密钥 %s 已在 known_hosts 中标记为 @revoked，拒绝连接", d.Address, d.KeyType, d.Fingerprint)
	default:
		return fmt.Sprintf("远程主机 %s 尚未记录在 known_hosts，当前 %s 指纹为 %s，需核对后才能信任", d.Address, d.KeyType, d.Fingerprint)
	}
}

func newHostKeyError(kind, hostname string, key gossh.PublicKey, recorded []RecordedHostKey) *HostKeyError {
	return &HostKeyError{
		Kind: kind,
		Detail: HostKeyDetail{
			Address:     hostname,
			KeyType:     key.Type(),
			Fingerprint: gossh.FingerprintSHA256(key),
			PublicKey:   strings.TrimSpace(string(gossh.MarshalAuthorizedKey(key))),
			Recorded:    recorded,
		},
	}
}

func (m *Manager) knownHostsPath() (string, error) {
	fn := m.homeDirFn
	if fn == nil {
		fn = os.UserHomeDir
	}
	home, err := fn()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", safety.NewBlockedError("ssh_home_missing", "无法定位当前用户目录，不能校验主机密钥")
	}
	return filepath.Join(home, ".ssh", "known_hosts"), nil
}

// hostKeyCallback 严格校验主机密钥：未知主机、指纹变化、@revoked 都返回带类型的 HostKeyError，
// known_hosts 缺失按“未知主机”处理，解析失败直接报错，绝不回退到 InsecureIgnoreHostKey。
func (m *Manager) hostKeyCallback() (gossh.HostKeyCallback, error) {
	path, err := m.knownHostsPath()
	if err != nil {
		return nil, err
	}
	st, statErr := os.Stat(path)
	if statErr != nil && !os.IsNotExist(statErr) {
		return nil, safety.NewBlockedError("known_hosts_unreadable", "无法读取 known_hosts: "+statErr.Error())
	}
	if os.IsNotExist(statErr) {
		return func(hostname string, _ net.Addr, key gossh.PublicKey) error {
			return newHostKeyError(FailureHostKeyUnknown, hostname, key, nil)
		}, nil
	}
	if st.IsDir() {
		return nil, safety.NewBlockedError("known_hosts_unreadable", "known_hosts 路径是目录，无法校验主机密钥")
	}
	cb, err := knownhosts.New(path)
	if err != nil {
		return nil, safety.NewBlockedError("known_hosts_unparsable", "known_hosts 解析失败，已拒绝连接: "+err.Error())
	}
	return func(hostname string, remote net.Addr, key gossh.PublicKey) error {
		cbErr := cb(hostname, remote, key)
		if cbErr == nil {
			return nil
		}
		var revoked *knownhosts.RevokedError
		if errors.As(cbErr, &revoked) {
			return newHostKeyError(FailureHostKeyRevoked, hostname, key, nil)
		}
		var keyErr *knownhosts.KeyError
		if errors.As(cbErr, &keyErr) {
			if len(keyErr.Want) == 0 {
				return newHostKeyError(FailureHostKeyUnknown, hostname, key, nil)
			}
			rec := make([]RecordedHostKey, 0, len(keyErr.Want))
			for _, w := range keyErr.Want {
				rec = append(rec, RecordedHostKey{
					Type:        w.Key.Type(),
					Fingerprint: gossh.FingerprintSHA256(w.Key),
					Source:      fmt.Sprintf("%s:%d", w.Filename, w.Line),
				})
			}
			return newHostKeyError(FailureHostKeyChanged, hostname, key, rec)
		}
		return cbErr
	}, nil
}

// classifyHandshakeErr 把握手错误归为 host_key_* / auth / network。
func classifyHandshakeErr(err error) (string, *HostKeyError) {
	var hke *HostKeyError
	if errors.As(err, &hke) {
		return hke.Kind, hke
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "unable to authenticate") || strings.Contains(msg, "no supported methods remain") || strings.Contains(msg, "permission denied") {
		return FailureAuth, nil
	}
	return FailureNetwork, nil
}

// handshakeError 供连接池使用：按分类包装握手错误，保留底层 *HostKeyError 以供 errors.As 解包。
func handshakeError(h HostEntry, err error) error {
	kind, hke := classifyHandshakeErr(err)
	switch kind {
	case FailureAuth:
		return fmt.Errorf("SSH 认证失败 (%s): %w", h.Name, err)
	case FailureNetwork:
		return fmt.Errorf("SSH 握手失败 (%s): %w", h.Name, err)
	default:
		return fmt.Errorf("SSH 主机密钥校验失败 (%s): %w", h.Name, hke)
	}
}

func (m *Manager) TestConnection(ctx context.Context, id string) (TestResult, error) {
	h, err := m.findHost(id)
	if err != nil {
		return TestResult{}, err
	}
	if err := validateSSHField(h.Host, "远程主机地址", true); err != nil {
		return TestResult{HostID: h.ID, Reachable: false, Failure: FailureConfig, Detail: err.Error()}, nil
	}
	if err := validateSSHField(h.User, "SSH 用户名", true); err != nil {
		return TestResult{HostID: h.ID, Reachable: false, Failure: FailureConfig, Detail: err.Error()}, nil
	}
	addr := net.JoinHostPort(h.Host, strconv.Itoa(h.Port))
	start := time.Now()
	fail := func(failure, detail string) TestResult {
		return TestResult{HostID: h.ID, Reachable: false, LatencyMS: time.Since(start).Milliseconds(), Failure: failure, Detail: detail}
	}

	cfg, agentCloser, cfgErr := m.buildClientConfig(h)
	if cfgErr != nil {
		return fail(FailureConfig, cfgErr.Error()), nil
	}
	cleanupAgent := func() {
		if agentCloser != nil {
			_ = agentCloser.Close()
		}
	}
	conn, jumpRelease, dialErr := m.dialTargetConn(ctx, h, addr, nil)
	if dialErr != nil {
		cleanupAgent()
		kind, _ := classifyHandshakeErr(dialErr)
		var coded *safety.CodedError
		if errors.As(dialErr, &coded) {
			kind = FailureConfig
		}
		return fail(kind, dialErr.Error()), nil
	}
	c, chans, reqs, hsErr := gossh.NewClientConn(conn, addr, cfg)
	if hsErr != nil {
		_ = conn.Close()
		if jumpRelease != nil {
			jumpRelease()
		}
		cleanupAgent()
		kind, hke := classifyHandshakeErr(hsErr)
		res := fail(kind, hsErr.Error())
		if hke != nil {
			res.Detail = hke.Error()
			m.attachHostKey(&res, h, addr, hke)
		}
		return res, nil
	}
	latency := time.Since(start).Milliseconds()
	banner := string(c.ServerVersion())
	client := gossh.NewClient(c, chans, reqs)

	// 测连握手成功后，若连接池中该主机尚无活跃连接，直接将本次连接入池预热，免去紧接着探测/执行时二次握手。
	pooled := false
	var evicted *pooledConn
	m.poolMu.Lock()
	if !m.closed {
		if existing, ok := m.pool[h.ID]; !ok {
			if len(m.pool) >= maxPoolConns {
				evicted = m.evictLRUIdleLocked()
			}
			if len(m.pool) < maxPoolConns {
				approved, _ := m.approvalStatusLocked(h.ID)
				m.pool[h.ID] = &pooledConn{
					hostID:       h.ID,
					client:       client,
					rawConn:      conn,
					agentCloser:  agentCloser,
					jumpRelease:  jumpRelease,
					activeChans:  0,
					lastUsedAt:   time.Now(),
					agentSession: approved,
				}
				pooled = true
			}
		} else if existing.activeChans == 0 {
			evicted = existing
			approved, _ := m.approvalStatusLocked(h.ID)
			m.pool[h.ID] = &pooledConn{
				hostID:       h.ID,
				client:       client,
				rawConn:      conn,
				agentCloser:  agentCloser,
				jumpRelease:  jumpRelease,
				activeChans:  0,
				lastUsedAt:   time.Now(),
				agentSession: approved,
			}
			pooled = true
		}
	}
	m.poolMu.Unlock()
	if evicted != nil {
		evicted.close()
	}
	if !pooled {
		_ = client.Close()
		if jumpRelease != nil {
			jumpRelease()
		}
		cleanupAgent()
	}

	return TestResult{
		HostID:    h.ID,
		Reachable: true,
		LatencyMS: latency,
		Banner:    banner,
	}, nil
}

type trustPayload struct {
	HostID      string `json:"host_id"`
	Address     string `json:"address"`
	KeyType     string `json:"key_type"`
	Fingerprint string `json:"fingerprint"`
	PublicKey   string `json:"public_key"`
}

func (m *Manager) buildHostKeyDetail(h HostEntry, addr string, hke *HostKeyError) HostKeyDetail {
	d := hke.Detail
	d.Address = addr
	if hke.Kind != FailureHostKeyRevoked {
		if path, err := m.knownHostsPath(); err == nil {
			raw, _ := os.ReadFile(path)
			lines, _ := relevantKnownHosts(raw, hostCandidates(addr))
			if digest, dErr := safety.DigestValue(lines); dErr == nil {
				plan, pErr := safety.SavePlan(m.dataDir, trustPlanKind, digest, trustPayload{
					HostID: h.ID, Address: addr, KeyType: d.KeyType, Fingerprint: d.Fingerprint, PublicKey: d.PublicKey,
				})
				if pErr == nil {
					d.PlanID = plan.PlanID
					d.PlanDigest = plan.Digest
				}
			}
		}
	}
	return d
}

// attachHostKey 为 changed / unknown 生成信任计划（凭证绑定指纹），随测连结果返回前端。
func (m *Manager) attachHostKey(res *TestResult, h HostEntry, addr string, hke *HostKeyError) {
	d := m.buildHostKeyDetail(h, addr, hke)
	res.HostKey = &d
}

func hostCandidates(addr string) []string {
	c := []string{knownhosts.Normalize(addr)}
	if host, port, err := net.SplitHostPort(addr); err == nil && port == "22" {
		c = append(c, "["+host+"]:22")
	}
	return c
}

func hostFieldMatches(field string, cands []string) bool {
	for _, h := range strings.Split(field, ",") {
		if strings.HasPrefix(h, "|1|") {
			parts := strings.Split(h, "|")
			if len(parts) != 4 {
				continue
			}
			salt, err := base64.StdEncoding.DecodeString(parts[2])
			if err != nil {
				continue
			}
			for _, cand := range cands {
				mac := hmac.New(sha1.New, salt)
				mac.Write([]byte(cand))
				if base64.StdEncoding.EncodeToString(mac.Sum(nil)) == parts[3] {
					return true
				}
			}
			continue
		}
		for _, cand := range cands {
			if strings.EqualFold(h, cand) {
				return true
			}
		}
	}
	return false
}

type knownHostsLine struct {
	marker    string
	hostField string
	keyText   string
}

func parseKnownHostsLine(line string) (knownHostsLine, bool) {
	t := strings.TrimSpace(line)
	if t == "" || strings.HasPrefix(t, "#") {
		return knownHostsLine{}, false
	}
	f := strings.Fields(t)
	var out knownHostsLine
	if strings.HasPrefix(f[0], "@") {
		out.marker = f[0]
		f = f[1:]
	}
	if len(f) < 3 {
		return knownHostsLine{}, false
	}
	out.hostField = f[0]
	out.keyText = f[1] + " " + f[2]
	return out, true
}

// relevantKnownHosts 返回与该地址相关的行（用于上下文摘要）和其中 @revoked 的密钥。
func relevantKnownHosts(raw []byte, cands []string) ([]string, []gossh.PublicKey) {
	lines := []string{}
	var revoked []gossh.PublicKey
	for _, l := range strings.Split(string(raw), "\n") {
		p, ok := parseKnownHostsLine(l)
		if !ok || !hostFieldMatches(p.hostField, cands) {
			continue
		}
		lines = append(lines, strings.TrimSpace(l))
		if p.marker == "@revoked" {
			if k, _, _, _, err := gossh.ParseAuthorizedKey([]byte(p.keyText)); err == nil {
				revoked = append(revoked, k)
			}
		}
	}
	return lines, revoked
}

// rewriteKnownHosts 只删除该地址的普通旧行（保留注释、其他主机、@revoked / @cert-authority），再追加新行。
func rewriteKnownHosts(raw []byte, cands []string, newLine string) []byte {
	crlf := bytes.Contains(raw, []byte("\r\n"))
	kept := []string{}
	if len(raw) > 0 {
		for _, l := range strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n") {
			if p, ok := parseKnownHostsLine(l); ok && p.marker == "" && hostFieldMatches(p.hostField, cands) {
				continue
			}
			kept = append(kept, l)
		}
	}
	if crlf {
		newLine += "\r"
	}
	kept = append(kept, newLine)
	return []byte(strings.Join(kept, "\n") + "\n")
}

var errScanDone = errors.New("keyscan done")

func algsForKeyType(keyType string) []string {
	if keyType == "ssh-rsa" {
		return []string{"rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"}
	}
	return []string{keyType}
}

// scanHostKey 重新向服务器取指定类型的主机密钥（只做到密钥交换，不认证）。
func scanHostKey(ctx context.Context, addr, keyType string) (gossh.PublicKey, error) {
	d := net.Dialer{Timeout: 8 * time.Second}
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("重新获取主机密钥失败: %w", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	var got gossh.PublicKey
	cfg := &gossh.ClientConfig{
		User:              "berth-keyscan",
		HostKeyAlgorithms: algsForKeyType(keyType),
		HostKeyCallback: func(_ string, _ net.Addr, k gossh.PublicKey) error {
			got = k
			return errScanDone
		},
		Timeout: 8 * time.Second,
	}
	_, _, _, hsErr := gossh.NewClientConn(conn, addr, cfg)
	if got != nil {
		return got, nil
	}
	return nil, fmt.Errorf("重新获取主机密钥失败: %w", hsErr)
}

type knownHostsBackup struct {
	Path    string `json:"path"`
	Existed bool   `json:"existed"`
	Before  string `json:"before"`
}

func restoreKnownHosts(raw json.RawMessage) error {
	var p knownHostsBackup
	if err := json.Unmarshal(raw, &p); err != nil {
		return err
	}
	if !p.Existed {
		if err := os.Remove(p.Path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	return safety.WriteFileAtomic(p.Path, []byte(p.Before), 0o600)
}

func init() {
	safety.RegisterReplayer("ssh_known_hosts_backup", func(_ context.Context, raw json.RawMessage) error {
		var p struct {
			BackupPath string `json:"backup_path"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		if p.BackupPath == "" {
			return nil
		}
		if err := os.Remove(p.BackupPath); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	})
	safety.RegisterReplayer("ssh_known_hosts_write", func(_ context.Context, raw json.RawMessage) error {
		return restoreKnownHosts(raw)
	})
}

func (m *Manager) writeKnownHosts(path string, content []byte) error {
	if m.writeFileFn != nil {
		return m.writeFileFn(path, content, 0o600)
	}
	return safety.WriteFileAtomic(path, content, 0o600)
}

// TrustHostKey 在核对指纹后把服务器当前密钥写入 ~/.ssh/known_hosts：
// 先在库函数层校验计划凭证，再重新 keyscan 比对指纹，最后经 Journal 备份并原子替换该主机的旧行。
func (m *Manager) TrustHostKey(ctx context.Context, hostID string, tok safety.ConfirmToken) (retErr error) {
	ctx, span := m.tel.StartFlow(ctx, "管理远程主机")
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "信任远程主机密钥"); err != nil {
		return err
	}
	if strings.TrimSpace(tok.PlanID) == "" || strings.TrimSpace(tok.PlanDigest) == "" {
		return safety.NewBlockedError("missing_plan", "缺少绑定指纹的信任计划，请重新测连后再信任")
	}
	if err := safety.ValidatePlanID(tok.PlanID); err != nil {
		return err
	}
	h, err := m.findHost(hostID)
	if err != nil {
		return err
	}
	addr := net.JoinHostPort(h.Host, strconv.Itoa(h.Port))

	var stored safety.StoredPlan
	if err := safety.ReadJSON(filepath.Join(m.dataDir, "state", "plans", tok.PlanID+".json"), &stored); err != nil {
		return safety.NewBlockedError("unknown_plan", "未找到本机登记的计划记录，请重新测连")
	}
	rawPayload, err := json.Marshal(stored.Payload)
	if err != nil {
		return err
	}
	var payload trustPayload
	if err := json.Unmarshal(rawPayload, &payload); err != nil {
		return safety.NewBlockedError("plan_payload_invalid", "信任计划内容无效，请重新测连")
	}
	if payload.HostID != h.ID || payload.Address != addr {
		return safety.NewBlockedError("plan_host_mismatch", "信任计划与当前主机地址不匹配，请重新测连")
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

	before, rerr := os.ReadFile(path)
	existed := rerr == nil
	if rerr != nil && !os.IsNotExist(rerr) {
		return fmt.Errorf("读取 known_hosts 失败: %w", rerr)
	}
	cands := hostCandidates(addr)
	lines, revoked := relevantKnownHosts(before, cands)
	digest, err := safety.DigestValue(lines)
	if err != nil {
		return err
	}
	if err := safety.VerifyAndConsumePlan(m.dataDir, trustPlanKind, digest, tok, nil); err != nil {
		return err
	}

	scanned, err := scanHostKey(ctx, addr, payload.KeyType)
	if err != nil {
		return err
	}
	if gossh.FingerprintSHA256(scanned) != payload.Fingerprint {
		return safety.NewBlockedError("host_key_rescan_mismatch", fmt.Sprintf("重新获取的指纹 %s 与确认时的 %s 不一致，已拒绝信任，请重新测连并核对", gossh.FingerprintSHA256(scanned), payload.Fingerprint))
	}
	for _, rk := range revoked {
		if gossh.FingerprintSHA256(rk) == payload.Fingerprint {
			return safety.NewBlockedError("host_key_revoked", "该密钥已在 known_hosts 中标记为 @revoked，不能信任")
		}
	}

	newContent := rewriteKnownHosts(before, cands, knownhosts.Line([]string{knownhosts.Normalize(addr)}, scanned))
	backupPath := ""
	if existed {
		id, rndErr := safety.RandomHex(8)
		if rndErr != nil {
			return rndErr
		}
		backupPath = filepath.Join(m.dataDir, "state", "ssh-known-hosts", "known_hosts."+id+".bak")
	}
	backup := knownHostsBackup{Path: path, Existed: existed, Before: string(before)}
	steps := []safety.TxStep{
		{
			Kind:    "ssh_known_hosts_backup",
			Target:  backupPath,
			Summary: "备份 known_hosts",
			Payload: map[string]string{"backup_path": backupPath},
			Apply: func(context.Context) error {
				if !existed {
					return nil
				}
				return safety.WriteFileAtomic(backupPath, before, 0o600)
			},
			Rollback: func(context.Context) error {
				if backupPath == "" {
					return nil
				}
				if err := os.Remove(backupPath); err != nil && !os.IsNotExist(err) {
					return err
				}
				return nil
			},
		},
		{
			Kind:               "ssh_known_hosts_write",
			Target:             path,
			Summary:            fmt.Sprintf("替换 %s 的主机密钥记录", addr),
			Payload:            backup,
			RollbackOnApplyErr: true,
			Apply: func(context.Context) error {
				return m.writeKnownHosts(path, newContent)
			},
			Rollback: func(context.Context) error {
				b, mErr := json.Marshal(backup)
				if mErr != nil {
					return mErr
				}
				return restoreKnownHosts(b)
			},
		},
	}
	_, retErr = safety.RunJournaledLocked(ctx, m.dataDir, "信任远程主机密钥", telemetry.TraceIDFromContext(ctx), steps)
	if retErr == nil {
		m.probesMu.Lock()
		delete(m.probes, h.ID)
		m.probesMu.Unlock()
	}
	return retErr
}
