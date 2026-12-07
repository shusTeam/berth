package extplugin

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"berth/builtin"
	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
)

type ActionSpec struct {
	ID    string `toml:"id" json:"id"`
	Menu  string `toml:"menu" json:"menu"` // project | git | worktree | git_commit | git_diff | github_repo | container | database | diagnostic | log | ssh
	Title string `toml:"title" json:"title"`
	Icon  string `toml:"icon,omitempty" json:"icon,omitempty"`
}

type PageSpec struct {
	Title string `toml:"title" json:"title"`
	File  string `toml:"file" json:"file"`
	Icon  string `toml:"icon,omitempty" json:"icon,omitempty"`
}

type ToolSpec struct {
	Name        string   `toml:"name" json:"name"`
	Description string   `toml:"description" json:"description"`
	Args        []string `toml:"args,omitempty" json:"args,omitempty"`
}

type SidecarSpec struct {
	Command    string   `toml:"command" json:"command"`
	Args       []string `toml:"args,omitempty" json:"args,omitempty"`
	Mode       string   `toml:"mode,omitempty" json:"mode,omitempty"` // "oneshot" | "daemon"
	Methods    []string `toml:"methods,omitempty" json:"methods,omitempty"`
	TimeoutSec int      `toml:"timeout_sec,omitempty" json:"timeout_sec,omitempty"`
	WorkDir    string   `toml:"work_dir,omitempty" json:"work_dir,omitempty"`
}

type SidecarEvent struct {
	PluginID  string `json:"plugin_id"`
	RequestID string `json:"request_id,omitempty"`
	Topic     string `json:"topic"`
	Data      any    `json:"data,omitempty"`
}

type SidecarInvokeResult struct {
	RequestID string          `json:"request_id"`
	Result    json.RawMessage `json:"result,omitempty"`
}

type CatalogEntry struct {
	ID            string              `toml:"id" json:"id"`
	Name          string              `toml:"name" json:"name"`
	Publisher     string              `toml:"publisher" json:"publisher"`
	Summary       string              `toml:"summary" json:"summary"`
	Category      string              `toml:"category" json:"category"`                               // git | editor | ssh | docker | database | search | page | tools
	UI            string              `toml:"ui,omitempty" json:"ui,omitempty"`                       // external | embedded
	Slots         []string            `toml:"slots,omitempty" json:"slots,omitempty"`                 // project_tab | host_tab | machine_panel | metric_cell | menu_action | task_view | plugin_page
	LaunchMode    string              `toml:"launch_mode,omitempty" json:"launch_mode,omitempty"`     // gui | tui
	License       string              `toml:"license" json:"license"`
	Homepage      string              `toml:"homepage,omitempty" json:"homepage,omitempty"`
	Repo          string              `toml:"repo,omitempty" json:"repo,omitempty"`
	Version       string              `toml:"version,omitempty" json:"version,omitempty"`
	Platforms     []string            `toml:"platforms,omitempty" json:"platforms,omitempty"`
	Permissions   []string            `toml:"permissions,omitempty" json:"permissions,omitempty"`
	BinCandidates map[string][]string `toml:"bin_candidates,omitempty" json:"-"`
	ReleaseAsset  map[string]string   `toml:"release_asset,omitempty" json:"-"`
	ExeName       map[string]string   `toml:"exe_name,omitempty" json:"-"`
	Actions       []ActionSpec        `toml:"actions,omitempty" json:"actions,omitempty"`
	Page          *PageSpec           `toml:"page,omitempty" json:"page,omitempty"`
	Sidecar       *SidecarSpec        `toml:"sidecar,omitempty" json:"sidecar,omitempty"`
	Tools         []ToolSpec          `toml:"tools,omitempty" json:"tools,omitempty"`
	OfficialSeed  bool                `toml:"official_seed,omitempty" json:"official_seed"`
}

type InstalledRecord struct {
	Source    string            `toml:"source" json:"source"`
	LocalDir  string            `toml:"local_dir,omitempty" json:"local_dir,omitempty"`
	Enabled   bool              `toml:"enabled" json:"enabled"`
	CustomBin string            `toml:"custom_bin,omitempty" json:"custom_bin,omitempty"`
	Options   map[string]string `toml:"options,omitempty" json:"options,omitempty"`
}

type storeFile struct {
	Schema    int                        `toml:"schema"`
	MarketURL string                     `toml:"market_url,omitempty"`
	UseMirror bool                       `toml:"use_mirror"`
	Installed map[string]InstalledRecord `toml:"installed,omitempty"`
}

type PluginView struct {
	CatalogEntry
	Installed         bool              `json:"installed"`
	Enabled           bool              `json:"enabled"`
	PortableAvailable bool              `json:"portable_available"`
	DetectedBin       string            `json:"detected_bin,omitempty"`
	Ready             bool              `json:"ready"`
	StatusNote        string            `json:"status_note,omitempty"`
	Source            string            `json:"source,omitempty"`
	Options           map[string]string `json:"options,omitempty"`
}

type MarketOverview struct {
	MarketURL string       `json:"market_url"`
	UseMirror bool         `json:"use_mirror"`
	Plugins   []PluginView `json:"plugins"`
}

var (
	validPluginID        = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
	githubMirrorPrefixes = []string{
		"https://ghfast.top/",
		"https://gh-proxy.com/",
		"https://mirror.ghproxy.com/",
	}
)

type extPluginConfigBackup struct {
	Path    string `json:"path"`
	Before  []byte `json:"before,omitempty"`
	Existed bool   `json:"existed"`
}

func init() {
	safety.RegisterReplayer("ext_plugin_config", func(_ context.Context, raw json.RawMessage) error {
		var backup extPluginConfigBackup
		if err := json.Unmarshal(raw, &backup); err != nil {
			return err
		}
		if backup.Path == "" {
			return safety.NewInvalidError("缺少外部插件配置备份路径")
		}
		if backup.Existed {
			if err := os.MkdirAll(filepath.Dir(backup.Path), 0o700); err != nil {
				return err
			}
			return safety.WriteFileAtomic(backup.Path, backup.Before, 0o600)
		}
		if rmErr := os.Remove(backup.Path); rmErr != nil && !os.IsNotExist(rmErr) {
			return rmErr
		}
		return nil
	})
}

