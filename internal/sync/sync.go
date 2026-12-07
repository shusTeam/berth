package sync

import (
	"bytes"
	"context"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
	"github.com/zalando/go-keyring"
)

const (
	DefaultRemoteRepo = "shusfun/berth-state"
	KeyringService    = "berth"
)

var restoreRuntimeSpec = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9_.+-]*$")

type SecretStore interface {
	Get(name string) (string, error)
	Set(name, value string) error
	Delete(name string) error
}

type KeyringStore struct{}

func (KeyringStore) Get(name string) (string, error) {
	return keyring.Get(KeyringService, name)
}

func (KeyringStore) Set(name, value string) error {
	return keyring.Set(KeyringService, name, value)
}

func (KeyringStore) Delete(name string) error {
	return keyring.Delete(KeyringService, name)
}

type MemorySecretStore struct {
	mu   sync.RWMutex
	vals map[string]string
}

func NewMemorySecretStore() *MemorySecretStore {
	return &MemorySecretStore{vals: map[string]string{}}
}

func (s *MemorySecretStore) Get(name string) (string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v, ok := s.vals[name]
	if !ok {
		return "", fmt.Errorf("secret not found: %s", name)
	}
	return v, nil
}

func (s *MemorySecretStore) Set(name, value string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.vals[name] = value
	return nil
}

func (s *MemorySecretStore) Delete(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.vals, name)
	return nil
}

type SecretRefStatus struct {
	SecretName string   `json:"secret_name"`
	UsedBy     []string `json:"used_by"`
	Present    bool     `json:"present"`
}

type SyncStatus struct {
	Initialized  bool              `json:"initialized"`
	SyncDir      string            `json:"sync_dir"`
	RemoteURL    string            `json:"remote_url,omitempty"`
	Branch       string            `json:"branch,omitempty"`
	Ahead        int               `json:"ahead"`
	Behind       int               `json:"behind"`
	DirtyFiles   int               `json:"dirty_files"`
	HasConflict  bool              `json:"has_conflict"`
	CanUndo      bool              `json:"can_undo"`
	LastCommitAt string            `json:"last_commit_at,omitempty"`
	Secrets      []SecretRefStatus `json:"secrets"`
}

type RestoreStage struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Status  string `json:"status"` // pending | ready | done | skipped | failed
	Detail  string `json:"detail"`
	Command string `json:"command,omitempty"`
}

type RestoreReport struct {
	Mode   string         `json:"mode"` // plan | executed
	Stages []RestoreStage `json:"stages"`
}

type Manager struct {
	dataDir string
	cfg     *config.Store
	tel     *telemetry.Manager
	secrets SecretStore

	flowMu     sync.Mutex
	pushMu     sync.Mutex
	flowCancel context.CancelFunc
	flowState  *DeviceFlowSession
	onAuth     func(GitHubDeviceAuth)

	readmeMu    sync.Mutex
	readmeCache map[string]readmeCacheEntry
}

func (m *Manager) SetOnAuthChange(fn func(GitHubDeviceAuth)) {
	m.flowMu.Lock()
	m.onAuth = fn
	m.flowMu.Unlock()
}

func NewManager(dataDir string, cfg *config.Store, tel *telemetry.Manager, secrets SecretStore) *Manager {
	if secrets == nil {
		secrets = KeyringStore{}
	}
	return &Manager{dataDir: dataDir, cfg: cfg, tel: tel, secrets: secrets}
}

func (m *Manager) SecretBackend() SecretStore {
	return m.secrets
}

func (m *Manager) GetSecret(name string) (string, error) {
	return m.secrets.Get(name)
}

func (m *Manager) SetSecret(ctx context.Context, name, value string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "写入系统钥匙串密钥 "+name); err != nil {
		return err
	}
	if strings.TrimSpace(name) == "" || strings.TrimSpace(value) == "" {
		return safety.NewInvalidError("密钥名称与值不能为空")
	}
	if err := m.secrets.Set(name, value); err != nil {
		return err
	}
	m.tel.Audit(ctx, "同步配置", "secret_set", name, "ok", nil)
	return nil
}

