package sshbroker

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"berth/internal/config"
	"berth/internal/monitor"
	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
	gossh "golang.org/x/crypto/ssh"
)

type SecretStore interface {
	Set(name, value string) error
	Get(name string) (string, error)
	Delete(name string) error
}

type HostEntry struct {
	ID             string `toml:"id" json:"id"`
	Name           string `toml:"name" json:"name"`
	Host           string `toml:"host" json:"host"`
	Port           int    `toml:"port,omitempty" json:"port"`
	User           string `toml:"user" json:"user"`
	AuthMode       string `toml:"auth_mode" json:"auth_mode"` // password | key | agent
	KeyPath        string `toml:"key_path,omitempty" json:"key_path,omitempty"`
	ProxyJump      string `toml:"proxy_jump,omitempty" json:"proxy_jump,omitempty"`
	ProjectID      string `toml:"project_id,omitempty" json:"project_id,omitempty"`
	PanelURL       string `toml:"panel_url,omitempty" json:"panel_url,omitempty"`
	Group          string `toml:"group,omitempty" json:"group,omitempty"`
	Starred        bool   `toml:"starred,omitempty" json:"starred,omitempty"`
	EnvTag         string `toml:"env_tag,omitempty" json:"env_tag,omitempty"` // dev | staging | prod
	RequireConfirm bool   `toml:"require_confirm,omitempty" json:"require_confirm"`
	Provider       string `toml:"provider,omitempty" json:"provider,omitempty"`
	ExpiresAt      string `toml:"expires_at,omitempty" json:"expires_at,omitempty"`
	BillingCycle   string `toml:"billing_cycle,omitempty" json:"billing_cycle,omitempty"`
	RenewURL       string `toml:"renew_url,omitempty" json:"renew_url,omitempty"`
	Note           string `toml:"note,omitempty" json:"note,omitempty"`
}

type HostView struct {
	HostEntry
	HasSecret       bool `json:"has_secret"`
	DaysUntilExpiry *int `json:"days_until_expiry,omitempty"`
}

func computeDaysUntilExpiry(expiresAt string) *int {
	s := strings.TrimSpace(expiresAt)
	if s == "" {
		return nil
	}
	if len(s) >= 10 {
		s = s[:10]
	}
	exp, err := time.ParseInLocation("2006-01-02", s, time.Local)
	if err != nil {
		return nil
	}
	now := time.Now().In(time.Local)
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.Local)
	days := int(exp.Sub(today).Hours() / 24)
	return &days
}

type HostInspectView struct {
	HostView
	Connected       bool               `json:"connected"`
	ActiveChannels  int                `json:"active_channels"`
	SessionApproved bool               `json:"session_approved"`
	ApprovalRemain  int                `json:"approval_remain_sec"`
	Probe           *HostProbeSnapshot `json:"probe,omitempty"`
}

type ExecResult struct {
	HostID     string `json:"host_id"`
	HostLabel  string `json:"host_label"`
	Command    string `json:"command"`
	ExitCode   int    `json:"exit_code"`
	Output     string `json:"output"`
	DurationMS int64  `json:"duration_ms"`
}

type TestResult struct {
	HostID    string `json:"host_id"`
	Reachable bool   `json:"reachable"`
	LatencyMS int64  `json:"latency_ms"`
	Banner    string `json:"banner,omitempty"`
	Detail    string `json:"detail,omitempty"`
	// Failure 仅在 Reachable=false 时有值：host_key_changed | host_key_unknown | host_key_revoked | auth | network | config。
	Failure string `json:"failure,omitempty"`
	// HostKey 仅在主机密钥类失败时有值，含新旧指纹与信任计划凭证。
	HostKey *HostKeyDetail `json:"host_key,omitempty"`
}

type ImportedKeyResult struct {
	KeyPath       string `json:"key_path"`
	FileName      string `json:"file_name"`
	KeyType       string `json:"key_type,omitempty"`
	Encrypted     bool   `json:"encrypted"`
	SuggestedName string `json:"suggested_name,omitempty"`
}

type ConfigHostCandidate struct {
	Alias        string `json:"alias"`
	Host         string `json:"host"`
	Port         int    `json:"port"`
	User         string `json:"user"`
	IdentityFile string `json:"identity_file,omitempty"`
	ProxyJump    string `json:"proxy_jump,omitempty"`
	SourceFile   string `json:"source_file"`
}

type sshConfigFile struct {
	Schema int         `toml:"schema"`
	Hosts  []HostEntry `toml:"hosts,omitempty"`
}

var (
	hostIDSanitizer = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)
	openSSHAgent    = openLocalSSHAgent
)

func validateSSHField(val, label string, forbidAt bool) error {
	if val == "" {
		return safety.NewInvalidError(label + "不能为空")
	}
	if strings.HasPrefix(val, "-") {
		return safety.NewInvalidError(label + "不能以 '-' 开头")
	}
	for _, r := range val {
		if r <= 0x20 || r == 0x7f {
			return safety.NewInvalidError(label + "不能包含空白或控制字符")
		}
		if forbidAt && r == '@' {
			return safety.NewInvalidError(label + "不能包含 '@'")
		}
		switch r {
		case '"', '\'', '`', '$', ';', '|', '&', '<', '>', '(', ')', '\\':
			return safety.NewInvalidError(label + "包含非法字符")
		}
	}
	return nil
}

func validateControlFree(val, label string) error {
	for _, r := range val {
		if r < 0x20 || r == 0x7f {
			return safety.NewInvalidError(label + "不能包含控制字符")
		}
	}
	return nil
}

func validatePanelURL(raw string) error {
	if raw == "" {
		return nil
	}
	if err := validateControlFree(raw, "面板地址"); err != nil {
		return err
	}
	if strings.ContainsAny(raw, " \t") {
		return safety.NewInvalidError("面板地址不能包含空白字符")
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" {
		return safety.NewInvalidError("面板地址必须为有效的 http:// 或 https:// URL")
	}
	return nil
}

type sshFileBackupPayload struct {
	Path         string `json:"path"`
	Existed      bool   `json:"existed"`
	BeforeBase64 string `json:"before_base64,omitempty"`
	TightenKey   bool   `json:"tighten_key,omitempty"`
}

func restoreSSHFileBackup(raw json.RawMessage) error {
	var p sshFileBackupPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return err
	}
	if strings.TrimSpace(p.Path) == "" {
		return nil
	}
	if !p.Existed {
		if err := os.Remove(p.Path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	data, err := base64.StdEncoding.DecodeString(p.BeforeBase64)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p.Path), 0o700); err != nil {
		return err
	}
	if err := safety.WriteFileAtomic(p.Path, data, 0o600); err != nil {
		return err
	}
	if p.TightenKey {
		return tightenPrivateKeyPerms(p.Path)
	}
	return nil
}