type SandboxedPageBundle struct {
	PluginID    string   `json:"plugin_id"`
	Title       string   `json:"title"`
	HTML        string   `json:"html"`
	Permissions []string `json:"permissions"`
}

type Manager struct {
	dataDir   string
	tel       *telemetry.Manager
	mu        sync.RWMutex
	remote    []CatalogEntry
	sidecarMu sync.Mutex
	closed    bool
	daemons   map[string]*sidecarDaemon
	inflight  map[sidecarInflightKey]sidecarInflight
	onEvent   func(SidecarEvent)
}

func NewManager(dataDir string, tel *telemetry.Manager) *Manager {
	return &Manager{
		dataDir:  dataDir,
		tel:      tel,
		daemons:  map[string]*sidecarDaemon{},
		inflight: map[sidecarInflightKey]sidecarInflight{},
	}
}

func (m *Manager) SetOnSidecarEvent(fn func(SidecarEvent)) {
	m.sidecarMu.Lock()
	m.onEvent = fn
	m.sidecarMu.Unlock()
}

func (m *Manager) configPath() string {
	return filepath.Join(m.dataDir, "managed", "ext-plugins.toml")
}

func (m *Manager) pluginsRoot() string {
	return filepath.Join(m.dataDir, "ext-plugins")
}

type catalogFile struct {
	Schema  int            `toml:"schema"`
	Plugins []CatalogEntry `toml:"plugins"`
}

func LoadBuiltinCatalog() ([]CatalogEntry, error) {
	raw, err := builtin.FS.ReadFile("plugins-catalog.toml")
	if err != nil {
		return nil, err
	}
	var parsed catalogFile
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&parsed); err != nil {
		return nil, err
	}
	if parsed.Schema != 1 {
		return nil, safety.NewInvalidError("builtin/plugins-catalog.toml 必须包含 schema = 1")
	}
	return parsed.Plugins, nil
}

func builtinCatalog() []CatalogEntry {
	entries, err := LoadBuiltinCatalog()
	if err != nil {
		return []CatalogEntry{}
	}
	return entries
}

func (m *Manager) loadState() storeFile {
	st := storeFile{
		Schema:    1,
		MarketURL: os.Getenv("BERTH_PLUGIN_MARKET"),
		UseMirror: true,
		Installed: map[string]InstalledRecord{},
	}
	raw, err := os.ReadFile(m.configPath())
	if err != nil {
		return st
	}
	parsed := storeFile{UseMirror: true}
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&parsed) == nil && parsed.Schema == 1 {
		if parsed.Installed == nil {
			parsed.Installed = map[string]InstalledRecord{}
		}
		if parsed.MarketURL == "" && st.MarketURL != "" {
			parsed.MarketURL = st.MarketURL
		}
		return parsed
	}
	return st
}

func (m *Manager) saveState(ctx context.Context, opSummary string, next storeFile, tok safety.ConfirmToken) error {
	next.Schema = 1
	raw, err := toml.Marshal(next)
	if err != nil {
		return err
	}
	dst := m.configPath()
	prev, rErr := os.ReadFile(dst)
	backup := extPluginConfigBackup{Path: dst, Before: prev, Existed: rErr == nil}
	_, err = safety.RunJournaled(ctx, m.dataDir, "修改插件", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "ext_plugin_config",
		Target:  dst,
		Summary: opSummary,
		Payload: backup,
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
	return err
}

func resolveReleaseAsset(entry CatalogEntry) string {
	if len(entry.ReleaseAsset) == 0 {
		return ""
	}
	if v := entry.ReleaseAsset[runtime.GOOS+"/"+runtime.GOARCH]; v != "" {
		return v
	}
	return entry.ReleaseAsset[runtime.GOOS]
}

func isGitHubFetchURL(rawURL string) bool {
	return strings.HasPrefix(rawURL, "https://github.com/") ||
		strings.HasPrefix(rawURL, "https://raw.githubusercontent.com/") ||
		strings.HasPrefix(rawURL, "https://objects.githubusercontent.com/")
}

func mirrorCandidateURLs(rawURL string, useMirror bool) []string {
	if !useMirror || !isGitHubFetchURL(rawURL) {
		return []string{rawURL}
	}
	out := make([]string, 0, len(githubMirrorPrefixes)+1)
	for _, prefix := range githubMirrorPrefixes {
		out = append(out, prefix+rawURL)
	}
	out = append(out, rawURL)
	return out
}

func fetchWithMirrorFallback(ctx context.Context, rawURL string, useMirror bool, maxBytes int64) ([]byte, int, error) {
	candidates := mirrorCandidateURLs(rawURL, useMirror)
	var lastErr error
	lastStatus := 0
	for i, target := range candidates {
		attemptCtx := ctx
		var cancel context.CancelFunc
		if len(candidates) > 1 && i < len(candidates)-1 {
			attemptCtx, cancel = context.WithTimeout(ctx, 5*time.Second)
		}
		req, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, target, nil)
		if err != nil {
			if cancel != nil {
				cancel()
			}
			lastErr = err
			continue
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			if cancel != nil {
				cancel()
			}
			lastErr = err
			continue
		}
		if resp.StatusCode != http.StatusOK {
			lastStatus = resp.StatusCode
			_ = resp.Body.Close()
			if cancel != nil {
				cancel()
			}
			lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBytes))
		_ = resp.Body.Close()
		if cancel != nil {
			cancel()
		}
		if readErr != nil {
			lastErr = readErr
			continue
		}
		return body, http.StatusOK, nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("请求 %s 失败", rawURL)
	}
	return nil, lastStatus, lastErr
}

func (m *Manager) resolveBinary(entry CatalogEntry, rec InstalledRecord) string {
	if rec.CustomBin != "" {
		exp := expandPath(rec.CustomBin)
		if st, err := os.Stat(exp); err == nil && !st.IsDir() {
			return exp
		}
	}
	// 检查 Berth 自身插件目录 (%BERTH_DATA_DIR%/ext-plugins/<id>)
	localBase := filepath.Join(m.pluginsRoot(), entry.ID)
	for _, cand := range []string{
		filepath.Join(localBase, entry.ID+".exe"),
		filepath.Join(localBase, entry.ID),
		filepath.Join(localBase, strings.Title(entry.ID)+".exe"),
	} {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand
		}
	}
	for _, cand := range entry.BinCandidates[runtime.GOOS] {
		exp := expandPath(cand)
		if filepath.IsAbs(exp) {
			if st, err := os.Stat(exp); err == nil && !st.IsDir() {
				return exp
			}
			continue
		}
		if hit, err := exec.LookPath(exp); err == nil && hit != "" {
			return hit
		}
	}
	return ""
}