func (m *Manager) syncDir() string {
	return filepath.Join(m.dataDir, "sync")
}

func (m *Manager) Status(ctx context.Context) (SyncStatus, error) {
	dir := m.syncDir()
	st := SyncStatus{
		SyncDir: dir,
		Secrets: m.collectSecretStatuses(),
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); err != nil {
		return st, nil
	}
	gitSt, err := safety.InspectGitRepo(ctx, dir)
	if err != nil {
		return st, err
	}
	st.Initialized = true
	st.RemoteURL = displaySyncRemote(gitSt.RemoteURL)
	st.Branch = gitSt.Branch
	st.Ahead = gitSt.AheadCount
	st.Behind = gitSt.BehindCount
	st.DirtyFiles = gitSt.DirtyCount
	st.LastCommitAt = gitSt.LastCommitAt
	if uOut, uErr := m.git(ctx, dir, "ls-files", "-u"); uErr == nil && strings.TrimSpace(uOut) != "" {
		st.HasConflict = true
	}
	if st.DirtyFiles == 0 && !st.HasConflict {
		var undo syncUndo
		if safety.ReadJSON(m.undoPath(), &undo) == nil && objectID.MatchString(undo.Before) && objectID.MatchString(undo.After) {
			if headOut, hErr := m.git(ctx, dir, "rev-parse", "HEAD"); hErr == nil && strings.TrimSpace(headOut) == undo.After {
				st.CanUndo = true
			}
		}
	}
	return st, nil
}

func (m *Manager) Init(ctx context.Context, remoteSpec string, tok safety.ConfirmToken) (SyncStatus, error) {
	ctx, span := m.tel.StartFlow(ctx, "同步配置")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "初始化跨设备同步仓库"); err != nil {
		retErr = err
		return SyncStatus{}, err
	}
	dir := m.syncDir()
	if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
		return m.Status(ctx)
	}
	_ = os.MkdirAll(filepath.Dir(dir), 0o700)

	if remoteSpec == "" {
		remoteSpec = DefaultRemoteRepo
	}

	if filepath.IsAbs(remoteSpec) {
		if _, err := m.git(ctx, m.dataDir, "clone", remoteSpec, dir); err != nil {
			retErr = err
			return SyncStatus{}, err
		}
	} else {
		// 使用 gh CLI 检查或创建私有仓库 shusfun/berth-state
		ghExe, err := exec.LookPath("gh")
		if err != nil {
			retErr = safety.NewInvalidError("未找到 gh CLI，无法创建或克隆 GitHub 私有仓库")
			return SyncStatus{}, retErr
		}
		state := inspectPrivateRepo(ctx, ghExe, remoteSpec)
		if state == "missing_or_inaccessible" && remoteSpec == DefaultRemoteRepo {
			if err := runCmd(ctx, m.dataDir, ghExe, "repo", "create", remoteSpec, "--private"); err != nil {
				return SyncStatus{}, safety.NewInvalidError("无法创建私有同步仓，请检查 GitHub 授权")
			}
			state = inspectPrivateRepo(ctx, ghExe, remoteSpec)
		}
		if state != "private" {
			return SyncStatus{}, safety.NewInvalidError("只能接入已核实的 GitHub 私有仓")
		}

		if err := runCmd(ctx, m.dataDir, ghExe, "repo", "clone", remoteSpec, dir); err != nil {
			retErr = fmt.Errorf("克隆同步仓库失败: %w", err)
			return SyncStatus{}, retErr
		}
	}

	_, _ = m.git(ctx, dir, "config", "user.name", "Berth Sync")
	_, _ = m.git(ctx, dir, "config", "user.email", "berth-sync@localhost")
	_ = os.MkdirAll(filepath.Join(dir, "projects"), 0o700)
	metaFile := filepath.Join(dir, "sync-meta.toml")
	if _, headErr := m.git(ctx, dir, "rev-parse", "HEAD"); headErr != nil {
		if !filepath.IsAbs(remoteSpec) {
			if _, err := m.git(ctx, dir, "symbolic-ref", "HEAD", "refs/heads/main"); err != nil {
				return SyncStatus{}, err
			}
		}
		if _, err := os.Stat(metaFile); os.IsNotExist(err) {
			_ = safety.WriteFileAtomic(metaFile, []byte("schema = 1\n"), 0o600)
		}
		if _, err := m.git(ctx, dir, "add", "--", "sync-meta.toml"); err != nil {
			return SyncStatus{}, err
		}
		if _, err := m.git(ctx, dir, "commit", "-m", "Initialize Berth sync"); err != nil {
			return SyncStatus{}, err
		}
	}
	_, _, _ = m.cfg.Reload(ctx)
	m.tel.Audit(ctx, "同步配置", "init", remoteSpec, "ok", nil)
	return m.Status(ctx)
}