func init() {
	safety.RegisterReplayer("ssh_hosts_file", func(_ context.Context, raw json.RawMessage) error {
		return restoreSSHFileBackup(raw)
	})
	safety.RegisterReplayer("ssh_private_key_import", func(_ context.Context, raw json.RawMessage) error {
		return restoreSSHFileBackup(raw)
	})
	safety.RegisterReplayer("ssh_managed_key_trash", func(_ context.Context, raw json.RawMessage) error {
		return restoreSSHFileBackup(raw)
	})
	safety.RegisterReplayer("ssh_secret_delete", func(_ context.Context, _ json.RawMessage) error {
		return nil
	})
}

func shellQuotePOSIX(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

func openMacTerminalScript(scriptBody string) error {
	f, err := os.CreateTemp("", "berth-term-*.command")
	if err != nil {
		return err
	}
	path := f.Name()
	content := "#!/bin/sh\nrm -f -- " + shellQuotePOSIX(path) + "\n" + scriptBody + "\n"
	if _, err := f.WriteString(content); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return err
	}
	if err := os.Chmod(path, 0o700); err != nil {
		_ = os.Remove(path)
		return err
	}
	return exec.Command("open", "-a", "Terminal", path).Start()
}

type Manager struct {
	dataDir string
	tel     *telemetry.Manager
	secrets SecretStore

	poolMu     sync.Mutex
	pool       map[string]*pooledConn
	closed     bool
	reuses     int64
	reconnects int64
	grantUntil time.Time
	grantScope string
	hostGrants map[string]time.Time
	stopCh     chan struct{}

	probesMu   sync.RWMutex
	probes     map[string]HostProbeSnapshot
	netSamples map[string]netSampleState
	history    *monitor.RingStore
	onProbes   func(map[string]HostProbeSnapshot)

	termMu sync.Mutex
	terms  map[string]*terminalSession

	statefulMu sync.Mutex
	stateful   map[string]*statefulShell
	onShellOut func(hostID, text string)

	tunnelMu sync.Mutex
	tunnels  map[string]*localTunnel

	hardenMu      sync.Mutex
	pendingHarden map[string]*pendingHardeningState

	cfgMu      sync.RWMutex
	cfgSnapFn  func() *config.Snapshot
	backupMu   sync.Mutex
	backupOnce sync.Once

	// 测试注入点：known_hosts 所在的 home 目录与写入函数，生产环境保持 nil。
	homeDirFn   func() (string, error)
	writeFileFn func(path string, content []byte, perm os.FileMode) error
}

// SetHistoryStore points probe history at the engine-wide RingStore.
func (m *Manager) SetHistoryStore(store *monitor.RingStore) {
	m.probesMu.Lock()
	m.history = store
	m.probesMu.Unlock()
}

func (m *Manager) SetConfigSnapshotFn(fn func() *config.Snapshot) {
	m.cfgMu.Lock()
	m.cfgSnapFn = fn
	m.cfgMu.Unlock()
}

func (m *Manager) configSnapshot() *config.Snapshot {
	m.cfgMu.RLock()
	fn := m.cfgSnapFn
	m.cfgMu.RUnlock()
	if fn != nil {
		return fn()
	}
	return nil
}

func NewManager(dataDir string, tel *telemetry.Manager, secrets SecretStore) *Manager {
	m := &Manager{
		dataDir:       dataDir,
		tel:           tel,
		secrets:       secrets,
		pool:          map[string]*pooledConn{},
		hostGrants:    map[string]time.Time{},
		probes:        map[string]HostProbeSnapshot{},
		netSamples:    map[string]netSampleState{},
		history:       monitor.NewRingStore(),
		terms:         map[string]*terminalSession{},
		stateful:      map[string]*statefulShell{},
		tunnels:       map[string]*localTunnel{},
		pendingHarden: map[string]*pendingHardeningState{},
		stopCh:        make(chan struct{}),
	}
	go m.poolMaintenanceLoop()
	return m
}

func (m *Manager) filePath() string {
	return filepath.Join(m.dataDir, "managed", "ssh.toml")
}

func secretKeyFor(id string) string {
	return "ssh:" + id
}

func (m *Manager) load() ([]HostEntry, error) {
	raw, err := os.ReadFile(m.filePath())
	if os.IsNotExist(err) {
		return []HostEntry{}, nil
	}
	if err != nil {
		return nil, err
	}
	var parsed sshConfigFile
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&parsed); err != nil {
		return nil, err
	}
	if parsed.Schema != 1 {
		return nil, safety.NewInvalidError("managed/ssh.toml 必须包含 schema = 1")
	}
	for i := range parsed.Hosts {
		if parsed.Hosts[i].Port <= 0 {
			parsed.Hosts[i].Port = 22
		}
		if parsed.Hosts[i].User == "" {
			parsed.Hosts[i].User = "root"
		}
		if parsed.Hosts[i].AuthMode == "" {
			parsed.Hosts[i].AuthMode = "key"
		}
	}
	return parsed.Hosts, nil
}