func supportsCurrentOS(platforms []string) bool {
	if len(platforms) == 0 {
		return true
	}
	for _, p := range platforms {
		if p == runtime.GOOS {
			return true
		}
	}
	return false
}

func (m *Manager) Overview() MarketOverview {
	st := m.loadState()
	catalog := builtinCatalog()

	m.mu.RLock()
	extra := append([]CatalogEntry(nil), m.remote...)
	m.mu.RUnlock()

	byID := map[string]CatalogEntry{}
	var order []string
	for _, c := range catalog {
		byID[c.ID] = c
		order = append(order, c.ID)
	}
	for _, c := range extra {
		if _, exists := byID[c.ID]; !exists {
			order = append(order, c.ID)
		}
		byID[c.ID] = c
	}

	// 读取本地目录安装的自定义插件包 (berth-plugin.json / package.json)，按 ID 稳定排序
	localIDs := make([]string, 0, len(st.Installed))
	for id := range st.Installed {
		localIDs = append(localIDs, id)
	}
	sort.Strings(localIDs)
	for _, id := range localIDs {
		rec := st.Installed[id]
		if _, exists := byID[id]; exists || rec.LocalDir == "" {
			continue
		}
		if manifest, err := loadFolderManifest(rec.LocalDir); err == nil {
			byID[id] = manifest
			order = append(order, id)
		}
	}

	views := make([]PluginView, 0, len(order))
	for _, id := range order {
		entry := byID[id]
		if !supportsCurrentOS(entry.Platforms) {
			continue
		}
		rec := st.Installed[id]
		binPath := m.resolveBinary(entry, rec)
		isEmbedded := entry.UI == "embedded"
		isPagePlugin := entry.Page != nil && rec.LocalDir != ""
		if isPagePlugin {
			if _, sErr := os.Stat(rec.LocalDir); sErr != nil {
				isPagePlugin = false
			}
		}
		isSidecarPlugin := entry.Sidecar != nil && rec.LocalDir != ""
		sidecarCmd := ""
		if isSidecarPlugin {
			if _, sErr := os.Stat(rec.LocalDir); sErr != nil {
				isSidecarPlugin = false
			} else if resolvedCmd, cErr := resolveSidecarCommand(entry.Sidecar.Command, rec.LocalDir); cErr == nil {
				sidecarCmd = resolvedCmd
			}
		}
		if binPath == "" && sidecarCmd != "" {
			binPath = sidecarCmd
		}
		installed := isEmbedded || isPagePlugin || isSidecarPlugin || binPath != ""
		enabled := installed && rec.Enabled
		portableAvail := entry.Repo != "" && resolveReleaseAsset(entry) != ""
		ready := installed && enabled
		note := ""
		if isEmbedded {
			if enabled {
				note = "Berth 内嵌组件已挂载"
			} else {
				note = "第一方内嵌组件，可随时启用"
			}
		} else if isSidecarPlugin {
			if sidecarCmd == "" {
				note = "缺少 Sidecar 运行时 · " + entry.Sidecar.Command
			} else if enabled {
				if isPagePlugin {
					note = "Sidecar 交互页面已挂载 · " + filepath.Base(sidecarCmd)
				} else {
					note = "Sidecar 服务已挂载 · " + filepath.Base(sidecarCmd)
				}
			} else {
				note = "Sidecar 插件已就绪 · " + filepath.Base(sidecarCmd)
			}
		} else if isPagePlugin {
			if enabled {
				note = "沙箱页面已挂载"
			} else {
				note = "页面包已就绪，可随时开启"
			}
		} else if binPath != "" {
			if enabled {
				note = "已启用 · " + filepath.Base(binPath)
			} else {
				note = "本机已就绪 · " + filepath.Base(binPath)
			}
		} else if portableAvail {
			note = "未安装 · 可一键下载便携版"
		} else {
			note = "未安装 · 需先安装或定位程序"
		}
		if entry.Permissions == nil {
			entry.Permissions = []string{}
		}
		if entry.Actions == nil {
			entry.Actions = []ActionSpec{}
		}
		if entry.Tools == nil {
			entry.Tools = []ToolSpec{}
		}
		views = append(views, PluginView{
			CatalogEntry:      entry,
			Installed:         installed,
			Enabled:           enabled,
			PortableAvailable: portableAvail,
			DetectedBin:       binPath,
			Ready:             ready,
			StatusNote:        note,
			Source:            rec.Source,
			Options:           rec.Options,
		})
	}
	return MarketOverview{
		MarketURL: st.MarketURL,
		UseMirror: st.UseMirror,
		Plugins:   views,
	}
}

func (m *Manager) SetUseMirror(ctx context.Context, useMirror bool, tok safety.ConfirmToken) (MarketOverview, error) {
	if err := safety.RequireConfirmed(tok, "更新外部插件镜像加速开关"); err != nil {
		return m.Overview(), err
	}
	st := m.loadState()
	if st.UseMirror == useMirror {
		return m.Overview(), nil
	}
	st.UseMirror = useMirror
	if err := m.saveState(ctx, "更新外部插件镜像加速开关", st, tok); err != nil {
		return m.Overview(), err
	}
	return m.Overview(), nil
}