func hasSymlinkWithinDir(baseDir, targetDir string) bool {
	baseClean := filepath.Clean(baseDir)
	targetClean := filepath.Clean(targetDir)
	rel, err := filepath.Rel(baseClean, targetClean)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return true
	}
	if st, lErr := os.Lstat(baseClean); lErr != nil || st.Mode()&os.ModeSymlink != 0 {
		return true
	}
	if rel == "." {
		return false
	}
	cur := baseClean
	for _, seg := range strings.Split(rel, string(filepath.Separator)) {
		if seg == "" || seg == "." {
			continue
		}
		cur = filepath.Join(cur, seg)
		if st, lErr := os.Lstat(cur); lErr != nil || st.Mode()&os.ModeSymlink != 0 {
			return true
		}
	}
	return false
}

func (m *Manager) pushPreviewed(ctx context.Context, head, ref, remote string, changes []SyncChange, tok safety.ConfirmToken) (SyncStatus, error) {
	dir := m.syncDir()
	checkHead, checkRef, checkRemote, err := m.syncRevision(ctx)
	if err != nil {
		return SyncStatus{}, err
	}
	if checkHead != head || checkRef != ref || checkRemote != remote {
		return SyncStatus{}, safety.NewBlockedError("snapshot_changed", "同步分支已变化，请重新预览")
	}
	contents, err := m.portableContents()
	if err != nil {
		return SyncStatus{}, err
	}
	canonicalRoot, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return SyncStatus{}, err
	}
	paths := []string{}
	steps := []safety.TxStep{}
	for _, change := range changes {
		if change.Path != "rules.toml" && !strings.HasPrefix(change.Path, "projects/") {
			continue
		}
		target := filepath.Join(dir, filepath.FromSlash(change.Path))
		if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
			return SyncStatus{}, err
		}
		expectedDir := filepath.Dir(filepath.Join(canonicalRoot, filepath.FromSlash(change.Path)))
		canonical, err := filepath.EvalSymlinks(filepath.Dir(target))
		if hasSymlinkWithinDir(dir, filepath.Dir(target)) || err != nil || !strings.EqualFold(canonical, expectedDir) {
			return SyncStatus{}, safety.NewInvalidError("同步文件目录包含链接")
		}
		backup := syncFileBackup{Path: target}
		if info, err := os.Lstat(target); err == nil {
			if !info.Mode().IsRegular() {
				return SyncStatus{}, safety.NewInvalidError("同步工作区包含非普通文件")
			}
			backup.Existed = true
			backup.Raw, err = os.ReadFile(target)
			if err != nil {
				return SyncStatus{}, err
			}
		} else if !os.IsNotExist(err) {
			return SyncStatus{}, err
		}
		data, exists := contents[change.Path]
		paths = append(paths, change.Path)
		steps = append(steps, safety.TxStep{Kind: "sync_push_file", Target: target, Summary: "写入可移植配置", Payload: backup,
			Apply: func(context.Context) error {
				if exists {
					return safety.WriteFileAtomic(target, data, 0o600)
				}
				if !backup.Existed {
					return nil
				}
				return safety.MoveToTrash(target, tok)
			}, Rollback: func(context.Context) error { return restoreSyncFile(backup) }})
	}
	if len(paths) > 0 {
		commitArgs := append([]string{"--literal-pathspecs", "commit", "-m", "sync: update portable Berth configuration", "--"}, paths...)
		var created string
		steps = append(steps, safety.TxStep{Kind: "sync_push_commit", Target: dir, Summary: "提交同步文件", Apply: func(c context.Context) error {
			addArgs := append([]string{"--literal-pathspecs", "add", "-A", "--"}, paths...)
			if _, err := m.git(c, dir, addArgs...); err != nil {
				return safety.NewInvalidError("同步配置暂存失败")
			}
			if _, err := m.git(c, dir, commitArgs...); err != nil {
				return safety.NewInvalidError("同步配置提交失败")
			}
			out, err := m.git(c, dir, "rev-parse", "HEAD")
			created = strings.TrimSpace(out)
			return err
		}, RollbackOnApplyErr: true, Rollback: func(c context.Context) error {
			current, err := m.git(c, dir, "rev-parse", "HEAD")
			if err != nil {
				return err
			}
			if strings.TrimSpace(current) != head && strings.TrimSpace(current) != created {
				return safety.NewBlockedError("sync_changed", "同步仓 HEAD 已变化")
			}
			_, err = m.git(c, dir, "reset", "--mixed", head)
			return err
		}})
	}
	steps = append(steps, safety.TxStep{Kind: "sync_push_remote", Target: ref, Summary: "推送已确认版本", Apply: func(c context.Context) error {
		_, err := m.git(c, dir, "push", "--set-upstream", "origin", "HEAD:"+ref)
		if err != nil {
			return safety.NewPartialError("Git 推送失败，请重新预览并核对远端版本")
		}
		return nil
	}})
	if _, err = safety.RunJournaledLocked(ctx, m.dataDir, "推送同步配置", telemetry.TraceIDFromContext(ctx), steps); err != nil {
		return SyncStatus{}, err
	}
	_, _, err = m.cfg.Reload(ctx)
	if err != nil {
		return SyncStatus{}, err
	}
	return m.Status(ctx)
}