// List 返回全部远程主机及主人备注（绝不返回密码或口令，仅标记是否已在钥匙串配置凭据）。
func (m *Manager) List() ([]HostView, error) {
	hosts, err := m.load()
	if err != nil {
		return nil, err
	}
	out := make([]HostView, 0, len(hosts))
	for _, h := range hosts {
		hasSec := false
		if m.secrets != nil {
			if val, sErr := m.secrets.Get(secretKeyFor(h.ID)); sErr == nil && val != "" {
				hasSec = true
			}
		}
		out = append(out, HostView{
			HostEntry:       h,
			HasSecret:       hasSec,
			DaysUntilExpiry: computeDaysUntilExpiry(h.ExpiresAt),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

func (m *Manager) SaveHost(ctx context.Context, entry HostEntry, secret string, tok safety.ConfirmToken) (HostView, error) {
	ctx, span := m.tel.StartFlow(ctx, "管理远程主机")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "保存远程 SSH 主机与备注"); err != nil {
		retErr = err
		return HostView{}, err
	}
	rawID := entry.ID
	entry.Host = strings.TrimSpace(entry.Host)
	entry.Name = strings.TrimSpace(entry.Name)
	entry.User = strings.TrimSpace(entry.User)
	entry.Note = strings.TrimSpace(entry.Note)
	entry.KeyPath = strings.TrimSpace(entry.KeyPath)
	entry.ProxyJump = strings.TrimSpace(entry.ProxyJump)
	entry.ProjectID = strings.TrimSpace(entry.ProjectID)
	entry.PanelURL = strings.TrimSpace(entry.PanelURL)
	if entry.Host == "" {
		retErr = safety.NewInvalidError("请填写远程主机地址（IP 或域名）")
		return HostView{}, retErr
	}
	if err := validateSSHField(entry.Host, "远程主机地址", true); err != nil {
		retErr = err
		return HostView{}, retErr
	}
	if err := validatePanelURL(entry.PanelURL); err != nil {
		retErr = err
		return HostView{}, retErr
	}
	if entry.Port <= 0 || entry.Port > 65535 {
		entry.Port = 22
	}
	if entry.User == "" {
		entry.User = "root"
	}
	if err := validateSSHField(entry.User, "SSH 用户名", true); err != nil {
		retErr = err
		return HostView{}, retErr
	}
	if entry.KeyPath != "" {
		if err := validateControlFree(entry.KeyPath, "私钥路径"); err != nil {
			retErr = err
			return HostView{}, retErr
		}
	}
	if entry.ProxyJump != "" {
		if err := validateSSHField(entry.ProxyJump, "ProxyJump", false); err != nil {
			retErr = err
			return HostView{}, retErr
		}
	}
	entry.Group = strings.TrimSpace(entry.Group)
	if entry.Group != "" {
		if err := validateControlFree(entry.Group, "主机分组"); err != nil {
			retErr = err
			return HostView{}, retErr
		}
	}
	entry.Provider = strings.TrimSpace(entry.Provider)
	if entry.Provider != "" {
		if err := validateControlFree(entry.Provider, "主机厂商"); err != nil {
			retErr = err
			return HostView{}, retErr
		}
	}
	entry.ExpiresAt = strings.TrimSpace(entry.ExpiresAt)
	if entry.ExpiresAt != "" {
		if len(entry.ExpiresAt) >= 10 {
			entry.ExpiresAt = entry.ExpiresAt[:10]
		}
		if _, pErr := time.Parse("2006-01-02", entry.ExpiresAt); pErr != nil {
			retErr = safety.NewInvalidError("到期日期格式须为 YYYY-MM-DD: " + entry.ExpiresAt)
			return HostView{}, retErr
		}
	}
	entry.BillingCycle = strings.TrimSpace(entry.BillingCycle)
	if entry.BillingCycle != "" {
		if err := validateControlFree(entry.BillingCycle, "计费周期"); err != nil {
			retErr = err
			return HostView{}, retErr
		}
	}
	entry.RenewURL = strings.TrimSpace(entry.RenewURL)
	if entry.RenewURL != "" {
		u, uErr := url.Parse(entry.RenewURL)
		if uErr != nil || (u.Scheme != "http" && u.Scheme != "https") {
			retErr = safety.NewInvalidError("续费链接须以 http:// 或 https:// 开头")
			return HostView{}, retErr
		}
	}
	if entry.Name == "" {
		entry.Name = entry.User + "@" + entry.Host
	}
	if rawID != "" {
		if err := validateSSHField(rawID, "主机标识", true); err != nil {
			retErr = err
			return HostView{}, retErr
		}
		entry.ID = strings.ToLower(strings.Trim(hostIDSanitizer.ReplaceAllString(rawID, "-"), "-"))
	} else {
		entry.ID = strings.ToLower(strings.Trim(hostIDSanitizer.ReplaceAllString(entry.Name, "-"), "-"))
	}
	if entry.ID == "" {
		entry.ID = "host-" + strconv.FormatInt(time.Now().Unix()%10000, 10)
	}
	if err := validateSSHField(entry.ID, "主机标识", true); err != nil {
		retErr = err
		return HostView{}, retErr
	}
	if entry.AuthMode != "password" && entry.AuthMode != "key" && entry.AuthMode != "agent" {
		entry.AuthMode = "password"
	}

	hosts, err := m.load()
	if err != nil {
		retErr = err
		return HostView{}, err
	}
	updated := false
	for i := range hosts {
		if hosts[i].ID == entry.ID {
			if entry.EnvTag == "prod" {
				entry.RequireConfirm = true
			}
			hosts[i] = entry
			updated = true
			break
		}
	}
	if !updated {
		if entry.EnvTag == "prod" {
			entry.RequireConfirm = true
		}
		hosts = append(hosts, entry)
	}

	raw, err := toml.Marshal(sshConfigFile{Schema: 1, Hosts: hosts})
	if err != nil {
		retErr = err
		return HostView{}, err
	}
	dst := m.filePath()
	prev, rErr := os.ReadFile(dst)
	backupPayload := sshFileBackupPayload{
		Path:    dst,
		Existed: rErr == nil,
	}
	if rErr == nil {
		backupPayload.BeforeBase64 = base64.StdEncoding.EncodeToString(prev)
	}
	_, err = safety.RunJournaled(ctx, m.dataDir, "保存远程主机", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "ssh_hosts_file",
		Target:  dst,
		Summary: "保存 SSH 主机与备注 " + entry.Name,
		Payload: backupPayload,
		Apply: func(context.Context) error {
			if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
				return err
			}
			return safety.WriteFileAtomic(dst, raw, 0o600)
		},
		Rollback: func(context.Context) error {
			if rErr != nil {
				if rmErr := os.Remove(dst); rmErr != nil && !os.IsNotExist(rmErr) {
					return rmErr
				}
				return nil
			}
			return safety.WriteFileAtomic(dst, prev, 0o600)
		},
	}})
	if err != nil {
		retErr = err
		return HostView{}, err
	}

	hasSec := false
	if secret != "" && m.secrets != nil {
		if sErr := m.secrets.Set(secretKeyFor(entry.ID), secret); sErr != nil {
			retErr = sErr
			return HostView{}, sErr
		}
		hasSec = true
	} else if m.secrets != nil {
		if v, gErr := m.secrets.Get(secretKeyFor(entry.ID)); gErr == nil && v != "" {
			hasSec = true
		}
	}
	m.evictHost(entry.ID)
	go m.SyncHostBackupPorts(context.Background(), entry.ID)
	m.tel.Audit(ctx, "管理远程主机", "save", entry.ID, "ok", nil)
	return HostView{
		HostEntry:       entry,
		HasSecret:       hasSec,
		DaysUntilExpiry: computeDaysUntilExpiry(entry.ExpiresAt),
	}, nil
}