func (m *Manager) RefreshMarket(ctx context.Context, customURL string, tok safety.ConfirmToken) (MarketOverview, error) {
	st := m.loadState()
	if customURL != "" || tok.Confirmed {
		if customURL == "default" {
			st.MarketURL = ""
		} else if strings.TrimSpace(customURL) != "" {
			u := strings.TrimSpace(customURL)
			if !strings.HasPrefix(u, "https://") && !strings.HasPrefix(u, "http://127.0.0.1") && !strings.HasPrefix(u, "http://localhost") {
				return m.Overview(), safety.NewInvalidError("插件市场源仅支持 https:// 或本机回环地址")
			}
			st.MarketURL = u
		}
		if tok.Confirmed {
			if err := m.saveState(ctx, "更新外部插件市场地址", st, tok); err != nil {
				return m.Overview(), err
			}
		}
	}
	if st.MarketURL != "" {
		cctx, cancel := context.WithTimeout(ctx, 12*time.Second)
		defer cancel()
		if raw, _, err := fetchWithMirrorFallback(cctx, st.MarketURL, st.UseMirror, 2*1024*1024); err == nil {
			var remoteList []CatalogEntry
			if json.Unmarshal(raw, &remoteList) == nil {
				m.mu.Lock()
				m.remote = remoteList
				m.mu.Unlock()
			}
		}
	}
	return m.Overview(), nil
}

// InstallOrToggle 支持：市场插件 ID 启停/便携包下载、本地插件目录加载、指定可执行文件路径绑定。
func (m *Manager) InstallOrToggle(ctx context.Context, idOrSource string, enabled *bool, customBin string, downloadPortable bool, tok safety.ConfirmToken) (MarketOverview, error) {
	ctx, span := m.tel.StartFlow(ctx, "安装外部插件")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "安装或修改外部插件"); err != nil {
		retErr = err
		return m.Overview(), err
	}

	trimmed := strings.TrimSpace(idOrSource)
	if trimmed == "" {
		retErr = safety.NewInvalidError("请指定插件 ID 或本地插件文件夹路径")
		return m.Overview(), retErr
	}

	st := m.loadState()
	// 1. 判断是否为本地目录插件包（含 berth-plugin.json 或 package.json）
	if info, sErr := os.Stat(trimmed); sErr == nil && info.IsDir() {
		absDir, _ := filepath.Abs(trimmed)
		manifest, mErr := loadFolderManifest(absDir)
		if mErr != nil {
			retErr = mErr
			return m.Overview(), retErr
		}
		st.Installed[manifest.ID] = InstalledRecord{
			Source:   "folder:" + absDir,
			LocalDir: absDir,
			Enabled:  true,
		}
		if err := m.saveState(ctx, "加载本地插件目录 "+manifest.ID, st, tok); err != nil {
			retErr = err
			return m.Overview(), err
		}
		return m.Overview(), nil
	}

	// 2. 市场已知插件 ID
	ov := m.Overview()
	var target *PluginView
	for i := range ov.Plugins {
		if ov.Plugins[i].ID == trimmed {
			target = &ov.Plugins[i]
			break
		}
	}
	if target == nil {
		retErr = safety.NewInvalidError("未找到外部插件: " + trimmed)
		return ov, retErr
	}

	rec := st.Installed[target.ID]
	if rec.Source == "" {
		rec.Source = "market:" + target.ID
	}
	wantEnabled := true
	if enabled != nil {
		wantEnabled = *enabled
	}
	if strings.TrimSpace(customBin) != "" {
		absBin, err := filepath.Abs(strings.TrimSpace(customBin))
		if err != nil {
			retErr = safety.NewInvalidError(err.Error())
			return ov, retErr
		}
		if bInfo, bErr := os.Stat(absBin); bErr != nil || bInfo.IsDir() {
			retErr = safety.NewInvalidError("指定的可执行文件不存在: " + absBin)
			return ov, retErr
		}
		rec.CustomBin = absBin
	}

	if downloadPortable {
		assetSuffix := resolveReleaseAsset(target.CatalogEntry)
		if target.Repo == "" || assetSuffix == "" {
			retErr = safety.NewInvalidError("该插件在当前系统暂未提供直装便携包，请先通过官方渠道安装后定位程序")
			return ov, retErr
		}
		exeName := target.ExeName[runtime.GOOS]
		if exeName == "" {
			if runtime.GOOS == "windows" {
				exeName = target.ID + ".exe"
			} else {
				exeName = target.ID
			}
		}
		installedBin, dlErr := m.downloadGitHubPortableArchive(ctx, target.Repo, assetSuffix, target.ID, exeName, st.UseMirror)
		if dlErr != nil {
			retErr = dlErr
			return ov, dlErr
		}
		rec.CustomBin = installedBin
	}

	resolvedBin := m.resolveBinary(target.CatalogEntry, rec)
	isEmbedded := target.UI == "embedded"
	isPagePlugin := target.Page != nil && rec.LocalDir != ""
	isSidecarPlugin := target.Sidecar != nil && rec.LocalDir != ""
	if wantEnabled && !isEmbedded && !isPagePlugin && !isSidecarPlugin && resolvedBin == "" {
		retErr = safety.NewBlockedError("plugin_not_installed", fmt.Sprintf("尚未安装 %s，请先下载便携版或定位程序后再启用", target.Name))
		return ov, retErr
	}
	if !wantEnabled {
		_ = m.StopSidecar(target.ID)
	}
	rec.Enabled = wantEnabled

	st.Installed[target.ID] = rec
	if err := m.saveState(ctx, "更新外部插件 "+target.ID, st, tok); err != nil {
		retErr = err
		return ov, err
	}
	m.tel.Audit(ctx, "安装外部插件", "set", target.ID, "ok", nil)
	return m.Overview(), nil
}

func (m *Manager) Remove(ctx context.Context, id string, tok safety.ConfirmToken) (MarketOverview, error) {
	if err := safety.RequireConfirmed(tok, "移除外部插件配置"); err != nil {
		return m.Overview(), err
	}
	if !validPluginID.MatchString(id) {
		return m.Overview(), safety.NewInvalidError("外部插件 ID 格式无效: " + id)
	}
	rootAbs, err := filepath.Abs(m.pluginsRoot())
	if err != nil {
		return m.Overview(), err
	}
	managedDir, err := filepath.Abs(filepath.Join(rootAbs, id))
	if err != nil {
		return m.Overview(), err
	}
	if filepath.Dir(managedDir) != rootAbs || managedDir == rootAbs {
		return m.Overview(), safety.NewBlockedError("plugin_path_escape", "拒绝移除插件目录之外的路径")
	}
	_ = m.StopSidecar(id)
	st := m.loadState()
	delete(st.Installed, id)
	if err := m.saveState(ctx, "移除外部插件 "+id, st, tok); err != nil {
		return m.Overview(), err
	}
	if _, err := os.Stat(managedDir); err == nil {
		_ = safety.MoveToTrash(managedDir, tok)
	}
	return m.Overview(), nil
}