func (m *Manager) Restore(ctx context.Context, execute bool, tok safety.ConfirmToken, runPlacementAudit func(context.Context) error) (RestoreReport, error) {
	ctx, span := m.tel.StartFlow(ctx, "恢复新设备")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if execute {
		if err := safety.RequireConfirmed(tok, "执行新设备恢复流水线"); err != nil {
			retErr = err
			return RestoreReport{}, err
		}
	}

	snap, _ := m.cfg.Snapshot()
	syncSt, _ := m.Status(ctx)
	hotRoot := snap.Workspace.HotRootDarwin
	if strings.HasPrefix(hotRoot, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			hotRoot = filepath.Join(home, hotRoot[2:])
		}
	}
	sysPkgCmd := "brew bundle --file " + filepath.Join(m.syncDir(), "Brewfile")
	if runtime.GOOS == "windows" {
		hotRoot = snap.Workspace.HotRootWindows
		sysPkgCmd = "winget configure -f %LOCALAPPDATA%\\Berth\\sync\\winget.dsc.yaml"
	}

	var remoteRepos []string
	for _, rp := range snap.Projects {
		if rp.Project.RemoteURL != "" {
			remoteRepos = append(remoteRepos, rp.Project.RemoteURL)
		}
	}
	sort.Strings(remoteRepos)

	miseAvailable := hasBin("mise")
	ghqAvailable := hasBin("ghq")

	stages := []RestoreStage{
		{
			ID:      "pull",
			Label:   "拉取同步配置",
			Status:  ternary(syncSt.Initialized, "ready", "skipped"),
			Detail:  ternary(syncSt.Initialized, fmt.Sprintf("同步源 %s", nonEmpty(syncSt.RemoteURL, "本地同步仓")), "尚未初始化 sync 仓库"),
			Command: "berth sync pull --digest DIGEST --confirmed",
		},
		{
			ID:      "placement",
			Label:   "磁盘与热缓存检查",
			Status:  "ready",
			Detail:  fmt.Sprintf("目标热目录 %s（最低可用 %.0f GB）", hotRoot, snap.Workspace.MinFreeGB),
			Command: "berth placement audit",
		},
		{
			ID:      "syspkg",
			Label:   "安装系统软件",
			Status:  ternary(hasSystemBundle(m.syncDir()), "ready", "skipped"),
			Detail:  ternary(hasSystemBundle(m.syncDir()), "已发现跨端软件清单", "sync 目录未提供 winget/Brewfile 清单，自动跳过"),
			Command: sysPkgCmd,
		},
		{
			ID:      "mise",
			Label:   "安装语言运行时 (mise)",
			Status:  ternary(miseAvailable, "ready", "skipped"),
			Detail:  ternary(miseAvailable, "MISE_DATA_DIR 绑定固态盘热目录", "当前设备尚未安装 mise CLI"),
			Command: "mise install",
		},
		{
			ID:      "clone",
			Label:   "克隆项目仓库 (ghq)",
			Status:  ternary(ghqAvailable && (len(remoteRepos) > 0 || syncSt.Initialized), "ready", "skipped"),
			Detail:  fmt.Sprintf("共 %d 个带远端地址的项目（ghq %s）", len(remoteRepos), ternary(ghqAvailable, "已就绪", "未安装")),
			Command: "ghq get <remote_url>",
		},
		{
			ID:      "reload",
			Label:   "加载分层配置",
			Status:  "ready",
			Detail:  "校验 schema = 1 并热加载项目与规则（同步启动命令需首次确认）",
			Command: "berth config check",
		},
	}

	if !execute {
		return RestoreReport{Mode: "plan", Stages: stages}, nil
	}

	finishFailure := func(index int, cause error) (RestoreReport, error) {
		for i := index + 1; i < len(stages); i++ {
			if stages[i].Status == "ready" || stages[i].Status == "pending" {
				stages[i].Status, stages[i].Detail = "skipped", "前置步骤失败"
			}
		}
		retErr = cause
		return RestoreReport{Mode: "executed", Stages: stages}, cause
	}
	for i := range stages {
		st := &stages[i]
		if st.ID == "syspkg" && hasSystemBundle(m.syncDir()) {
			st.Status = "ready"
		}
		if st.Status == "skipped" {
			continue
		}
		switch st.ID {
		case "pull":
			preview, err := m.PreviewSync(ctx, "pull")
			if err == nil {
				_, err = m.ApplySyncPreview(ctx, "pull", preview.Digest, tok)
			}
			if err != nil {
				st.Status = "failed"
				st.Detail = err.Error()
				retErr = err
				return finishFailure(i, retErr)
			}
			st.Status = "done"
		case "placement":
			if runPlacementAudit != nil {
				if err := runPlacementAudit(ctx); err != nil {
					st.Status = "failed"
					st.Detail = err.Error()
					retErr = err
					return finishFailure(i, retErr)
				}
			}
			st.Status = "done"
		case "syspkg":
			exe, args := "brew", []string{"bundle", "--file", filepath.Join(m.syncDir(), "Brewfile")}
			if runtime.GOOS == "windows" {
				exe, args = "winget", []string{"configure", "-f", filepath.Join(m.syncDir(), "winget.dsc.yaml")}
			}
			if err := runCmd(ctx, m.syncDir(), exe, args...); err != nil {
				st.Status, st.Detail = "failed", "系统软件安装失败或需要终端交互"
				return finishFailure(i, safety.NewPartialError(st.Detail))
			}
			st.Status = "done"
		case "mise":
			cctx, cancel := context.WithTimeout(ctx, 180*time.Second)
			updated, _ := m.cfg.Snapshot()
			seen := map[string]bool{}
			for _, project := range updated.Projects {
				for tool, version := range project.Project.ToolVersions {
					seen[tool+"@"+version] = true
				}
			}
			specs := []string{}
			for spec := range seen {
				if !restoreRuntimeSpec.MatchString(spec) {
					cancel()
					st.Status, st.Detail = "failed", "同步清单中的运行时版本无效"
					return finishFailure(i, safety.NewInvalidError(st.Detail))
				}
				specs = append(specs, spec)
			}
			sort.Strings(specs)
			if len(specs) == 0 {
				cancel()
				st.Status, st.Detail = "skipped", "没有登记运行时版本"
				continue
			}
			cmd := exec.CommandContext(cctx, "mise", append([]string{"install", "--"}, specs...)...)
			cmd.Dir = m.syncDir()
			cmd.Env = append(os.Environ(), "MISE_DATA_DIR="+filepath.Join(hotRoot, "mise"))
			hideSyncWindow(cmd)
			err := cmd.Run()
			cancel()
			if err != nil {
				st.Status = "failed"
				st.Detail = err.Error()
				return finishFailure(i, safety.NewPartialError("安装语言运行时失败"))
			} else {
				st.Status = "done"
			}
		case "clone":
			updated, _ := m.cfg.Snapshot()
			remoteRepos = nil
			for _, rp := range updated.Projects {
				if rp.Project.RemoteURL != "" {
					remoteRepos = append(remoteRepos, rp.Project.RemoteURL)
				}
			}
			sort.Strings(remoteRepos)
			if len(remoteRepos) == 0 {
				st.Status, st.Detail = "skipped", "没有登记远端仓库"
				continue
			}
			for _, repo := range remoteRepos {
				cctx, cancel := context.WithTimeout(ctx, 120*time.Second)
				address, parseErr := url.Parse(config.NormalizeGitRemote(repo))
				if parseErr != nil || address.Host == "" || (address.Scheme != "https" && address.Scheme != "ssh") || address.RawQuery != "" || address.Fragment != "" {
					cancel()
					st.Status, st.Detail = "failed", "仓库地址无效"
					return finishFailure(i, safety.NewInvalidError(st.Detail))
				}
				cmd := exec.CommandContext(cctx, "ghq", "get", "--", repo)
				hideSyncWindow(cmd)
				err := cmd.Run()
				cancel()
				if err != nil {
					st.Status, st.Detail = "failed", "克隆仓库失败"
					return finishFailure(i, safety.NewPartialError(st.Detail))
				}
			}
			st.Status = "done"
		case "reload":
			if _, diagnostics, err := m.cfg.Reload(ctx); err != nil || len(diagnostics) > 0 {
				if err == nil {
					err = safety.NewInvalidError("恢复配置未通过校验")
				}
				st.Status = "failed"
				st.Detail = err.Error()
				retErr = err
				return finishFailure(i, retErr)
			}
			st.Status = "done"
		}
	}
	return RestoreReport{Mode: "executed", Stages: stages}, nil
}