func (m *Manager) RenameGroup(ctx context.Context, oldGroup, newGroup string, tok safety.ConfirmToken) (int, error) {
	if err := safety.RequireConfirmed(tok, "重命名远程主机分组"); err != nil {
		return 0, err
	}
	oldName := strings.TrimSpace(oldGroup)
	newName := strings.TrimSpace(newGroup)
	if oldName == "" {
		return 0, safety.NewInvalidError("原分组名称不能为空")
	}
	if newName != "" {
		if err := validateControlFree(newName, "新分组名称"); err != nil {
			return 0, err
		}
	}
	hosts, err := m.load()
	if err != nil {
		return 0, err
	}
	changed := 0
	for i := range hosts {
		if strings.EqualFold(strings.TrimSpace(hosts[i].Group), oldName) {
			hosts[i].Group = newName
			changed++
		}
	}
	if changed == 0 {
		return 0, nil
	}
	raw, err := toml.Marshal(sshConfigFile{Schema: 1, Hosts: hosts})
	if err != nil {
		return 0, err
	}
	dst := m.filePath()
	prev, rErr := os.ReadFile(dst)
	backupPayload := sshFileBackupPayload{Path: dst, Existed: rErr == nil}
	if rErr == nil {
		backupPayload.BeforeBase64 = base64.StdEncoding.EncodeToString(prev)
	}
	_, err = safety.RunJournaled(ctx, m.dataDir, "重命名远程主机分组", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "ssh_hosts_file",
		Target:  dst,
		Summary: fmt.Sprintf("分组 %s -> %s (%d 台)", oldName, newName, changed),
		Payload: backupPayload,
		Apply: func(context.Context) error {
			if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
				return err
			}
			return safety.WriteFileAtomic(dst, raw, 0o600)
		},
		Rollback: func(context.Context) error {
			if rErr != nil {
				if rmErr := os.Remove(dst); rmErr != nil && !os.IsNotExist(rmErr) {
					return rmErr
				}
				return nil
			}
			return safety.WriteFileAtomic(dst, prev, 0o600)
		},
	}})
	return changed, err
}

func (m *Manager) DeleteHost(ctx context.Context, id string, tok safety.ConfirmToken) error {
	ctx, span := m.tel.StartFlow(ctx, "管理远程主机")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "删除远程主机配置"); err != nil {
		retErr = err
		return err
	}
	hosts, err := m.load()
	if err != nil {
		retErr = err
		return err
	}
	var removed *HostEntry
	next := make([]HostEntry, 0, len(hosts))
	for i := range hosts {
		if strings.EqualFold(hosts[i].ID, id) || strings.EqualFold(hosts[i].Name, id) {
			hCopy := hosts[i]
			removed = &hCopy
			continue
		}
		next = append(next, hosts[i])
	}
	targetID := strings.TrimSpace(id)
	if removed != nil {
		targetID = removed.ID
	}
	raw, err := toml.Marshal(sshConfigFile{Schema: 1, Hosts: next})
	if err != nil {
		retErr = err
		return err
	}
	dst := m.filePath()
	prev, rErr := os.ReadFile(dst)
	backupPayload := sshFileBackupPayload{
		Path:    dst,
		Existed: rErr == nil,
	}
	if rErr == nil {
		backupPayload.BeforeBase64 = base64.StdEncoding.EncodeToString(prev)
	}
	steps := []safety.TxStep{{
		Kind:    "ssh_hosts_file",
		Target:  dst,
		Summary: "移除远程主机配置 " + targetID,
		Payload: backupPayload,
		Apply: func(context.Context) error {
			if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
				return err
			}
			return safety.WriteFileAtomic(dst, raw, 0o600)
		},
		Rollback: func(context.Context) error {
			if rErr != nil {
				if rmErr := os.Remove(dst); rmErr != nil && !os.IsNotExist(rmErr) {
					return rmErr
				}
				return nil
			}
			return safety.WriteFileAtomic(dst, prev, 0o600)
		},
	}}

	// 清理钥匙串中的登录密码或私钥口令（支持失败回滚恢复）
	if m.secrets != nil {
		secKey := secretKeyFor(targetID)
		if prevSec, gErr := m.secrets.Get(secKey); gErr == nil && prevSec != "" {
			steps = append(steps, safety.TxStep{
				Kind:    "ssh_secret_delete",
				Target:  secKey,
				Summary: "清理系统钥匙串托管凭据 " + targetID,
				Apply: func(context.Context) error {
					_ = m.secrets.Delete(secKey)
					return nil
				},
				Rollback: func(context.Context) error {
					return m.secrets.Set(secKey, prevSec)
				},
			})
		}
	}

	// 若该主机绑定了 Berth 专属托管私钥且未被其余主机复用，则移入系统回收站
	if removed != nil && removed.KeyPath != "" {
		managedKeysDir := filepath.Clean(filepath.Join(m.dataDir, "keys"))
		cleanKey := filepath.Clean(expandKeyPath(removed.KeyPath))
		rel, relErr := filepath.Rel(managedKeysDir, cleanKey)
		if relErr == nil && rel != "." && !strings.HasPrefix(rel, "..") {
			stillUsed := false
			for _, other := range next {
				if filepath.Clean(expandKeyPath(other.KeyPath)) == cleanKey {
					stillUsed = true
					break
				}
			}
			if !stillUsed {
				if keyBytes, rErr := os.ReadFile(cleanKey); rErr == nil {
					keyTrashBackup := sshFileBackupPayload{
						Path:         cleanKey,
						Existed:      true,
						BeforeBase64: base64.StdEncoding.EncodeToString(keyBytes),
						TightenKey:   true,
					}
					steps = append(steps, safety.TxStep{
						Kind:    "ssh_managed_key_trash",
						Target:  cleanKey,
						Summary: "将托管私钥移入系统回收站 " + filepath.Base(cleanKey),
						Payload: keyTrashBackup,
						Apply: func(context.Context) error {
							return safety.MoveToTrash(cleanKey, tok)
						},
						Rollback: func(context.Context) error {
							rawB, _ := json.Marshal(keyTrashBackup)
							return restoreSSHFileBackup(rawB)
						},
					})
				}
			}
		}
	}

	_, err = safety.RunJournaled(ctx, m.dataDir, "删除远程主机", telemetry.TraceIDFromContext(ctx), tok, steps)
	if err == nil {
		m.evictHost(targetID)
		m.tel.Audit(ctx, "管理远程主机", "delete", targetID, "ok", nil)
	}
	retErr = err
	return err
}

func (m *Manager) FindHost(idOrName string) (HostEntry, error) {
	return m.findHost(idOrName)
}