// InvokeAction 执行插件注册的上下文动作（如 Winc 打开项目目录、跳至 TOML 诊断行号）。
func (m *Manager) InvokeAction(ctx context.Context, pluginID, actionID string, params map[string]string) error {
	ctx, span := m.tel.StartFlow(ctx, "调用插件动作")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	ov := m.Overview()
	var target *PluginView
	for i := range ov.Plugins {
		if ov.Plugins[i].ID == pluginID {
			target = &ov.Plugins[i]
			break
		}
	}
	if target == nil || !target.Enabled {
		retErr = safety.NewInvalidError("插件未启用: " + pluginID)
		return retErr
	}
	if target.DetectedBin == "" {
		retErr = safety.NewBlockedError("plugin_bin_missing", fmt.Sprintf("尚未找到 %s 的可执行文件，请先在「插件」页安装或绑定路径", target.Name))
		return retErr
	}

	var args []string
	workDir := strings.TrimSpace(params["path"])
	switch pluginID {
	case "winc", "zed":
		switch actionID {
		case "open-diagnostic":
			file := params["file"]
			line := params["line"]
			col := params["column"]
			if file == "" {
				retErr = safety.NewInvalidError("缺少目标文件路径")
				return retErr
			}
			spec := file
			if line != "" {
				spec += ":" + line
				if col != "" {
					spec += ":" + col
				}
			}
			args = []string{spec}
		default:
			p := params["path"]
			if p == "" {
				p = params["file"]
			}
			if p == "" {
				retErr = safety.NewInvalidError("缺少要打开的目标目录或文件")
				return retErr
			}
			args = []string{p}
		}
	case "delta":
		if workDir == "" {
			retErr = safety.NewInvalidError("缺少 Git 仓库目录路径")
			return retErr
		}
		var pipeline string
		if runtime.GOOS == "windows" {
			pipeline = fmt.Sprintf("git diff HEAD | & '%s' --paging=always", strings.ReplaceAll(target.DetectedBin, "'", "''"))
		} else {
			pipeline = fmt.Sprintf("git diff HEAD | %s --paging=always", shellQuotePOSIX(target.DetectedBin))
		}
		if err := launchTerminalShellPipeline(workDir, pipeline); err != nil {
			retErr = fmt.Errorf("启动 %s 失败: %w", target.Name, err)
			return retErr
		}
		m.tel.Audit(ctx, "调用插件动作", actionID, pluginID, "ok", nil)
		return nil
	case "github-desktop":
		if workDir != "" {
			args = []string{workDir}
		}
	case "dbeaver", "lazydocker":
		// 独立进程外拉起（不传任何密钥参数，严格进程隔离）
		args = []string{}
	default:
		if p := params["target"]; p != "" {
			args = []string{p}
		} else if workDir != "" {
			args = []string{workDir}
		}
	}

	if target.LaunchMode == "tui" {
		if err := launchInSystemTerminal(workDir, target.DetectedBin, args...); err != nil {
			retErr = fmt.Errorf("在系统终端启动 %s 失败: %w", target.Name, err)
			return retErr
		}
		m.tel.Audit(ctx, "调用插件动作", actionID, pluginID, "ok", nil)
		return nil
	}

	cmd := exec.Command(target.DetectedBin, args...)
	if workDir != "" {
		if st, err := os.Stat(workDir); err == nil && st.IsDir() {
			cmd.Dir = workDir
		}
	}
	if err := cmd.Start(); err != nil {
		retErr = fmt.Errorf("启动 %s 失败: %w", target.Name, err)
		return retErr
	}
	m.tel.Audit(ctx, "调用插件动作", actionID, pluginID, "ok", nil)
	return nil
}

// ActiveBinaryPath 供宿主模块查询某外部插件（如 lazydocker）当前已启用且可用的二进制路径。
func (m *Manager) ActiveBinaryPath(pluginID string) string {
	ov := m.Overview()
	for _, p := range ov.Plugins {
		if p.ID == pluginID && p.Enabled && p.DetectedBin != "" {
			return p.DetectedBin
		}
	}
	return ""
}

// LoadSandboxedPage 读取本地页面插件的静态资源并注入 _berth/bridge.js（参照 Magpie sandboxed page，不开任何 TCP 端口）。
func (m *Manager) LoadSandboxedPage(pluginID, theme string) (SandboxedPageBundle, error) {
	st := m.loadState()
	rec, ok := st.Installed[pluginID]
	if !ok || !rec.Enabled || rec.LocalDir == "" {
		return SandboxedPageBundle{}, safety.NewInvalidError("该插件未启用或不包含本地沙箱页面")
	}
	manifest, err := loadFolderManifest(rec.LocalDir)
	if err != nil || manifest.Page == nil {
		return SandboxedPageBundle{}, safety.NewInvalidError("插件未声明 page 视图")
	}
	if manifest.ID != pluginID {
		return SandboxedPageBundle{}, safety.NewBlockedError("plugin_id_mismatch", fmt.Sprintf("本地插件清单 ID (%s) 与已启用插件 (%s) 不一致", manifest.ID, pluginID))
	}
	cleanRel := filepath.Clean(filepath.FromSlash(manifest.Page.File))
	if strings.HasPrefix(cleanRel, "..") || filepath.IsAbs(cleanRel) {
		return SandboxedPageBundle{}, safety.NewBlockedError("plugin_path_escape", "拒绝访问插件目录以外的页面文件")
	}
	fullPage := filepath.Join(rec.LocalDir, cleanRel)
	rawHTML, err := os.ReadFile(fullPage)
	if err != nil {
		return SandboxedPageBundle{}, err
	}
	bridgeTag := buildBerthBridgeHead(pluginID, theme, manifest.Permissions)
	htmlStr := string(rawHTML)
	if idx := strings.Index(strings.ToLower(htmlStr), "<head>"); idx >= 0 {
		htmlStr = htmlStr[:idx+6] + bridgeTag + htmlStr[idx+6:]
	} else {
		htmlStr = bridgeTag + htmlStr
	}
	return SandboxedPageBundle{
		PluginID:    pluginID,
		Title:       manifest.Page.Title,
		HTML:        htmlStr,
		Permissions: manifest.Permissions,
	}, nil
}