func displaySyncRemote(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	if parsed.Scheme == "http" || parsed.Scheme == "https" {
		parsed.User = nil
		parsed.RawQuery = ""
		parsed.Fragment = ""
		return parsed.String()
	}
	return raw
}

func (m *Manager) portableContents() (map[string][]byte, error) {
	snap, _ := m.cfg.Snapshot()
	files := map[string][]byte{}
	for id, rp := range snap.Projects {
		if rp.Project.RemoteURL == "" {
			continue
		}
		src := rp.Project
		remote := config.NormalizeGitRemote(src.RemoteURL)
		parsed, err := url.Parse(remote)
		if err != nil || parsed.Host == "" || (parsed.Scheme != "https" && parsed.Scheme != "ssh") || parsed.RawQuery != "" || parsed.Fragment != "" || (parsed.User != nil && parsed.Scheme != "ssh") {
			continue
		}
		if parsed.User != nil {
			if _, hasPassword := parsed.User.Password(); hasPassword {
				continue
			}
		}
		portableGate := config.ProjectGateSpec{
			PreviewURL:             src.Gate.PreviewURL,
			FixedPorts:             append([]int(nil), src.Gate.FixedPorts...),
			DisallowPortDrift:      src.Gate.DisallowPortDrift,
			DisallowDuplicateInfra: src.Gate.DisallowDuplicateInfra,
		}
		for _, wp := range src.Gate.WatchBuildPaths {
			if !filepath.IsAbs(wp) {
				portableGate.WatchBuildPaths = append(portableGate.WatchBuildPaths, wp)
			}
		}
		portable := config.ProjectFile{
			Schema:       1,
			ID:           src.ID,
			Name:         src.Name,
			RemoteURL:    remote,
			Kind:         src.Kind,
			Starred:      src.Starred,
			ToolVersions: src.ToolVersions,
			Services:     map[string]config.ServiceSpec{},
			Gate:         portableGate,
		}
		for key, service := range src.Services {
			service.Env = nil
			if !service.FixedPort {
				service.Port = 0
			}
			service.Autostart = false
			if filepath.IsAbs(service.WorkingSubdir) {
				service.WorkingSubdir = ""
			}
			portable.Services[key] = service
		}
		raw, err := toml.Marshal(portable)
		if err != nil {
			return nil, err
		}
		path := "projects/" + id + ".toml"
		if !portablePath(path) {
			return nil, safety.NewInvalidError("项目 ID 无法同步")
		}
		files[path] = raw
	}
	rules := config.RulesFile{Schema: 1, Detectors: snap.Detectors, CacheItems: snap.CacheItems, CleanRules: snap.CleanRules, ProcessPolicy: snap.Processes}
	raw, err := toml.Marshal(rules)
	if err != nil {
		return nil, err
	}
	files["rules.toml"] = raw
	return files, nil
}