func (m *Manager) Inspect(idOrName string) (HostInspectView, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return HostInspectView{}, err
	}
	hasSec := false
	if m.secrets != nil {
		if val, sErr := m.secrets.Get(secretKeyFor(h.ID)); sErr == nil && val != "" {
			hasSec = true
		}
	}
	m.poolMu.Lock()
	pc := m.pool[h.ID]
	connected := pc != nil
	activeChans := 0
	if pc != nil {
		activeChans = pc.activeChans
	}
	approved, remain := m.approvalStatusLocked(h.ID)
	m.poolMu.Unlock()

	var probePtr *HostProbeSnapshot
	m.probesMu.RLock()
	if snap, ok := m.probes[h.ID]; ok {
		cp := snap
		probePtr = &cp
	}
	m.probesMu.RUnlock()

	return HostInspectView{
		HostView:        HostView{HostEntry: h, HasSecret: hasSec, DaysUntilExpiry: computeDaysUntilExpiry(h.ExpiresAt)},
		Connected:       connected,
		ActiveChannels:  activeChans,
		SessionApproved: approved,
		ApprovalRemain:  remain,
		Probe:           probePtr,
	}, nil
}

func (m *Manager) UpdateNote(ctx context.Context, idOrName, note string, appendMode bool, tok safety.ConfirmToken) (HostView, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return HostView{}, err
	}
	trimmed := strings.TrimSpace(note)
	if appendMode && h.Note != "" && trimmed != "" {
		h.Note = h.Note + "\n" + trimmed
	} else {
		h.Note = trimmed
	}
	return m.SaveHost(ctx, h, "", tok)
}

func (m *Manager) ImportConfigHosts(ctx context.Context, alias string, importAll bool, envTag string, tok safety.ConfirmToken) ([]HostView, error) {
	if err := safety.RequireConfirmed(tok, "从 ~/.ssh/config 导入远程主机"); err != nil {
		return nil, err
	}
	cands, err := m.DiscoverConfigHosts()
	if err != nil {
		return nil, err
	}
	existing, err := m.load()
	if err != nil {
		return nil, err
	}
	if envTag == "" {
		envTag = "dev"
	}
	isDup := func(c ConfigHostCandidate) bool {
		for _, h := range existing {
			if strings.EqualFold(h.Name, c.Alias) || (strings.EqualFold(h.Host, c.Host) && h.Port == c.Port && h.User == c.User) {
				return true
			}
		}
		return false
	}
	var saved []HostView
	q := strings.TrimSpace(alias)
	for _, c := range cands {
		if !importAll {
			if !strings.EqualFold(c.Alias, q) && !strings.EqualFold(c.Host, q) {
				continue
			}
		} else if isDup(c) {
			continue
		}
		authMode := "agent"
		if c.IdentityFile != "" {
			authMode = "key"
		}
		hv, sErr := m.SaveHost(ctx, HostEntry{
			Name:           c.Alias,
			Host:           c.Host,
			Port:           c.Port,
			User:           c.User,
			AuthMode:       authMode,
			KeyPath:        c.IdentityFile,
			ProxyJump:      c.ProxyJump,
			EnvTag:         envTag,
			RequireConfirm: envTag == "prod",
		}, "", tok)
		if sErr != nil {
			return saved, sErr
		}
		saved = append(saved, hv)
	}
	if !importAll && len(saved) == 0 {
		return nil, safety.NewInvalidError("在 ~/.ssh/config 中未找到匹配的主机别名: " + q)
	}
	return saved, nil
}

func (m *Manager) findHost(idOrName string) (HostEntry, error) {
	hosts, err := m.load()
	if err != nil {
		return HostEntry{}, err
	}
	q := strings.TrimSpace(idOrName)
	for _, h := range hosts {
		if strings.EqualFold(h.ID, q) || strings.EqualFold(h.Name, q) {
			return h, nil
		}
	}
	return HostEntry{}, safety.NewInvalidError("未找到远程主机: " + q)
}

func expandKeyPath(keyFile string) string {
	trimmed := strings.TrimSpace(keyFile)
	if strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, trimmed[2:])
		}
	}
	return trimmed
}

// ImportKey 校验并托管导入 PEM / OpenSSH 私钥至本机 dataDir/keys/（绝不进入同步仓），并自动收紧权限为 0600 / 当前用户独占 ACL。
func (m *Manager) ImportKey(ctx context.Context, fileName string, rawContent []byte, hostHint string, tok safety.ConfirmToken) (ImportedKeyResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "管理远程主机")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "导入并托管 SSH 私钥文件"); err != nil {
		retErr = err
		return ImportedKeyResult{}, err
	}
	if len(rawContent) == 0 {
		retErr = safety.NewInvalidError("私钥文件内容为空")
		return ImportedKeyResult{}, retErr
	}
	if len(rawContent) > 256*1024 {
		retErr = safety.NewInvalidError("私钥文件不能超过 256 KiB")
		return ImportedKeyResult{}, retErr
	}

	normalized := bytes.ReplaceAll(rawContent, []byte("\r\n"), []byte("\n"))
	normalized = bytes.TrimSpace(normalized)
	normalized = append(normalized, '\n')

	encrypted := false
	keyType := "private-key"
	signer, parseErr := gossh.ParsePrivateKey(normalized)
	if parseErr == nil {
		keyType = signer.PublicKey().Type()
	} else {
		var passErr *gossh.PassphraseMissingError
		if errors.As(parseErr, &passErr) {
			encrypted = true
			keyType = "encrypted-private-key"
		} else {
			retErr = safety.NewInvalidError("无法识别的 PEM 或 OpenSSH 私钥格式: " + parseErr.Error())
			return ImportedKeyResult{}, retErr
		}
	}

	base := filepath.Base(strings.TrimSpace(fileName))
	ext := strings.ToLower(filepath.Ext(base))
	stem := strings.TrimSuffix(base, filepath.Ext(base))
	if stem == "" || stem == "." {
		stem = "id_key"
	}
	cleanStem := strings.ToLower(strings.Trim(hostIDSanitizer.ReplaceAllString(stem, "-"), "-"))
	if cleanStem == "" {
		cleanStem = "ssh-key"
	}
	cleanHint := strings.ToLower(strings.Trim(hostIDSanitizer.ReplaceAllString(strings.TrimSpace(hostHint), "-"), "-"))
	targetStem := cleanStem
	if cleanHint != "" && !strings.HasPrefix(cleanStem, cleanHint) {
		targetStem = cleanHint + "-" + cleanStem
	}
	if ext != ".pem" && ext != ".key" {
		ext = ".pem"
	}
	finalName := targetStem + ext
	keysDir := filepath.Join(m.dataDir, "keys")
	dst := filepath.Join(keysDir, finalName)
	prev, prevErr := os.ReadFile(dst)
	keyBackupPayload := sshFileBackupPayload{
		Path:       dst,
		Existed:    prevErr == nil,
		TightenKey: true,
	}
	if prevErr == nil {
		keyBackupPayload.BeforeBase64 = base64.StdEncoding.EncodeToString(prev)
	}

	_, err := safety.RunJournaled(ctx, m.dataDir, "导入 SSH 私钥", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "ssh_private_key_import",
		Target:  dst,
		Summary: "托管 SSH 私钥并收紧本机独占权限 " + finalName,
		Payload: keyBackupPayload,
		Apply: func(context.Context) error {
			if err := os.MkdirAll(keysDir, 0o700); err != nil {
				return err
			}
			if err := safety.WriteFileAtomic(dst, normalized, 0o600); err != nil {
				return err
			}
			return tightenPrivateKeyPerms(dst)
		},
		Rollback: func(context.Context) error {
			if prevErr != nil {
				if rmErr := os.Remove(dst); rmErr != nil && !os.IsNotExist(rmErr) {
					return rmErr
				}
				return nil
			}
			if wErr := safety.WriteFileAtomic(dst, prev, 0o600); wErr != nil {
				return wErr
			}
			return tightenPrivateKeyPerms(dst)
		},
	}})
	if err != nil {
		retErr = err
		return ImportedKeyResult{}, err
	}

	m.tel.Audit(ctx, "管理远程主机", "import_key", finalName, "ok", map[string]string{
		"encrypted": strconv.FormatBool(encrypted),
		"key_type":  keyType,
	})
	return ImportedKeyResult{
		KeyPath:       dst,
		FileName:      finalName,
		KeyType:       keyType,
		Encrypted:     encrypted,
		SuggestedName: cleanStem,
	}, nil
}