func buildBerthBridgeHead(pluginID, theme string, perms []string) string {
	permJSON, _ := json.Marshal(perms)
	safeTheme := "light"
	if theme == "dark" {
		safeTheme = "dark"
	}
	themeVars := `:root{color-scheme:light;--color-canvas:#f4f5f7;--color-panel:#fcfcfd;--mat-inspector:#f7f8fa;--color-border:#e2e5ea;--color-text:#181a1f;--color-muted:#666b75;--color-accent:#2563eb;--color-accent-soft:rgba(37,99,235,0.09);--mat-on-accent:#fcfcfd;--color-ok:#1d8348;--color-ok-soft:rgba(29,131,72,0.11);--color-warn:#d97706;--color-warn-soft:rgba(217,119,6,0.10);--color-danger:#dc2626;--color-danger-soft:rgba(220,38,38,0.10);--mat-hover:rgba(24,26,31,0.045);--mat-sunken:#e9ecf0;--font-sans:"Segoe UI Variable Text","Segoe UI",-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;--font-mono:"Cascadia Mono","JetBrains Mono","SF Mono",Consolas,monospace;}`
	if safeTheme == "dark" {
		themeVars = `:root{color-scheme:dark;--color-canvas:#14161a;--color-panel:#1b1e24;--mat-inspector:#171a20;--color-border:rgba(255,255,255,0.08);--color-text:#eceef2;--color-muted:#8b909c;--color-accent:#5b8def;--color-accent-soft:rgba(91,141,239,0.12);--mat-on-accent:#f4f5f8;--color-ok:#34c77b;--color-ok-soft:rgba(52,199,123,0.12);--color-warn:#f59e0b;--color-warn-soft:rgba(245,158,11,0.11);--color-danger:#f2645a;--color-danger-soft:rgba(242,100,90,0.12);--mat-hover:rgba(255,255,255,0.05);--mat-sunken:#111317;--font-sans:"Segoe UI Variable Text","Segoe UI",-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;--font-mono:"Cascadia Mono","JetBrains Mono","SF Mono",Consolas,monospace;}`
	}
	return fmt.Sprintf(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-inline';">
<style>%s:where(html,body){margin:0;padding:11px;font-family:var(--font-sans);background:var(--color-canvas);color:var(--color-text);font-size:13px;box-sizing:border-box;}*,*::before,*::after{box-sizing:border-box;}</style>
<script>
window.berth = Object.freeze({
  pluginId: %q,
  theme: %q,
  permissions: %s,
  ready: Promise.resolve({ dark: %t }),
  read: function(scope, params) {
    return new Promise(function(resolve, reject) {
      var reqId = Math.random().toString(36).slice(2);
      function onMsg(ev) {
        if (!ev.data || ev.data.berthReply !== reqId) return;
        window.removeEventListener("message", onMsg);
        if (ev.data.error) reject(new Error(ev.data.error));
        else resolve(ev.data.result);
      }
      window.addEventListener("message", onMsg);
      parent.postMessage({ berthPluginRead: scope, pluginId: %q, reqId: reqId, params: params || {} }, "*");
    });
  },
  invoke: function(method, params, options) {
    var reqId = (options && options.requestId) || ("sc-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8));
    var p = new Promise(function(resolve, reject) {
      function onMsg(ev) {
        if (!ev.data || ev.data.berthInvokeReply !== reqId) return;
        window.removeEventListener("message", onMsg);
        if (ev.data.error) reject(new Error(ev.data.error));
        else resolve(ev.data.result);
      }
      window.addEventListener("message", onMsg);
      parent.postMessage({ berthPluginInvoke: method, pluginId: %q, reqId: reqId, params: params || {} }, "*");
    });
    p.requestId = reqId;
    return p;
  },
  cancel: function(reqId) {
    return new Promise(function(resolve, reject) {
      var replyId = "cancel-" + Math.random().toString(36).slice(2);
      function onMsg(ev) {
        if (!ev.data || ev.data.berthCancelReply !== replyId) return;
        window.removeEventListener("message", onMsg);
        if (ev.data.error) reject(new Error(ev.data.error));
        else resolve(true);
      }
      window.addEventListener("message", onMsg);
      parent.postMessage({ berthPluginCancel: reqId, pluginId: %q, replyId: replyId }, "*");
    });
  },
  copyText: function(text) {
    return new Promise(function(resolve, reject) {
      var replyId = "copy-" + Math.random().toString(36).slice(2);
      function onMsg(ev) {
        if (!ev.data || ev.data.berthCopyReply !== replyId) return;
        window.removeEventListener("message", onMsg);
        if (ev.data.error) reject(new Error(ev.data.error));
        else resolve(true);
      }
      window.addEventListener("message", onMsg);
      parent.postMessage({ berthPluginCopyText: String(text == null ? "" : text), pluginId: %q, replyId: replyId }, "*");
    });
  },
  onEvent: function(handler) {
    if (typeof handler !== "function") return function() {};
    function onMsg(ev) {
      if (!ev.data || !ev.data.berthSidecarEvent) return;
      handler(ev.data.berthSidecarEvent);
    }
    window.addEventListener("message", onMsg);
    return function() { window.removeEventListener("message", onMsg); };
  }
});
window.addEventListener("message", function(ev) {
  if (!ev.data || !ev.data.berthThemeTokens || typeof ev.data.berthThemeTokens !== "object") return;
  if (ev.data.theme === "light" || ev.data.theme === "dark") {
    document.documentElement.style.colorScheme = ev.data.theme;
  }
  var tokens = ev.data.berthThemeTokens;
  var rootStyle = document.documentElement.style;
  for (var key in tokens) {
    if (!Object.prototype.hasOwnProperty.call(tokens, key)) continue;
    if (typeof key !== "string" || key.indexOf("--") !== 0) continue;
    var val = tokens[key];
    if (typeof val !== "string" || val.length > 256 || /[;{}]/.test(val)) continue;
    rootStyle.setProperty(key, val);
  }
});
</script>`, themeVars, pluginID, safeTheme, string(permJSON), safeTheme == "dark", pluginID, pluginID, pluginID, pluginID)
}

func loadFolderManifest(dir string) (CatalogEntry, error) {
	if raw, err := os.ReadFile(filepath.Join(dir, "berth-plugin.json")); err == nil {
		var entry CatalogEntry
		if err := json.Unmarshal(raw, &entry); err != nil || entry.ID == "" {
			return CatalogEntry{}, safety.NewInvalidError("berth-plugin.json 格式无效或缺少 id")
		}
		if entry.Name == "" {
			entry.Name = entry.ID
		}
		return entry, nil
	}
	rawPkg, err := os.ReadFile(filepath.Join(dir, "package.json"))
	if err != nil {
		return CatalogEntry{}, safety.NewInvalidError("插件目录缺少 berth-plugin.json 或 package.json")
	}
	var pkg struct {
		Name        string `json:"name"`
		Version     string `json:"version"`
		Description string `json:"description"`
		License     string `json:"license"`
		Berth       struct {
			ID          string       `json:"id"`
			Title       string       `json:"title"`
			Category    string       `json:"category"`
			Permissions []string     `json:"permissions"`
			Page        *PageSpec    `json:"page"`
			Sidecar     *SidecarSpec `json:"sidecar"`
			Actions     []ActionSpec `json:"actions"`
			Tools       []ToolSpec   `json:"tools"`
		} `json:"berth"`
	}
	if err := json.Unmarshal(rawPkg, &pkg); err != nil {
		return CatalogEntry{}, safety.NewInvalidError("解析 package.json 失败: " + err.Error())
	}
	id := pkg.Berth.ID
	if id == "" {
		id = strings.TrimPrefix(pkg.Name, "@berth-community/")
	}
	if id == "" {
		return CatalogEntry{}, safety.NewInvalidError("package.json 缺少插件名称")
	}
	title := pkg.Berth.Title
	if title == "" {
		title = id
	}
	cat := pkg.Berth.Category
	if cat == "" {
		cat = "page"
	}
	return CatalogEntry{
		ID:          id,
		Name:        title,
		Publisher:   "local",
		Summary:     pkg.Description,
		Category:    cat,
		License:     pkg.License,
		Version:     pkg.Version,
		Permissions: pkg.Berth.Permissions,
		Page:        pkg.Berth.Page,
		Sidecar:     pkg.Berth.Sidecar,
		Actions:     pkg.Berth.Actions,
		Tools:       pkg.Berth.Tools,
	}, nil
}

func launchInSystemTerminal(workDir, bin string, args ...string) error {
	switch runtime.GOOS {
	case "windows":
		if wt, err := exec.LookPath("wt.exe"); err == nil && wt != "" {
			wtArgs := []string{}
			if workDir != "" {
				wtArgs = append(wtArgs, "-d", workDir)
			}
			wtArgs = append(wtArgs, bin)
			wtArgs = append(wtArgs, args...)
			return exec.Command(wt, wtArgs...).Start()
		}
		quotedArgs := make([]string, 0, len(args))
		for _, a := range args {
			quotedArgs = append(quotedArgs, "'"+strings.ReplaceAll(a, "'", "''")+"'")
		}
		psCmd := fmt.Sprintf("& '%s' %s", strings.ReplaceAll(bin, "'", "''"), strings.Join(quotedArgs, " "))
		if workDir != "" {
			psCmd = fmt.Sprintf("Set-Location -LiteralPath '%s'; %s", strings.ReplaceAll(workDir, "'", "''"), psCmd)
		}
		return exec.Command("cmd.exe", "/c", "start", "", "powershell.exe", "-NoProfile", "-Command", psCmd).Start()
	case "darwin":
		parts := []string{shellQuotePOSIX(bin)}
		for _, a := range args {
			parts = append(parts, shellQuotePOSIX(a))
		}
		shLine := strings.Join(parts, " ")
		if workDir != "" {
			shLine = "cd " + shellQuotePOSIX(workDir) + " && " + shLine
		}
		return openMacTerminalScript(shLine)
	default:
		cmd := exec.Command(bin, args...)
		if workDir != "" {
			cmd.Dir = workDir
		}
		return cmd.Start()
	}
}

func launchTerminalShellPipeline(workDir, pipeline string) error {
	switch runtime.GOOS {
	case "windows":
		psCmd := pipeline
		if workDir != "" {
			psCmd = fmt.Sprintf("Set-Location -LiteralPath '%s'; %s", strings.ReplaceAll(workDir, "'", "''"), pipeline)
		}
		if wt, err := exec.LookPath("wt.exe"); err == nil && wt != "" {
			wtArgs := []string{}
			if workDir != "" {
				wtArgs = append(wtArgs, "-d", workDir)
			}
			wtArgs = append(wtArgs, "powershell.exe", "-NoProfile", "-Command", psCmd)
			return exec.Command(wt, wtArgs...).Start()
		}
		return exec.Command("cmd.exe", "/c", "start", "", "powershell.exe", "-NoProfile", "-Command", psCmd).Start()
	case "darwin":
		shLine := pipeline
		if workDir != "" {
			shLine = "cd " + shellQuotePOSIX(workDir) + " && " + shLine
		}
		return openMacTerminalScript(shLine)
	default:
		return safety.NewInvalidError("当前系统暂不支持终端管道预览")
	}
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

func shellQuotePOSIX(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

func archPreferredSuffixes(assetSuffix string) []string {
	low := strings.ToLower(assetSuffix)
	var out []string
	add := func(s string) {
		if s == "" {
			return
		}
		for _, existing := range out {
			if existing == s {
				return
			}
		}
		out = append(out, s)
	}
	switch runtime.GOARCH {
	case "amd64":
		if strings.Contains(low, "arm64") {
			add(strings.ReplaceAll(low, "arm64", "x86_64"))
			add(strings.ReplaceAll(low, "arm64", "amd64"))
			add(strings.ReplaceAll(low, "arm64", "x64"))
		}
		if strings.Contains(low, "aarch64") {
			add(strings.ReplaceAll(low, "aarch64", "x86_64"))
			add(strings.ReplaceAll(low, "aarch64", "amd64"))
		}
	case "arm64":
		if strings.Contains(low, "x86_64") {
			add(strings.ReplaceAll(low, "x86_64", "arm64"))
			add(strings.ReplaceAll(low, "x86_64", "aarch64"))
		}
		if strings.Contains(low, "x64") {
			add(strings.ReplaceAll(low, "x64", "arm64"))
		}
	}
	add(low)
	return out
}

func (m *Manager) downloadGitHubPortableArchive(ctx context.Context, repo, assetSuffix, pluginID, exeName string, useMirror bool) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()

	apiURL := fmt.Sprintf("https://api.github.com/repos/%s/releases/latest", repo)
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, apiURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("请求 GitHub Release 失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("读取 %s 最新发行版返回 HTTP %d", repo, resp.StatusCode)
	}
	var rel struct {
		Assets []struct {
			Name               string `json:"name"`
			BrowserDownloadURL string `json:"browser_download_url"`
		} `json:"assets"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2*1024*1024)).Decode(&rel); err != nil {
		return "", err
	}
	var archiveURL, archiveName, sumsURL string
	for _, a := range rel.Assets {
		lowName := strings.ToLower(a.Name)
		if lowName == "sha256sums" || lowName == "sha256sums.txt" || lowName == "checksums.txt" {
			sumsURL = a.BrowserDownloadURL
		}
	}
	for _, wantSuffix := range archPreferredSuffixes(assetSuffix) {
		for _, a := range rel.Assets {
			if strings.HasSuffix(strings.ToLower(a.Name), wantSuffix) {
				archiveURL = a.BrowserDownloadURL
				archiveName = a.Name
				break
			}
		}
		if archiveURL != "" {
			break
		}
	}
	if archiveURL == "" {
		return "", safety.NewInvalidError("上游最新 Release 中未找到便携包 " + assetSuffix)
	}

	expectedSHA := ""
	if sumsURL != "" {
		if rawSums, _, sErr := fetchWithMirrorFallback(cctx, sumsURL, useMirror, 256*1024); sErr == nil {
			for _, line := range strings.Split(string(rawSums), "\n") {
				fields := strings.Fields(strings.TrimSpace(line))
				if len(fields) >= 2 && strings.TrimPrefix(fields[1], "*") == archiveName {
					expectedSHA = strings.ToLower(fields[0])
					break
				}
			}
		}
	}

	archiveBytes, status, err := fetchWithMirrorFallback(cctx, archiveURL, useMirror, 120*1024*1024)
	if err != nil {
		if status != 0 {
			return "", fmt.Errorf("下载便携包返回 HTTP %d", status)
		}
		return "", err
	}
	if expectedSHA != "" {
		sum := sha256.Sum256(archiveBytes)
		if hex.EncodeToString(sum[:]) != expectedSHA {
			return "", safety.NewBlockedError("sha256_mismatch", "下载便携包 SHA256 校验未通过，已拒绝安装")
		}
	}

	destDir := filepath.Join(m.pluginsRoot(), pluginID)
	_ = os.MkdirAll(destDir, 0o755)
	lowArch := strings.ToLower(archiveName)
	var foundExe string
	if strings.HasSuffix(lowArch, ".tar.gz") || strings.HasSuffix(lowArch, ".tgz") {
		gzr, gErr := gzip.NewReader(bytes.NewReader(archiveBytes))
		if gErr != nil {
			return "", gErr
		}
		defer gzr.Close()
		tr := tar.NewReader(gzr)
		for {
			hdr, tErr := tr.Next()
			if tErr == io.EOF {
				break
			}
			if tErr != nil {
				return "", tErr
			}
			clean := filepath.Clean(filepath.FromSlash(hdr.Name))
			if strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
				continue
			}
			outPath := filepath.Join(destDir, clean)
			if hdr.Typeflag == tar.TypeDir {
				_ = os.MkdirAll(outPath, 0o755)
				continue
			}
			if hdr.Typeflag != tar.TypeReg {
				continue
			}
			_ = os.MkdirAll(filepath.Dir(outPath), 0o755)
			data, _ := io.ReadAll(io.LimitReader(tr, 120*1024*1024))
			_ = safety.WriteFileAtomic(outPath, data, 0o755)
			if strings.EqualFold(filepath.Base(outPath), exeName) {
				foundExe = outPath
			}
		}
	} else {
		zr, zErr := zip.NewReader(bytes.NewReader(archiveBytes), int64(len(archiveBytes)))
		if zErr != nil {
			return "", zErr
		}
		for _, f := range zr.File {
			clean := filepath.Clean(filepath.FromSlash(f.Name))
			if strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
				continue
			}
			outPath := filepath.Join(destDir, clean)
			if f.FileInfo().IsDir() {
				_ = os.MkdirAll(outPath, 0o755)
				continue
			}
			_ = os.MkdirAll(filepath.Dir(outPath), 0o755)
			rc, oErr := f.Open()
			if oErr != nil {
				continue
			}
			data, _ := io.ReadAll(io.LimitReader(rc, 120*1024*1024))
			_ = rc.Close()
			_ = safety.WriteFileAtomic(outPath, data, 0o755)
			if strings.EqualFold(filepath.Base(outPath), exeName) {
				foundExe = outPath
			}
		}
	}
	if foundExe == "" {
		return "", safety.NewInvalidError("便携包解压完成但未找到 " + exeName)
	}
	return foundExe, nil
}

func expandPath(raw string) string {
	p := strings.TrimSpace(raw)
	if strings.HasPrefix(p, "~/") || p == "~" {
		if home, err := os.UserHomeDir(); err == nil {
			p = filepath.Join(home, strings.TrimPrefix(p, "~"))
		}
	}
	// 转换 Windows %VAR% 为 ${VAR}
	for {
		start := strings.IndexByte(p, '%')
		if start < 0 {
			break
		}
		end := strings.IndexByte(p[start+1:], '%')
		if end <= 0 {
			break
		}
		varName := p[start+1 : start+1+end]
		p = p[:start] + os.Getenv(varName) + p[start+2+end:]
	}
	return os.ExpandEnv(p)
}

func SortedTools(ov MarketOverview) []string {
	var out []string
	for _, p := range ov.Plugins {
		if !p.Enabled {
			continue
		}
		for _, t := range p.Tools {
			out = append(out, p.ID+"."+t.Name)
		}
	}
	sort.Strings(out)
	return out
}