func (m *Manager) portableHashes(ctx context.Context) (map[string]string, error) {
	dir := m.syncDir()
	contents, err := m.portableContents()
	if err != nil {
		return nil, err
	}
	hashes, err := m.treeFiles(ctx, dir, "HEAD")
	if err != nil {
		return nil, err
	}
	for path := range hashes {
		if path == "rules.toml" || strings.HasPrefix(path, "projects/") {
			delete(hashes, path)
		}
	}
	for path, raw := range contents {
		child, cancel := context.WithTimeout(ctx, 5*time.Second)
		cmd := exec.CommandContext(child, "git", "hash-object", "--stdin")
		cmd.Dir = dir
		cmd.Env = safety.CleanGitEnv()
		cmd.Stdin = bytes.NewReader(raw)
		hideSyncWindow(cmd)
		out, err := cmd.Output()
		cancel()
		if err != nil {
			return nil, err
		}
		hashes[path] = strings.TrimSpace(string(out))
	}
	return hashes, nil
}

func (m *Manager) collectSecretStatuses() []SecretRefStatus {
	snap, _ := m.cfg.Snapshot()
	refUsers := map[string][]string{}
	for _, rp := range snap.Projects {
		for svcName, svc := range rp.Project.Services {
			for _, secName := range svc.SecretRefs {
				refUsers[secName] = append(refUsers[secName], rp.Project.Name+"/"+svcName)
			}
		}
	}
	names := make([]string, 0, len(refUsers))
	for n := range refUsers {
		names = append(names, n)
	}
	sort.Strings(names)
	out := make([]SecretRefStatus, 0, len(names))
	for _, n := range names {
		_, err := m.secrets.Get(n)
		users := refUsers[n]
		sort.Strings(users)
		out = append(out, SecretRefStatus{
			SecretName: n,
			UsedBy:     users,
			Present:    err == nil,
		})
	}
	return out
}

func (m *Manager) git(ctx context.Context, dir string, args ...string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = safety.CleanGitEnv()
	hideSyncWindow(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return stdout.String(), fmt.Errorf("git %s: %w (%s)", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
}

func runCmd(ctx context.Context, dir, exe string, args ...string) error {
	cctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, exe, args...)
	cmd.Dir = dir
	cmd.Env = safety.CleanGitEnv()
	hideSyncWindow(cmd)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func hasSystemBundle(syncDir string) bool {
	if runtime.GOOS == "windows" {
		_, err := os.Stat(filepath.Join(syncDir, "winget.dsc.yaml"))
		return err == nil
	}
	_, err := os.Stat(filepath.Join(syncDir, "Brewfile"))
	return err == nil
}

func hasBin(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

func ternary(cond bool, a, b string) string {
	if cond {
		return a
	}
	return b
}

func nonEmpty(a, fallback string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return fallback
}