func (m *Manager) buildClientConfig(h HostEntry) (*gossh.ClientConfig, io.Closer, error) {
	var authMethods []gossh.AuthMethod
	var agentCloser io.Closer
	closeAgentOnErr := func() {
		if agentCloser != nil {
			_ = agentCloser.Close()
			agentCloser = nil
		}
	}
	secretVal := ""
	if m.secrets != nil {
		secretVal, _ = m.secrets.Get(secretKeyFor(h.ID))
	}
	if h.AuthMode == "agent" {
		if agAuth, closer := openSSHAgent(); agAuth != nil {
			authMethods = append(authMethods, agAuth)
			agentCloser = closer
		}
	}

	if h.AuthMode == "key" || h.KeyPath != "" {
		keyFile := expandKeyPath(h.KeyPath)
		if keyFile == "" {
			if home, err := os.UserHomeDir(); err == nil {
				for _, def := range []string{"id_ed25519", "id_rsa"} {
					cand := filepath.Join(home, ".ssh", def)
					if _, sErr := os.Stat(cand); sErr == nil {
						keyFile = cand
						break
					}
				}
			}
		}
		if keyFile != "" {
			pemBytes, err := os.ReadFile(keyFile)
			if err != nil {
				closeAgentOnErr()
				return nil, nil, fmt.Errorf("读取私钥文件失败: %w", err)
			}
			signer, err := gossh.ParsePrivateKey(pemBytes)
			if err != nil && secretVal != "" {
				signer, err = gossh.ParsePrivateKeyWithPassphrase(pemBytes, []byte(secretVal))
			}
			if err != nil {
				closeAgentOnErr()
				return nil, nil, fmt.Errorf("解析私钥失败（若私钥带口令请存入钥匙串）: %w", err)
			}
			authMethods = append(authMethods, gossh.PublicKeys(signer))
		}
	}

	if secretVal != "" && (h.AuthMode == "password" || len(authMethods) == 0) {
		authMethods = append(authMethods,
			gossh.Password(secretVal),
			gossh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
				ans := make([]string, len(questions))
				for i := range questions {
					ans[i] = secretVal
				}
				return ans, nil
			}),
		)
	}

	if len(authMethods) == 0 {
		closeAgentOnErr()
		return nil, nil, safety.NewBlockedError("ssh_credentials_missing", fmt.Sprintf("主机 %s 尚未在系统钥匙串存入密码或配置有效私钥", h.Name))
	}

	hostKeyCb, hkErr := m.hostKeyCallback()
	if hkErr != nil {
		closeAgentOnErr()
		return nil, nil, hkErr
	}

	return &gossh.ClientConfig{
		User:            h.User,
		Auth:            authMethods,
		HostKeyCallback: hostKeyCb,
		Timeout:         8 * time.Second,
	}, agentCloser, nil
}

// Exec 由守护进程在后台从系统钥匙串取凭据代 Agent 或界面执行远程命令，密码永不进入 Agent 上下文。
func (m *Manager) Exec(ctx context.Context, idOrName, command string, tok safety.ConfirmToken) (ExecResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "执行远程命令")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return ExecResult{}, err
	}
	if err := validateSSHField(h.Host, "远程主机地址", true); err != nil {
		retErr = err
		return ExecResult{}, err
	}
	if err := validateSSHField(h.User, "SSH 用户名", true); err != nil {
		retErr = err
		return ExecResult{}, err
	}
	trimmedCmd := strings.TrimSpace(command)
	if trimmedCmd == "" {
		retErr = safety.NewInvalidError("请提供要执行的远程命令")
		return ExecResult{}, retErr
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, fmt.Sprintf("在远程主机 %s (%s) 上执行命令", h.Name, h.Host)); err != nil {
			retErr = err
			return ExecResult{}, err
		}
	}

	start := time.Now()
	outBytes, exitCode, poolErr := m.execWithAutoSudo(ctx, h, trimmedCmd)
	if poolErr == nil {
		res := ExecResult{
			HostID:     h.ID,
			HostLabel:  h.Name,
			Command:    trimmedCmd,
			ExitCode:   exitCode,
			Output:     string(outBytes),
			DurationMS: time.Since(start).Milliseconds(),
		}
		m.tel.Audit(ctx, "执行远程命令", "ssh_exec", h.ID, "ok", map[string]string{"exit": strconv.Itoa(exitCode)})
		return res, nil
	}
	var hostKeyErr *HostKeyError
	if h.AuthMode != "agent" || errors.As(poolErr, &hostKeyErr) {
		retErr = poolErr
		return ExecResult{}, poolErr
	}
	if h.AuthMode == "agent" {
		cctx, cancel := context.WithTimeout(ctx, 60*time.Second)
		defer cancel()
		args := []string{"-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-p", strconv.Itoa(h.Port)}
		if h.ProxyJump != "" && validateSSHField(h.ProxyJump, "ProxyJump", false) == nil {
			args = append(args, "-J", h.ProxyJump)
		}
		args = append(args, "--", h.User+"@"+h.Host, trimmedCmd)
		cmd := exec.CommandContext(cctx, "ssh", args...)
		hideCmdWindow(cmd)
		out, runErr := cmd.CombinedOutput()
		exitCode := 0
		if runErr != nil {
			var exitErr *exec.ExitError
			if errors.As(runErr, &exitErr) {
				exitCode = exitErr.ExitCode()
			} else {
				retErr = runErr
				return ExecResult{}, runErr
			}
		}
		res := ExecResult{
			HostID:     h.ID,
			HostLabel:  h.Name,
			Command:    trimmedCmd,
			ExitCode:   exitCode,
			Output:     string(out),
			DurationMS: time.Since(start).Milliseconds(),
		}
		m.tel.Audit(ctx, "执行远程命令", "ssh_exec", h.ID, "ok", map[string]string{"exit": strconv.Itoa(exitCode)})
		return res, nil
	}
	retErr = poolErr
	return ExecResult{}, poolErr
}

// OpenInteractive 在桌面端拉起系统原生终端（Windows Terminal / cmd / macOS Terminal / xterm）直连该主机。
func (m *Manager) OpenInteractive(id string) error {
	h, err := m.findHost(id)
	if err != nil {
		return err
	}
	if err := validateSSHField(h.Host, "远程主机地址", true); err != nil {
		return err
	}
	if err := validateSSHField(h.User, "SSH 用户名", true); err != nil {
		return err
	}
	sshTarget := fmt.Sprintf("%s@%s", h.User, h.Host)
	portStr := strconv.Itoa(h.Port)
	keyFile := ""
	if h.AuthMode == "key" || h.KeyPath != "" {
		cand := expandKeyPath(h.KeyPath)
		if cand != "" {
			if err := validateControlFree(cand, "私钥路径"); err != nil {
				return err
			}
			if st, sErr := os.Stat(cand); sErr == nil && !st.IsDir() {
				keyFile = cand
			}
		}
	}
	if h.ProxyJump != "" {
		if err := validateSSHField(h.ProxyJump, "ProxyJump", false); err != nil {
			return err
		}
	}
	sshArgs := []string{"ssh", "-p", portStr}
	if h.ProxyJump != "" {
		sshArgs = append(sshArgs, "-J", h.ProxyJump)
	}
	if keyFile != "" {
		sshArgs = append(sshArgs, "-i", keyFile)
	}
	sshArgs = append(sshArgs, "--", sshTarget)

	switch runtime.GOOS {
	case "windows":
		if wt, err := exec.LookPath("wt.exe"); err == nil && wt != "" {
			return exec.Command(wt, sshArgs...).Start()
		}
		cmdArgs := append([]string{"/c", "start", "", "cmd.exe", "/k"}, sshArgs...)
		cmd := exec.Command("cmd.exe", cmdArgs...)
		hideCmdWindow(cmd)
		return cmd.Start()
	case "darwin":
		parts := []string{"ssh", "-p", portStr}
		if h.ProxyJump != "" {
			parts = append(parts, "-J", shellQuotePOSIX(h.ProxyJump))
		}
		if keyFile != "" {
			parts = append(parts, "-i", shellQuotePOSIX(keyFile))
		}
		parts = append(parts, "--", shellQuotePOSIX(sshTarget))
		return openMacTerminalScript("exec " + strings.Join(parts, " "))
	default:
		xtermArgs := append([]string{"-e"}, sshArgs...)
		return exec.Command("xterm", xtermArgs...).Start()
	}
}

func expandSSHPath(raw, homeDir string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || homeDir == "" {
		return trimmed
	}
	if trimmed == "~" {
		return homeDir
	}
	if strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		return filepath.Join(homeDir, trimmed[2:])
	}
	return trimmed
}

func splitSSHConfigDirective(line string) (string, []string) {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" || strings.HasPrefix(trimmed, "#") {
		return "", nil
	}
	i := 0
	for i < len(trimmed) && trimmed[i] != ' ' && trimmed[i] != '\t' && trimmed[i] != '=' {
		i++
	}
	key := trimmed[:i]
	if key == "" {
		return "", nil
	}
	rest := strings.TrimLeft(trimmed[i:], " \t")
	if strings.HasPrefix(rest, "=") {
		rest = strings.TrimLeft(rest[1:], " \t")
	}
	if rest == "" {
		return key, nil
	}
	var args []string
	var cur strings.Builder
	var quote byte
	inToken := false
	for j := 0; j < len(rest); j++ {
		ch := rest[j]
		if quote != 0 {
			if ch == quote {
				quote = 0
				continue
			}
			cur.WriteByte(ch)
			continue
		}
		if ch == '#' && !inToken {
			break
		}
		if ch == '"' || ch == '\'' {
			quote = ch
			inToken = true
			continue
		}
		if ch == ' ' || ch == '\t' {
			if inToken {
				args = append(args, cur.String())
				cur.Reset()
				inToken = false
			}
			continue
		}
		cur.WriteByte(ch)
		inToken = true
	}
	if inToken {
		args = append(args, cur.String())
	}
	return key, args
}

func isWildcardSSHAlias(alias string) bool {
	return alias == "" || strings.ContainsAny(alias, "*?!")
}

// ParseOpenSSHConfig parses an OpenSSH client config into concrete host candidates
// suitable for one-click import, skipping wildcard/negated patterns and unsafe fields.
func ParseOpenSSHConfig(raw string, sourceFile string, homeDir string) []ConfigHostCandidate {
	type hostDraft struct {
		alias         string
		host          string
		port          int
		user          string
		identityFile  string
		proxyJump     string
		proxyJumpNone bool
	}
	var (
		drafts        []*hostDraft
		draftsByAlias = map[string]*hostDraft{}
		active        []*hostDraft
		wildUser      string
		wildPort      int
		wildKey       string
		wildProxyJump string
		inWild        bool
		inMatch       bool
	)

	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	for _, line := range lines {
		key, args := splitSSHConfigDirective(line)
		if key == "" || len(args) == 0 {
			continue
		}
		switch strings.ToLower(key) {
		case "match":
			active = nil
			inWild = false
			inMatch = true
		case "host":
			active = nil
			inWild = false
			inMatch = false
			for _, pattern := range args {
				if pattern == "*" {
					inWild = true
					continue
				}
				if isWildcardSSHAlias(pattern) {
					continue
				}
				lower := strings.ToLower(pattern)
				d, exists := draftsByAlias[lower]
				if !exists {
					d = &hostDraft{alias: pattern}
					draftsByAlias[lower] = d
					drafts = append(drafts, d)
				}
				active = append(active, d)
			}
		case "hostname":
			if inMatch {
				continue
			}
			val := strings.TrimSpace(args[0])
			for _, d := range active {
				if d.host == "" {
					d.host = val
				}
			}
		case "user":
			if inMatch {
				continue
			}
			val := strings.TrimSpace(args[0])
			for _, d := range active {
				if d.user == "" {
					d.user = val
				}
			}
			if inWild && wildUser == "" {
				wildUser = val
			}
		case "port":
			if inMatch {
				continue
			}
			p, err := strconv.Atoi(strings.TrimSpace(args[0]))
			if err != nil || p < 1 || p > 65535 {
				continue
			}
			for _, d := range active {
				if d.port == 0 {
					d.port = p
				}
			}
			if inWild && wildPort == 0 {
				wildPort = p
			}
		case "identityfile":
			if inMatch {
				continue
			}
			val := expandSSHPath(args[0], homeDir)
			for _, d := range active {
				if d.identityFile == "" {
					d.identityFile = val
				}
			}
			if inWild && wildKey == "" {
				wildKey = val
			}
		case "proxyjump":
			if inMatch {
				continue
			}
			jumpVal := ""
			sawNone := false
			for _, a := range args {
				for _, part := range strings.Split(a, ",") {
					p := strings.TrimSpace(part)
					if p == "" {
						continue
					}
					if strings.EqualFold(p, "none") {
						sawNone = true
						continue
					}
					jumpVal = p
					break
				}
				if jumpVal != "" {
					break
				}
			}
			if jumpVal == "" && sawNone {
				for _, d := range active {
					if d.proxyJump == "" {
						d.proxyJumpNone = true
					}
				}
				continue
			}
			if jumpVal != "" {
				for _, d := range active {
					if d.proxyJump == "" && !d.proxyJumpNone {
						d.proxyJump = jumpVal
					}
				}
				if inWild && wildProxyJump == "" {
					wildProxyJump = jumpVal
				}
			}
		}
	}

	out := make([]ConfigHostCandidate, 0, len(drafts))
	seen := make(map[string]struct{}, len(drafts))
	for _, d := range drafts {
		lowerAlias := strings.ToLower(d.alias)
		if _, dup := seen[lowerAlias]; dup {
			continue
		}
		host := d.host
		if host == "" {
			host = d.alias
		}
		port := d.port
		if port == 0 {
			port = wildPort
		}
		if port <= 0 || port > 65535 {
			port = 22
		}
		user := d.user
		if user == "" {
			user = wildUser
		}
		if user == "" {
			user = "root"
		}
		identity := d.identityFile
		if identity == "" {
			identity = wildKey
		}
		proxyJump := d.proxyJump
		if proxyJump == "" && !d.proxyJumpNone {
			proxyJump = wildProxyJump
		}

		if validateSSHField(d.alias, "主机别名", true) != nil ||
			validateSSHField(host, "远程主机地址", true) != nil ||
			validateSSHField(user, "SSH 用户名", true) != nil {
			continue
		}
		if identity != "" && validateControlFree(identity, "私钥路径") != nil {
			continue
		}
		if proxyJump != "" && validateSSHField(proxyJump, "ProxyJump", false) != nil {
			continue
		}

		seen[lowerAlias] = struct{}{}
		out = append(out, ConfigHostCandidate{
			Alias:        d.alias,
			Host:         host,
			Port:         port,
			User:         user,
			IdentityFile: identity,
			ProxyJump:    proxyJump,
			SourceFile:   sourceFile,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].Alias) < strings.ToLower(out[j].Alias)
	})
	return out
}

func extractTopLevelSSHIncludes(raw, sshDir, homeDir string) []string {
	var files []string
	seen := map[string]struct{}{}
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	for _, line := range lines {
		key, args := splitSSHConfigDirective(line)
		if !strings.EqualFold(key, "include") {
			continue
		}
		for _, rawPattern := range args {
			pat := expandSSHPath(rawPattern, homeDir)
			if pat == "" {
				continue
			}
			if !filepath.IsAbs(pat) {
				pat = filepath.Join(sshDir, pat)
			}
			matches, err := filepath.Glob(pat)
			if err != nil {
				continue
			}
			sort.Strings(matches)
			for _, match := range matches {
				clean := filepath.Clean(match)
				if _, ok := seen[clean]; ok {
					continue
				}
				st, sErr := os.Stat(clean)
				if sErr != nil || st.IsDir() {
					continue
				}
				seen[clean] = struct{}{}
				files = append(files, clean)
			}
		}
	}
	return files
}

// DiscoverConfigHosts reads the current user's ~/.ssh/config (plus non-recursive
// top-level Include globs) and returns all valid host candidates sorted by alias.
func (m *Manager) DiscoverConfigHosts() ([]ConfigHostCandidate, error) {
	homeDir, err := os.UserHomeDir()
	if err != nil || homeDir == "" {
		return []ConfigHostCandidate{}, nil
	}
	sshDir := filepath.Join(homeDir, ".ssh")
	configPath := filepath.Join(sshDir, "config")
	rawBytes, err := os.ReadFile(configPath)
	if os.IsNotExist(err) {
		return []ConfigHostCandidate{}, nil
	}
	if err != nil {
		return nil, err
	}
	raw := string(rawBytes)

	merged := make([]ConfigHostCandidate, 0)
	seen := map[string]struct{}{}
	addCandidates := func(cands []ConfigHostCandidate) {
		for _, c := range cands {
			key := strings.ToLower(c.Alias)
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			merged = append(merged, c)
		}
	}

	addCandidates(ParseOpenSSHConfig(raw, configPath, homeDir))
	for _, incFile := range extractTopLevelSSHIncludes(raw, sshDir, homeDir) {
		incBytes, rErr := os.ReadFile(incFile)
		if rErr != nil {
			continue
		}
		addCandidates(ParseOpenSSHConfig(string(incBytes), incFile, homeDir))
	}

	sort.Slice(merged, func(i, j int) bool {
		return strings.ToLower(merged[i].Alias) < strings.ToLower(merged[j].Alias)
	})
	return merged, nil
}
