package config

import (
	"berth/internal/monitor"

	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"

	"berth/builtin"
	"berth/internal/safety"
	"berth/internal/telemetry"

	"github.com/fsnotify/fsnotify"
	"github.com/invopop/jsonschema"
	toml "github.com/pelletier/go-toml/v2"
)

var (
	allowedSoftwareActions = map[string]bool{
		"docker-stop":  true,
		"wsl-shutdown": true,
		"process-stop": true,
	}
	allowedCleanTools = map[string]bool{
		"":       true,
		"go":     true,
		"uv":     true,
		"pip":    true,
		"npm":    true,
		"pnpm":   true,
		"yarn":   true,
		"bun":    true,
		"cargo":  true,
		"gradle": true,
		"nuget":  true,
	}
	allowedBoundRoles = map[string]bool{
		"preview":  true,
		"service":  true,
		"database": true,
		"infra":    true,
	}
	slugSanitizer = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)
)

type Store struct {
	dataDir string
	tel     *telemetry.Manager

	writeMu     sync.Mutex
	reloadMu    sync.Mutex
	mu          sync.RWMutex
	active      *Snapshot
	diagnostics []ConfigDiagnostic
	watcher     *fsnotify.Watcher
	stopCh      chan struct{}
	onReload    func(*Snapshot, []ConfigDiagnostic)
}

func NewStore(dataDir string, tel *telemetry.Manager) (*Store, error) {
	s := &Store{
		dataDir: dataDir,
		tel:     tel,
		stopCh:  make(chan struct{}),
	}
	snap, diags := s.loadAll(context.Background())
	if snap == nil {
		return nil, safety.NewInvalidError(formatDiagnostics(diags))
	}
	s.active = snap
	s.diagnostics = diags
	return s, nil
}

func (s *Store) SetReloadCallback(fn func(*Snapshot, []ConfigDiagnostic)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onReload = fn
}

func (s *Store) Snapshot() (*Snapshot, []ConfigDiagnostic) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	diags := append([]ConfigDiagnostic(nil), s.diagnostics...)
	return s.active, diags
}

func (s *Store) Reload(ctx context.Context) (*Snapshot, []ConfigDiagnostic, error) {
	ctx, span := s.tel.StartFlow(ctx, "加载配置")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	s.reloadMu.Lock()
	defer s.reloadMu.Unlock()

	snap, diags := s.loadAll(ctx)
	s.mu.Lock()
	if len(diags) == 0 && snap != nil {
		s.active = snap
		s.diagnostics = nil
	} else {
		if s.active == nil && snap != nil {
			s.active = snap
		}
		s.diagnostics = diags
		retErr = safety.NewInvalidError(formatDiagnostics(diags))
	}
	cur := s.active
	cb := s.onReload
	s.mu.Unlock()
	if cb != nil {
		cb(cur, diags)
	}
	return cur, diags, retErr
}

func (s *Store) StartWatching() error {
	dirs := []string{
		filepath.Join(s.dataDir, "sync"),
		filepath.Join(s.dataDir, "user"),
		filepath.Join(s.dataDir, "projects"),
		filepath.Join(s.dataDir, "managed"),
		filepath.Join(s.dataDir, "managed", "projects"),
		filepath.Join(s.dataDir, "local"),
		filepath.Join(s.dataDir, "local", "projects"),
	}
	for _, d := range dirs {
		_ = os.MkdirAll(d, 0o700)
	}
	w, err := fsnotify.NewWatcher()
	if err != nil {
		return err
	}
	for _, d := range dirs {
		_ = w.Add(d)
	}
	for _, root := range projectExtensionLayers(s.dataDir) {
		watchProjectExtensions(w, root.dir)
	}
	s.mu.Lock()
	s.watcher = w
	s.mu.Unlock()

	go func() {
		for {
			select {
			case <-s.stopCh:
				return
			case ev, ok := <-w.Events:
				if !ok {
					return
				}
				if s.projectExtensionEvent(w, ev) || strings.HasSuffix(strings.ToLower(ev.Name), ".toml") {
					_, _, _ = s.Reload(context.Background())
				}
			case _, ok := <-w.Errors:
				if !ok {
					return
				}
			}
		}
	}()
	return nil
}

func (s *Store) Close() error {
	select {
	case <-s.stopCh:
	default:
		close(s.stopCh)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.watcher != nil {
		return s.watcher.Close()
	}
	return nil
}

func (s *Store) Check(ctx context.Context) ([]ConfigDiagnostic, error) {
	_, diags := s.loadAll(ctx)
	if len(diags) > 0 {
		return diags, safety.NewInvalidError(formatDiagnostics(diags))
	}
	return nil, nil
}

func ProjectIDFor(remoteURL, localPath string) string {
	norm := NormalizeGitRemote(remoteURL)
	if norm != "" {
		slug := slugSanitizer.ReplaceAllString(strings.TrimPrefix(strings.TrimPrefix(norm, "https://"), "http://"), "-")
		slug = strings.Trim(slug, "-")
		if len(slug) > 64 {
			sum := sha256.Sum256([]byte(norm))
			slug = slug[:48] + "-" + hex.EncodeToString(sum[:6])
		}
		return strings.ToLower(slug)
	}
	clean := filepath.Clean(localPath)
	if runtime.GOOS == "windows" {
		clean = strings.ToLower(clean)
	}
	base := slugSanitizer.ReplaceAllString(filepath.Base(clean), "-")
	sum := sha256.Sum256([]byte(clean))
	return strings.ToLower(base + "-" + hex.EncodeToString(sum[:4]))
}

func NormalizeGitRemote(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	raw = strings.TrimSuffix(raw, ".git")
	if strings.HasPrefix(raw, "git@") {
		raw = strings.TrimPrefix(raw, "git@")
		raw = strings.Replace(raw, ":", "/", 1)
		raw = "https://" + raw
	}
	return strings.TrimRight(raw, "/")
}

func (s *Store) ImportRules(ctx context.Context, targetLayer LayerName, filename string, rawTOML []byte, tok safety.ConfirmToken) (string, error) {
	ctx, span := s.tel.StartFlow(ctx, "导入规则")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "导入 TOML 规则"); err != nil {
		retErr = err
		return "", err
	}
	if targetLayer != LayerUser && targetLayer != LayerManaged && targetLayer != LayerLocal && targetLayer != LayerSync {
		retErr = safety.NewInvalidError("规则只能导入到 user、managed、local 或 sync 层")
		return "", retErr
	}
	filename = filepath.Base(filename)
	if !strings.EqualFold(filepath.Ext(filename), ".toml") {
		filename += ".toml"
	}
	if isModuleConfig(targetLayer, filename) {
		retErr = safety.NewInvalidError(fmt.Sprintf("managed/%s 由对应模块管理，请使用该模块的配置入口", filename))
		return "", retErr
	}
	var parsed RulesFile
	if diags := decodeRulesTOML(targetLayer, filename, rawTOML, &parsed); len(diags) > 0 {
		retErr = safety.NewInvalidError(formatDiagnostics(diags))
		return "", retErr
	}
	dst := filepath.Join(s.dataDir, string(targetLayer), filename)
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		retErr = err
		return "", err
	}
	defer lock.Release()
	if err := s.validateCandidateBytes(dst, rawTOML); err != nil {
		retErr = err
		return "", err
	}
	_, err = safety.RunJournaledLocked(ctx, s.dataDir, "导入规则", telemetry.TraceIDFromContext(ctx), buildFileWriteSteps("config_file", dst, rawTOML))
	if err != nil {
		retErr = err
		return "", err
	}
	_, _, retErr = s.Reload(ctx)
	return dst, retErr
}

func (s *Store) ImportProject(ctx context.Context, targetLayer LayerName, rawTOML []byte, tok safety.ConfirmToken) (ProjectFile, string, error) {
	ctx, span := s.tel.StartFlow(ctx, "导入项目")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "导入项目配置"); err != nil {
		retErr = err
		return ProjectFile{}, "", err
	}
	var pf ProjectFile
	if diags := decodeProjectTOML(targetLayer, "import.toml", rawTOML, &pf); len(diags) > 0 {
		retErr = safety.NewInvalidError(formatDiagnostics(diags))
		return ProjectFile{}, "", retErr
	}
	if pf.ID == "" {
		pf.ID = ProjectIDFor(pf.RemoteURL, pf.LocalPath)
	}
	var dst string
	switch targetLayer {
	case LayerManaged:
		dst = filepath.Join(s.dataDir, "managed", "projects", pf.ID+".toml")
	case LayerSync:
		dst = filepath.Join(s.dataDir, "sync", "projects", pf.ID+".toml")
	case LayerLocal:
		dst = filepath.Join(s.dataDir, "local", "projects", pf.ID+".toml")
	default:
		dst = filepath.Join(s.dataDir, "projects", pf.ID+".toml")
	}
	var overlay managedProjectOverlay
	if err := toml.Unmarshal(rawTOML, &overlay); err != nil {
		retErr = err
		return ProjectFile{}, "", err
	}
	overlay.Schema = 1
	overlay.ID = pf.ID
	encoded, err := toml.Marshal(overlay)
	if err != nil {
		retErr = err
		return ProjectFile{}, "", err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		retErr = err
		return ProjectFile{}, "", err
	}
	defer lock.Release()
	if err := s.validateCandidateBytes(dst, encoded); err != nil {
		retErr = err
		return ProjectFile{}, "", err
	}
	_, err = safety.RunJournaledLocked(ctx, s.dataDir, "导入项目", telemetry.TraceIDFromContext(ctx), buildFileWriteSteps("config_file", dst, encoded))
	if err != nil {
		retErr = err
		return ProjectFile{}, "", err
	}
	_, _, retErr = s.Reload(ctx)
	return pf, dst, retErr
}

func EffectiveScanRoots(snap *Snapshot) []string {
	if snap == nil {
		return []string{}
	}
	if runtime.GOOS == "windows" {
		return append([]string(nil), snap.Workspace.ScanRootsWindows...)
	}
	return append([]string(nil), snap.Workspace.ScanRootsDarwin...)
}

func normalizeRootCompare(p string) string {
	c := filepath.Clean(strings.TrimSpace(p))
	if runtime.GOOS == "windows" {
		return strings.ToLower(c)
	}
	return c
}

func (s *Store) UpdateScanRoots(ctx context.Context, addRoot, removeRoot string, tok safety.ConfirmToken) ([]string, error) {
	ctx, span := s.tel.StartFlow(ctx, "更新扫描目录")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "更新常驻扫描工作区目录"); err != nil {
		retErr = err
		return nil, err
	}
	snap, _ := s.Snapshot()
	cur := EffectiveScanRoots(snap)

	if strings.TrimSpace(addRoot) != "" {
		abs, err := filepath.Abs(strings.TrimSpace(addRoot))
		if err != nil {
			retErr = safety.NewInvalidError(err.Error())
			return nil, retErr
		}
		st, err := os.Stat(abs)
		if err != nil || !st.IsDir() {
			retErr = safety.NewInvalidError("要添加的扫描目录不存在: " + abs)
			return nil, retErr
		}
		exists := false
		for _, r := range cur {
			if normalizeRootCompare(r) == normalizeRootCompare(abs) {
				exists = true
				break
			}
		}
		if !exists {
			cur = append(cur, abs)
		}
	}

	if strings.TrimSpace(removeRoot) != "" {
		remKey := normalizeRootCompare(removeRoot)
		if absRem, err := filepath.Abs(strings.TrimSpace(removeRoot)); err == nil {
			remKey = normalizeRootCompare(absRem)
		}
		filtered := make([]string, 0, len(cur))
		for _, r := range cur {
			if normalizeRootCompare(r) != remKey && normalizeRootCompare(os.ExpandEnv(r)) != remKey {
				filtered = append(filtered, r)
			}
		}
		cur = filtered
	}

	dst := filepath.Join(s.dataDir, string(LayerManaged), "workspace.toml")
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		retErr = err
		return nil, err
	}
	defer lock.Release()

	type managedWorkspaceDoc struct {
		Schema    int                     `toml:"schema"`
		Workspace managedWorkspaceOverlay `toml:"workspace"`
	}
	doc := managedWorkspaceDoc{Schema: 1}
	if prevRaw, err := os.ReadFile(dst); err == nil {
		_ = toml.Unmarshal(prevRaw, &doc)
		doc.Schema = 1
	}
	cleanRoots := cur
	if cleanRoots == nil {
		cleanRoots = []string{}
	}
	if runtime.GOOS == "windows" {
		doc.Workspace.ScanRootsWindows = &cleanRoots
	} else {
		doc.Workspace.ScanRootsDarwin = &cleanRoots
	}
	encoded, err := toml.Marshal(doc)
	if err != nil {
		retErr = err
		return nil, err
	}
	if err := s.validateCandidateManagedBytes("workspace.toml", encoded); err != nil {
		retErr = err
		return nil, err
	}
	if _, err := safety.RunJournaledLocked(ctx, s.dataDir, "更新扫描目录", telemetry.TraceIDFromContext(ctx), buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		retErr = err
		return nil, err
	}
	updatedSnap, _, rErr := s.Reload(ctx)
	retErr = rErr
	return EffectiveScanRoots(updatedSnap), retErr
}

func validateMonitorThresholds(t monitor.Thresholds) error {
	pctFields := []struct {
		name string
		val  float64
	}{
		{"CPU 告警阈值", t.CPUWarnPct},
		{"CPU 危险阈值", t.CPUDangerPct},
		{"内存告警阈值", t.MemWarnPct},
		{"内存危险阈值", t.MemDangerPct},
		{"GPU 告警阈值", t.GPUWarnPct},
		{"电池低电量提醒", t.BatteryWarnPct},
		{"电池极低电量告警", t.BatteryDangerPct},
		{"自占 CPU 上限", t.SelfCPUMaxPct},
	}
	for _, f := range pctFields {
		if !(f.val >= 0 && f.val <= 100) {
			return safety.NewInvalidError(fmt.Sprintf("%s 必须在 0 到 100 之间", f.name))
		}
	}
	for _, f := range []struct {
		name string
		val  float64
	}{
		{"温度告警阈值", t.TempWarnC},
		{"温度危险阈值", t.TempDangerC},
	} {
		if !(f.val >= 0 && f.val <= 130) {
			return safety.NewInvalidError(fmt.Sprintf("%s 必须在 0 到 130°C 之间", f.name))
		}
	}
	if t.CPUWarnPct > 0 && t.CPUDangerPct > 0 && t.CPUWarnPct > t.CPUDangerPct {
		return safety.NewInvalidError("CPU 告警阈值不能高于危险阈值")
	}
	if t.MemWarnPct > 0 && t.MemDangerPct > 0 && t.MemWarnPct > t.MemDangerPct {
		return safety.NewInvalidError("内存告警阈值不能高于危险阈值")
	}
	if t.TempWarnC > 0 && t.TempDangerC > 0 && t.TempWarnC > t.TempDangerC {
		return safety.NewInvalidError("温度告警阈值不能高于危险阈值")
	}
	if t.BatteryDangerPct > 0 && t.BatteryWarnPct > 0 && t.BatteryDangerPct > t.BatteryWarnPct {
		return safety.NewInvalidError("电池极低电量告警不能高于低电量提醒")
	}
	return nil
}

// SaveMonitorThresholds persists monitor alert thresholds to managed/monitor.toml via the journaled writer.
func (s *Store) SaveMonitorThresholds(ctx context.Context, next monitor.Thresholds, tok safety.ConfirmToken) (monitor.Thresholds, error) {
	ctx, span := s.tel.StartFlow(ctx, "更新设备监视告警阈值")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "更新设备监视告警阈值"); err != nil {
		retErr = err
		return monitor.Thresholds{}, err
	}
	if err := validateMonitorThresholds(next); err != nil {
		retErr = err
		return monitor.Thresholds{}, err
	}
	type managedMonitorDoc struct {
		Schema  int                `toml:"schema"`
		Monitor monitor.Thresholds `toml:"monitor"`
	}
	doc := managedMonitorDoc{Schema: 1, Monitor: next}
	encoded, err := toml.Marshal(doc)
	if err != nil {
		retErr = err
		return monitor.Thresholds{}, err
	}
	dst := filepath.Join(s.dataDir, string(LayerManaged), "monitor.toml")
	if _, err := safety.RunJournaled(ctx, s.dataDir, "更新设备监视告警阈值", telemetry.TraceIDFromContext(ctx), tok, buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		retErr = err
		return monitor.Thresholds{}, err
	}
	updatedSnap, _, rErr := s.Reload(ctx)
	retErr = rErr
	merged := monitor.DefaultThresholds()
	if updatedSnap != nil {
		merged = merged.Merge(updatedSnap.Monitor)
	} else {
		merged = merged.Merge(next)
	}
	return merged, retErr
}

func ExportJSONSchema(kind string) ([]byte, error) {
	r := &jsonschema.Reflector{DoNotReference: true}
	var schema any
	switch kind {
	case "project":
		schema = r.Reflect(&ProjectFile{})
	case "rules", "":
		schema = r.Reflect(&RulesFile{})
	default:
		return nil, safety.NewInvalidError("未知 schema 类型（可选 rules 或 project）")
	}
	return json.MarshalIndent(schema, "", "  ")
}

type fileWritePayload struct {
	DataDir    string `json:"data_dir,omitempty"`
	Path       string `json:"path"`
	Existed    bool   `json:"existed"`
	Before     []byte `json:"before,omitempty"`
	PostSHA256 string `json:"post_sha256,omitempty"`
}

func inferDataDirFromConfigPath(filePath string) string {
	clean := filepath.Clean(strings.TrimSpace(filePath))
	if clean == "" || clean == "." {
		return ""
	}
	dir := filepath.Dir(clean)
	for cur := dir; ; {
		base := strings.ToLower(filepath.Base(cur))
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		if base == string(LayerManaged) || base == string(LayerLocal) || base == string(LayerUser) || base == string(LayerSync) {
			return parent
		}
		if base == "projects" {
			grandBase := strings.ToLower(filepath.Base(parent))
			if grandBase != string(LayerManaged) && grandBase != string(LayerLocal) && grandBase != string(LayerUser) && grandBase != string(LayerSync) {
				return parent
			}
		}
		cur = parent
	}
	return ""
}

func init() {
	safety.RegisterReplayer("config_file", func(_ context.Context, raw json.RawMessage) error {
		var p fileWritePayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		if p.PostSHA256 != "" {
			curRaw, err := os.ReadFile(p.Path)
			if err != nil {
				if os.IsNotExist(err) {
					return safety.NewBlockedError("config_diverged", "配置文件已被后续操作修改，无法安全回滚旧快照")
				}
				return err
			}
			sum := sha256.Sum256(curRaw)
			if !strings.EqualFold(hex.EncodeToString(sum[:]), p.PostSHA256) {
				return safety.NewBlockedError("config_diverged", "配置文件已被后续操作修改，无法安全回滚旧快照")
			}
		}
		dataDir := strings.TrimSpace(p.DataDir)
		if dataDir == "" {
			dataDir = inferDataDirFromConfigPath(p.Path)
		}
		if !p.Existed {
			if dataDir != "" {
				if vErr := (&Store{dataDir: dataDir}).validateCandidateBytes(p.Path, nil); vErr != nil {
					return safety.NewBlockedError("config_diverged", fmt.Sprintf("回滚后叠加配置无效，已拦截回滚: %v", vErr))
				}
			}
			if err := os.Remove(p.Path); err != nil && !os.IsNotExist(err) {
				return err
			}
			return nil
		}
		if dataDir != "" {
			if vErr := (&Store{dataDir: dataDir}).validateCandidateBytes(p.Path, p.Before); vErr != nil {
				return safety.NewBlockedError("config_diverged", fmt.Sprintf("回滚后叠加配置无效，已拦截回滚: %v", vErr))
			}
		}
		return safety.WriteFileAtomic(p.Path, p.Before, 0o600)
	})
}

func buildFileWriteSteps(kind, dst string, next []byte) []safety.TxStep {
	prev, err := os.ReadFile(dst)
	existed := err == nil
	sum := sha256.Sum256(next)
	payload := fileWritePayload{
		DataDir:    inferDataDirFromConfigPath(dst),
		Path:       dst,
		Existed:    existed,
		Before:     prev,
		PostSHA256: hex.EncodeToString(sum[:]),
	}
	return []safety.TxStep{
		{
			Kind:    kind,
			Target:  dst,
			Summary: "写入配置文件 " + filepath.Base(dst),
			Payload: payload,
			Apply: func(context.Context) error {
				return safety.WriteFileAtomic(dst, next, 0o600)
			},
			Rollback: func(context.Context) error {
				if !existed {
					if rErr := os.Remove(dst); rErr != nil && !os.IsNotExist(rErr) {
						return rErr
					}
					return nil
				}
				return safety.WriteFileAtomic(dst, prev, 0o600)
			},
		},
	}
}

type managedProjectGateOverlay struct {
	PreviewURL             string               `toml:"preview_url,omitempty"`
	FixedPorts             []int                `toml:"fixed_ports,omitempty"`
	DisallowPortDrift      *bool                `toml:"disallow_port_drift,omitempty"`
	DisallowDuplicateInfra *bool                `toml:"disallow_duplicate_infra,omitempty"`
	WatchBuildPaths        []string             `toml:"watch_build_paths,omitempty"`
	BoundContainers        []BoundContainerSpec `toml:"bound_containers,omitempty"`
}

type managedProjectOverlay struct {
	Schema       int                         `toml:"schema"`
	ID           string                      `toml:"id"`
	Name         string                      `toml:"name"`
	RemoteURL    string                      `toml:"remote_url,omitempty"`
	LocalPath    string                      `toml:"local_path,omitempty"`
	Kind         string                      `toml:"kind,omitempty"`
	Logo         *string                     `toml:"logo,omitempty"`
	LogoDeclined *bool                       `toml:"logo_declined,omitempty"`
	Starred      *bool                       `toml:"starred,omitempty"`
	Archived     *bool                       `toml:"archived,omitempty"`
	ToolVersions map[string]string           `toml:"tool_versions,omitempty"`
	Services     map[string]ServiceSpecPatch `toml:"services,omitempty"`
	Gate         *managedProjectGateOverlay  `toml:"gate,omitempty"`
	Worktree     *ProjectWorktreeSpec        `toml:"worktree,omitempty"`
}

type managedWorkspaceOverlay struct {
	ScanRootsWindows           *[]string `toml:"scan_roots_windows,omitempty"`
	ScanRootsDarwin            *[]string `toml:"scan_roots_darwin,omitempty"`
	HotRootWindows             string    `toml:"hot_root_windows,omitempty"`
	HotRootDarwin              string    `toml:"hot_root_darwin,omitempty"`
	RuntimeRelocateRootWindows string    `toml:"runtime_relocate_root_windows,omitempty"`
	MinFreeGB                  *float64  `toml:"min_free_gb,omitempty"`
	MaxTargetGB                *float64  `toml:"max_target_gb,omitempty"`
	GraceSeconds               *int      `toml:"grace_seconds,omitempty"`
	TaskRoot                   string    `toml:"task_root,omitempty"`
}

type projectGatePresence struct {
	DisallowPortDrift      *bool `toml:"disallow_port_drift"`
	DisallowDuplicateInfra *bool `toml:"disallow_duplicate_infra"`
}

type projectPresence struct {
	Logo         *string                     `toml:"logo"`
	LogoDeclined *bool                       `toml:"logo_declined"`
	Starred      *bool                       `toml:"starred"`
	Archived     *bool                       `toml:"archived"`
	Services     map[string]ServiceSpecPatch `toml:"services"`
	Gate         projectGatePresence         `toml:"gate"`
}

func cloneStringSlicePtr(in *[]string) *[]string {
	if in == nil {
		return nil
	}
	cp := append([]string(nil), *in...)
	return &cp
}

func cloneStringMapPtr(in *map[string]string) *map[string]string {
	if in == nil {
		return nil
	}
	cp := make(map[string]string, len(*in))
	for k, v := range *in {
		cp[k] = v
	}
	return &cp
}

func mergeServicePatch(acc, next ServiceSpecPatch) ServiceSpecPatch {
	if next.Disabled != nil {
		v := *next.Disabled
		acc.Disabled = &v
	}
	if next.Command != nil {
		v := *next.Command
		acc.Command = &v
	}
	if next.SetupCommand != nil {
		acc.SetupCommand = cloneStringSlicePtr(next.SetupCommand)
	}
	if next.WorkingSubdir != nil {
		v := *next.WorkingSubdir
		acc.WorkingSubdir = &v
	}
	if next.Port != nil {
		v := *next.Port
		acc.Port = &v
	}
	if next.FixedPort != nil {
		v := *next.FixedPort
		acc.FixedPort = &v
	}
	if next.PortBand != nil {
		v := *next.PortBand
		acc.PortBand = &v
	}
	if next.PortEnv != nil {
		v := *next.PortEnv
		acc.PortEnv = &v
	}
	if next.DependsOn != nil {
		acc.DependsOn = cloneStringSlicePtr(next.DependsOn)
	}
	if next.ReadyHTTP != nil {
		v := *next.ReadyHTTP
		acc.ReadyHTTP = &v
	}
	if next.ReadyTCP != nil {
		v := *next.ReadyTCP
		acc.ReadyTCP = &v
	}
	if next.NoActivate != nil {
		v := *next.NoActivate
		acc.NoActivate = &v
	}
	if next.AutoRestart != nil {
		v := *next.AutoRestart
		acc.AutoRestart = &v
	}
	if next.Autostart != nil {
		v := *next.Autostart
		acc.Autostart = &v
	}
	if next.ShutdownCommand != nil {
		v := *next.ShutdownCommand
		acc.ShutdownCommand = &v
	}
	if next.ShutdownTimeout != nil {
		v := *next.ShutdownTimeout
		acc.ShutdownTimeout = &v
	}
	if next.Env != nil {
		acc.Env = cloneStringMapPtr(next.Env)
	}
	if next.SecretRefs != nil {
		acc.SecretRefs = cloneStringMapPtr(next.SecretRefs)
	}
	return acc
}

func (p *projectPresence) merge(next projectPresence) {
	if next.Logo != nil {
		v := *next.Logo
		p.Logo = &v
	}
	if next.LogoDeclined != nil {
		v := *next.LogoDeclined
		p.LogoDeclined = &v
	}
	if next.Starred != nil {
		v := *next.Starred
		p.Starred = &v
	}
	if next.Archived != nil {
		v := *next.Archived
		p.Archived = &v
	}
	if len(next.Services) > 0 {
		if p.Services == nil {
			p.Services = map[string]ServiceSpecPatch{}
		}
		for svcName, patch := range next.Services {
			p.Services[svcName] = mergeServicePatch(p.Services[svcName], patch)
		}
	}
	if next.Gate.DisallowPortDrift != nil {
		v := *next.Gate.DisallowPortDrift
		p.Gate.DisallowPortDrift = &v
	}
	if next.Gate.DisallowDuplicateInfra != nil {
		v := *next.Gate.DisallowDuplicateInfra
		p.Gate.DisallowDuplicateInfra = &v
	}
}

type rulesPresence struct {
	Workspace struct {
		ScanRootsWindows *[]string `toml:"scan_roots_windows"`
		ScanRootsDarwin  *[]string `toml:"scan_roots_darwin"`
	} `toml:"workspace"`
	ProcessPolicy struct {
		IgnoredPatterns *[]string `toml:"ignored_patterns"`
	} `toml:"process_policy"`
}

type layeredRules struct {
	layer LayerName
	file  string
	rules RulesFile
	pres  rulesPresence
}

type candidateOverride struct {
	path string
	raw  []byte
}

func normalizeConfigPathKey(p string) string {
	clean := filepath.Clean(strings.TrimSpace(p))
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

func (s *Store) validateCandidateManagedBytes(relPath string, raw []byte) error {
	cleanRel := filepath.Clean(strings.TrimSpace(relPath))
	if cleanRel == "" || cleanRel == "." || filepath.IsAbs(cleanRel) || strings.HasPrefix(cleanRel, "..") {
		return safety.NewInvalidError("无效受管配置相对路径: " + relPath)
	}
	return s.validateCandidateBytes(filepath.Join(s.dataDir, string(LayerManaged), cleanRel), raw)
}

func (s *Store) validateCandidateBytes(absPath string, raw []byte) error {
	ctx := context.Background()
	_, baselineDiags := s.loadAllWithOverrides(ctx, nil)
	key := normalizeConfigPathKey(absPath)
	_, candidateDiags := s.loadAllWithOverrides(ctx, map[string]candidateOverride{
		key: {path: absPath, raw: raw},
	})
	if len(candidateDiags) == 0 {
		return nil
	}
	baseCounts := make(map[string]int, len(baselineDiags))
	for _, d := range baselineDiags {
		dk := fmt.Sprintf("%s|%s|%d|%d|%s", d.Layer, normalizeConfigPathKey(d.File), d.Line, d.Column, d.Message)
		baseCounts[dk]++
	}
	var introduced []ConfigDiagnostic
	for _, d := range candidateDiags {
		if normalizeConfigPathKey(d.File) == key {
			introduced = append(introduced, d)
			continue
		}
		dk := fmt.Sprintf("%s|%s|%d|%d|%s", d.Layer, normalizeConfigPathKey(d.File), d.Line, d.Column, d.Message)
		if baseCounts[dk] > 0 {
			baseCounts[dk]--
			continue
		}
		introduced = append(introduced, d)
	}
	if len(introduced) > 0 {
		return safety.NewInvalidError(formatDiagnostics(introduced))
	}
	return nil
}

func (s *Store) loadAll(ctx context.Context) (*Snapshot, []ConfigDiagnostic) {
	return s.loadAllWithOverrides(ctx, nil)
}

func (s *Store) loadAllWithOverrides(_ context.Context, overrides map[string]candidateOverride) (*Snapshot, []ConfigDiagnostic) {
	readFile := func(path string) ([]byte, error) {
		if len(overrides) > 0 {
			if ov, ok := overrides[normalizeConfigPathKey(path)]; ok {
				if ov.raw == nil {
					return nil, os.ErrNotExist
				}
				return ov.raw, nil
			}
		}
		return os.ReadFile(path)
	}
	listDirTOML := func(dir string) []string {
		files := listTopTOMLFiles(dir)
		if len(overrides) == 0 {
			return files
		}
		dirKey := normalizeConfigPathKey(dir)
		seen := make(map[string]bool, len(files)+len(overrides))
		out := make([]string, 0, len(files)+len(overrides))
		for _, f := range files {
			k := normalizeConfigPathKey(f)
			if ov, ok := overrides[k]; ok && ov.raw == nil {
				continue
			}
			seen[k] = true
			out = append(out, f)
		}
		for k, ov := range overrides {
			if ov.raw == nil || seen[k] {
				continue
			}
			if normalizeConfigPathKey(filepath.Dir(ov.path)) == dirKey && strings.HasSuffix(strings.ToLower(ov.path), ".toml") {
				seen[k] = true
				out = append(out, ov.path)
			}
		}
		sort.Strings(out)
		return out
	}

	var diags []ConfigDiagnostic
	var ruleLayers []layeredRules

	for _, bFile := range []string{"rules.toml", "host-adapters.toml"} {
		builtinRaw, err := builtin.FS.ReadFile(bFile)
		if err != nil {
			return nil, []ConfigDiagnostic{{Layer: LayerBuiltin, File: "builtin/" + bFile, Line: 1, Message: err.Error()}}
		}
		var builtinRules RulesFile
		if d := decodeRulesTOML(LayerBuiltin, "builtin/"+bFile, builtinRaw, &builtinRules); len(d) > 0 {
			return nil, d
		}
		var builtinPres rulesPresence
		_ = toml.Unmarshal(builtinRaw, &builtinPres)
		ruleLayers = append(ruleLayers, layeredRules{layer: LayerBuiltin, file: "builtin/" + bFile, rules: builtinRules, pres: builtinPres})
	}

	layerDirs := []struct {
		layer LayerName
		dir   string
	}{
		{LayerSync, filepath.Join(s.dataDir, "sync")},
		{LayerUser, filepath.Join(s.dataDir, "user")},
		{LayerManaged, filepath.Join(s.dataDir, "managed")},
		{LayerLocal, filepath.Join(s.dataDir, "local")},
	}
	for _, ld := range layerDirs {
		files := listDirTOML(ld.dir)
		for _, f := range files {
			if isModuleConfig(ld.layer, f) {
				if raw, rErr := readFile(f); rErr == nil {
					diags = append(diags, validateSSHManagedFile(ld.layer, f, raw)...)
				}
				continue
			}
			raw, rErr := readFile(f)
			if rErr != nil {
				diags = append(diags, ConfigDiagnostic{Layer: ld.layer, File: f, Line: 1, Message: rErr.Error()})
				continue
			}
			var rf RulesFile
			if d := decodeRulesTOML(ld.layer, f, raw, &rf); len(d) > 0 {
				diags = append(diags, d...)
				continue
			}
			var pres rulesPresence
			_ = toml.Unmarshal(raw, &pres)
			ruleLayers = append(ruleLayers, layeredRules{layer: ld.layer, file: f, rules: rf, pres: pres})
		}
	}

	projects := map[string]ResolvedProject{}
	projPres := map[string]projectPresence{}
	projDirs := []struct {
		layer    LayerName
		dir      string
		fromSync bool
	}{
		{LayerSync, filepath.Join(s.dataDir, "sync", "projects"), true},
		{LayerProject, filepath.Join(s.dataDir, "projects"), false},
		{LayerManaged, filepath.Join(s.dataDir, "managed", "projects"), false},
		{LayerLocal, filepath.Join(s.dataDir, "local", "projects"), false},
	}
	var projectExplain []ExplainedField
	projChains := map[string][]LayerValue{}

	for _, pd := range projDirs {
		for _, f := range listDirTOML(pd.dir) {
			raw, rErr := readFile(f)
			if rErr != nil {
				diags = append(diags, ConfigDiagnostic{Layer: pd.layer, File: f, Line: 1, Message: rErr.Error()})
				continue
			}
			var pf ProjectFile
			if d := decodeProjectTOML(pd.layer, f, raw, &pf); len(d) > 0 {
				diags = append(diags, d...)
				continue
			}
			var pres projectPresence
			_ = toml.Unmarshal(raw, &pres)
			if pf.ID == "" {
				pf.ID = ProjectIDFor(pf.RemoteURL, pf.LocalPath)
			}
			prev, hasPrev := projects[pf.ID]
			merged := mergeProject(prev.Project, pf, pres, hasPrev)
			accPres := projPres[pf.ID]
			accPres.merge(pres)
			projPres[pf.ID] = accPres
			fromSync := pd.fromSync || (hasPrev && prev.FromSync && len(pf.Services) == 0)
			projects[pf.ID] = ResolvedProject{
				Project:     merged,
				SourceLayer: pd.layer,
				SourceFile:  f,
				FromSync:    fromSync,
			}
			projChains[pf.ID] = append(projChains[pf.ID], LayerValue{
				Layer: pd.layer,
				File:  f,
				Value: pf.Name + fmt.Sprintf(" (%d services)", len(pf.Services)),
			})
		}
	}
	// 仓库内 .berth/project.toml 作为基础项目声明参与叠加（managed / local 仍拥有更高覆盖权）
	for id, rp := range projects {
		if strings.TrimSpace(rp.Project.LocalPath) == "" {
			continue
		}
		repoProjFile := filepath.Join(rp.Project.LocalPath, ".berth", "project.toml")
		raw, rErr := readFile(repoProjFile)
		if os.IsNotExist(rErr) {
			continue
		}
		if rErr != nil {
			diags = append(diags, ConfigDiagnostic{Layer: LayerRepo, File: repoProjFile, Line: 1, Message: rErr.Error()})
			continue
		}
		var repoPF ProjectFile
		if d := decodeProjectTOML(LayerRepo, repoProjFile, raw, &repoPF); len(d) > 0 {
			diags = append(diags, d...)
			continue
		}
		repoPF.ID = id
		if repoPF.LocalPath == "" {
			repoPF.LocalPath = rp.Project.LocalPath
		}
		// repo 作为基础声明，被上层已有字段（含显式 false）覆盖
		merged := mergeProject(repoPF, rp.Project, projPres[id], true)
		rp.Project = merged
		projects[id] = rp
		projChains[id] = append([]LayerValue{{Layer: LayerRepo, File: repoProjFile, Value: repoPF.Name}}, projChains[id]...)
	}
	for id, rp := range projects {
		if len(rp.Project.Services) == 0 {
			continue
		}
		filtered := make(map[string]ServiceSpec, len(rp.Project.Services))
		for svcName, svc := range rp.Project.Services {
			if svc.Disabled {
				continue
			}
			if strings.TrimSpace(svc.Command) == "" {
				diags = append(diags, ConfigDiagnostic{Layer: rp.SourceLayer, File: rp.SourceFile, Line: 1, Column: 1, Message: fmt.Sprintf("服务 %s 缺少启动 command", svcName)})
				continue
			}
			if svc.FixedPort && svc.Port <= 0 {
				diags = append(diags, ConfigDiagnostic{Layer: rp.SourceLayer, File: rp.SourceFile, Line: 1, Column: 1, Message: fmt.Sprintf("层叠加后服务 %s 启用 fixed_port 时必须指定有效 port", svcName)})
				continue
			}
			filtered[svcName] = svc
		}
		rp.Project.Services = filtered
		projects[id] = rp
	}
	extensions := loadProjectExtensions(s.dataDir, projects, &diags)

	snap := mergeRuleLayers(ruleLayers)
	snap.Projects = projects
	snap.ProjectExtensions = extensions
	for id, rp := range projects {
		projectExplain = append(projectExplain, ExplainedField{
			Key:          "project." + id,
			Effective:    rp.Project.Name,
			WinningLayer: rp.SourceLayer,
			WinningFile:  rp.SourceFile,
			Chain:        projChains[id],
		})
	}
	sort.Slice(projectExplain, func(i, j int) bool { return projectExplain[i].Key < projectExplain[j].Key })
	snap.Explained = append(snap.Explained, projectExplain...)
	return snap, diags
}

func applyServicePatch(base ServiceSpec, patch ServiceSpecPatch) ServiceSpec {
	out := base
	if patch.Disabled != nil {
		out.Disabled = *patch.Disabled
	}
	if patch.Command != nil {
		out.Command = *patch.Command
	}
	if patch.SetupCommand != nil {
		out.SetupCommand = append([]string(nil), *patch.SetupCommand...)
	}
	if patch.WorkingSubdir != nil {
		out.WorkingSubdir = *patch.WorkingSubdir
	}
	if patch.Port != nil {
		out.Port = *patch.Port
	}
	if patch.FixedPort != nil {
		out.FixedPort = *patch.FixedPort
	}
	if patch.PortBand != nil {
		out.PortBand = *patch.PortBand
	}
	if patch.PortEnv != nil {
		out.PortEnv = *patch.PortEnv
	}
	if patch.DependsOn != nil {
		out.DependsOn = append([]string(nil), *patch.DependsOn...)
	}
	if patch.ReadyHTTP != nil {
		out.ReadyHTTP = *patch.ReadyHTTP
	}
	if patch.ReadyTCP != nil {
		out.ReadyTCP = *patch.ReadyTCP
	}
	if patch.NoActivate != nil {
		out.NoActivate = *patch.NoActivate
	}
	if patch.AutoRestart != nil {
		out.AutoRestart = *patch.AutoRestart
	}
	if patch.Autostart != nil {
		out.Autostart = *patch.Autostart
	}
	if patch.ShutdownCommand != nil {
		out.ShutdownCommand = *patch.ShutdownCommand
	}
	if patch.ShutdownTimeout != nil {
		out.ShutdownTimeout = *patch.ShutdownTimeout
	}
	if patch.Env != nil {
		cp := make(map[string]string, len(*patch.Env))
		for ek, ev := range *patch.Env {
			cp[ek] = ev
		}
		out.Env = cp
	}
	if patch.SecretRefs != nil {
		cp := make(map[string]string, len(*patch.SecretRefs))
		for sk, sv := range *patch.SecretRefs {
			cp[sk] = sv
		}
		out.SecretRefs = cp
	}
	return out
}

func mergeProject(base, next ProjectFile, nextPres projectPresence, hasBase bool) ProjectFile {
	if !hasBase {
		return next
	}
	out := base
	if next.Name != "" {
		out.Name = next.Name
	}
	if next.RemoteURL != "" {
		out.RemoteURL = next.RemoteURL
	}
	if next.LocalPath != "" {
		out.LocalPath = next.LocalPath
	}
	if next.Kind != "" {
		out.Kind = next.Kind
	}
	if nextPres.Logo != nil {
		out.Logo = *nextPres.Logo
	} else if next.Logo != "" {
		out.Logo = next.Logo
	}
	if nextPres.LogoDeclined != nil {
		out.LogoDeclined = *nextPres.LogoDeclined
	} else if next.LogoDeclined {
		out.LogoDeclined = true
	}
	if nextPres.Starred != nil {
		out.Starred = *nextPres.Starred
	} else if next.Starred {
		out.Starred = true
	}
	if nextPres.Archived != nil {
		out.Archived = *nextPres.Archived
	} else if next.Archived {
		out.Archived = true
	}
	if len(next.ToolVersions) > 0 {
		if out.ToolVersions == nil {
			out.ToolVersions = map[string]string{}
		}
		for k, v := range next.ToolVersions {
			out.ToolVersions[k] = v
		}
	}
	if len(next.Services) > 0 {
		if out.Services == nil {
			out.Services = map[string]ServiceSpec{}
		}
		for k, v := range next.Services {
			sPres, hasPres := nextPres.Services[k]
			prevSvc, hasPrevSvc := out.Services[k]
			if hasPrevSvc && hasPres {
				out.Services[k] = applyServicePatch(prevSvc, sPres)
				continue
			}
			out.Services[k] = v
		}
	}
	out.Gate = mergeProjectGate(out.Gate, next.Gate, nextPres.Gate)
	out.Worktree = mergeProjectWorktree(out.Worktree, next.Worktree)
	return out
}

func mergeProjectWorktree(base, next ProjectWorktreeSpec) ProjectWorktreeSpec {
	out := base
	if next.StateForks != nil {
		out.StateForks = append([]WorktreeStateForkSpec{}, next.StateForks...)
	}
	if strings.TrimSpace(next.RootDir) != "" {
		out.RootDir = strings.TrimSpace(next.RootDir)
	}
	if len(next.CopyFiles) > 0 {
		out.CopyFiles = append([]string(nil), next.CopyFiles...)
	}
	if len(next.LinkFiles) > 0 {
		out.LinkFiles = append([]string(nil), next.LinkFiles...)
	}
	if len(next.SharedDirs) > 0 {
		out.SharedDirs = append([]string(nil), next.SharedDirs...)
	}
	if len(next.Lockfiles) > 0 {
		out.Lockfiles = append([]string(nil), next.Lockfiles...)
	}
	if len(next.Env) > 0 {
		merged := make(map[string]string, len(out.Env)+len(next.Env))
		for k, v := range out.Env {
			merged[k] = v
		}
		for k, v := range next.Env {
			merged[k] = v
		}
		out.Env = merged
	}
	if len(next.PostCreate) > 0 {
		out.PostCreate = append([]string(nil), next.PostCreate...)
	}
	if len(next.PreRemove) > 0 {
		out.PreRemove = append([]string(nil), next.PreRemove...)
	}
	if next.PortStride > 0 {
		out.PortStride = next.PortStride
	}
	return out
}

func mergeProjectGate(base, next ProjectGateSpec, nextPres projectGatePresence) ProjectGateSpec {
	out := base
	if next.PreviewURL != "" {
		out.PreviewURL = next.PreviewURL
	}
	if len(next.FixedPorts) > 0 {
		out.FixedPorts = append([]int(nil), next.FixedPorts...)
	}
	if nextPres.DisallowPortDrift != nil {
		out.DisallowPortDrift = *nextPres.DisallowPortDrift
	} else if next.DisallowPortDrift {
		out.DisallowPortDrift = true
	}
	if nextPres.DisallowDuplicateInfra != nil {
		out.DisallowDuplicateInfra = *nextPres.DisallowDuplicateInfra
	} else if next.DisallowDuplicateInfra {
		out.DisallowDuplicateInfra = true
	}
	if len(next.WatchBuildPaths) > 0 {
		out.WatchBuildPaths = append([]string(nil), next.WatchBuildPaths...)
	}
	if len(next.BoundContainers) > 0 {
		byName := map[string]BoundContainerSpec{}
		var order []string
		for _, bc := range out.BoundContainers {
			key := strings.ToLower(bc.Name)
			if _, ok := byName[key]; !ok {
				order = append(order, key)
			}
			byName[key] = bc
		}
		for _, bc := range next.BoundContainers {
			key := strings.ToLower(bc.Name)
			if _, ok := byName[key]; !ok {
				order = append(order, key)
			}
			byName[key] = bc
		}
		merged := make([]BoundContainerSpec, 0, len(order))
		for _, key := range order {
			merged = append(merged, byName[key])
		}
		out.BoundContainers = merged
	}
	return out
}

func mergeRuleLayers(layers []layeredRules) *Snapshot {
	snap := &Snapshot{
		Workspace: EffectiveWorkspace{
			MinFreeGB:    200,
			MaxTargetGB:  40,
			GraceSeconds: 8,
		},
		OpenersDefault: OpenersPreference{
			Defaults:         map[string]string{},
			ProjectOverrides: map[string]map[string]string{},
		},
		Activity: EffectiveActivityPolicy{
			PopupByKind:          map[string]string{},
			CloseBehavior:        "tray",
			PinToolWindows:       true,
			RememberGeometry:     true,
			MiddleClickNewWindow: true,
		},
		Worktree: EffectiveWorktreePolicy{
			Enabled:         true,
			CopyFiles:       []string{".env", ".env.local", ".env.*.local"},
			PortStride:      100,
			DetectUnmanaged: true,
		},
		GitHub: EffectiveGitHubPolicy{
			StaleDays: 365,
		},
	}
	chains := map[string][]LayerValue{}
	winners := map[string]LayerValue{}
	record := func(key string, layer LayerName, file string, val any) {
		lv := LayerValue{Layer: layer, File: file, Value: val}
		chains[key] = append(chains[key], lv)
		winners[key] = lv
	}

	portMap := map[string]PortBand{}
	portOrder := []string{}
	detMap := map[string]DetectorRule{}
	detOrder := []string{}
	cacheMap := map[string]CacheItemRule{}
	cacheOrder := []string{}
	cleanMap := map[string]CleanRule{}
	cleanOrder := []string{}
	swMap := map[string]SoftwareStopRule{}
	swOrder := []string{}
	presetMap := map[string]AgentPresetSpec{}
	var presetOrder []string
	agentMap := map[string]AgentCommandSpec{}
	agentOrder := []string{}
	openerMap := map[string]OpenerSpec{}
	openerOrder := []string{}
	recipeMap := map[string]RemoteRecipeSpec{}
	recipeOrder := []string{}
	adapterMap := map[string]HostAdapterSpec{}
	adapterOrder := []string{}
	dbHookMap := map[string]DBDumpHookSpec{}
	dbHookOrder := []string{}
	stackTplMap := map[string]StackTemplateSpec{}
	stackTplOrder := []string{}

	for _, l := range layers {
		for _, preset := range l.rules.AgentPresets {
			if _, exists := presetMap[preset.ID]; !exists {
				presetOrder = append(presetOrder, preset.ID)
			}
			presetMap[preset.ID] = preset
			record("agent_presets."+preset.ID, l.layer, l.file, preset.Label)
		}
		snap.ProcessCategories.merge(l.rules.ProcessCategories, func(key string, patterns []string) {
			record(key, l.layer, l.file, patterns)
		})
		ws := l.rules.Workspace
		if l.pres.Workspace.ScanRootsWindows != nil {
			snap.Workspace.ScanRootsWindows = append([]string{}, (*l.pres.Workspace.ScanRootsWindows)...)
			record("workspace.scan_roots_windows", l.layer, l.file, snap.Workspace.ScanRootsWindows)
		} else if len(ws.ScanRootsWindows) > 0 {
			snap.Workspace.ScanRootsWindows = append([]string(nil), ws.ScanRootsWindows...)
			record("workspace.scan_roots_windows", l.layer, l.file, snap.Workspace.ScanRootsWindows)
		}
		if l.pres.Workspace.ScanRootsDarwin != nil {
			snap.Workspace.ScanRootsDarwin = append([]string{}, (*l.pres.Workspace.ScanRootsDarwin)...)
			record("workspace.scan_roots_darwin", l.layer, l.file, snap.Workspace.ScanRootsDarwin)
		} else if len(ws.ScanRootsDarwin) > 0 {
			snap.Workspace.ScanRootsDarwin = append([]string(nil), ws.ScanRootsDarwin...)
			record("workspace.scan_roots_darwin", l.layer, l.file, snap.Workspace.ScanRootsDarwin)
		}
		if ws.HotRootWindows != "" {
			snap.Workspace.HotRootWindows = ws.HotRootWindows
			record("workspace.hot_root_windows", l.layer, l.file, ws.HotRootWindows)
		}
		if ws.HotRootDarwin != "" {
			snap.Workspace.HotRootDarwin = ws.HotRootDarwin
			record("workspace.hot_root_darwin", l.layer, l.file, ws.HotRootDarwin)
		}
		if ws.RuntimeRelocateRootWindows != "" {
			snap.Workspace.RuntimeRelocateRootWindows = ws.RuntimeRelocateRootWindows
			record("workspace.runtime_relocate_root_windows", l.layer, l.file, ws.RuntimeRelocateRootWindows)
		}
		if ws.MinFreeGB != nil {
			snap.Workspace.MinFreeGB = *ws.MinFreeGB
			record("workspace.min_free_gb", l.layer, l.file, *ws.MinFreeGB)
		}
		if ws.MaxTargetGB != nil {
			snap.Workspace.MaxTargetGB = *ws.MaxTargetGB
			record("workspace.max_target_gb", l.layer, l.file, *ws.MaxTargetGB)
		}
		if ws.GraceSeconds != nil {
			snap.Workspace.GraceSeconds = *ws.GraceSeconds
			record("workspace.grace_seconds", l.layer, l.file, *ws.GraceSeconds)
		}
		if ws.TaskRoot != "" {
			snap.Workspace.TaskRoot = ws.TaskRoot
			record("workspace.task_root", l.layer, l.file, ws.TaskRoot)
		}

		for _, pb := range l.rules.PortBands {
			if _, ok := portMap[pb.ID]; !ok {
				portOrder = append(portOrder, pb.ID)
			}
			portMap[pb.ID] = pb
			record("port_bands."+pb.ID, l.layer, l.file, fmt.Sprintf("%d-%d", pb.Start, pb.End))
		}
		for _, dt := range l.rules.Detectors {
			if _, ok := detMap[dt.ID]; !ok {
				detOrder = append(detOrder, dt.ID)
			}
			detMap[dt.ID] = dt
		}
		for _, ci := range l.rules.CacheItems {
			if _, ok := cacheMap[ci.ID]; !ok {
				cacheOrder = append(cacheOrder, ci.ID)
			}
			cacheMap[ci.ID] = ci
			record("cache_items."+ci.ID, l.layer, l.file, ci.DefaultSubdir)
		}
		for _, cr := range l.rules.CleanRules {
			if _, ok := cleanMap[cr.ID]; !ok {
				cleanOrder = append(cleanOrder, cr.ID)
			}
			cleanMap[cr.ID] = cr
		}
		if l.rules.Monitor != (monitor.Thresholds{}) {
			snap.Monitor = snap.Monitor.Merge(l.rules.Monitor)
			record("monitor", l.layer, l.file, snap.Monitor)
		}
		if len(l.rules.ProcessPolicy.DevNames) > 0 {
			snap.Processes.DevNames = append([]string(nil), l.rules.ProcessPolicy.DevNames...)
			record("process_policy.dev_names", l.layer, l.file, len(snap.Processes.DevNames))
		}
		if len(l.rules.ProcessPolicy.ProtectedNames) > 0 {
			snap.Processes.ProtectedNames = append([]string(nil), l.rules.ProcessPolicy.ProtectedNames...)
			record("process_policy.protected_names", l.layer, l.file, len(snap.Processes.ProtectedNames))
		}
		if l.pres.ProcessPolicy.IgnoredPatterns != nil {
			snap.Processes.IgnoredPatterns = append([]string{}, (*l.pres.ProcessPolicy.IgnoredPatterns)...)
			record("process_policy.ignored_patterns", l.layer, l.file, snap.Processes.IgnoredPatterns)
		} else if len(l.rules.ProcessPolicy.IgnoredPatterns) > 0 {
			snap.Processes.IgnoredPatterns = append([]string(nil), l.rules.ProcessPolicy.IgnoredPatterns...)
			record("process_policy.ignored_patterns", l.layer, l.file, snap.Processes.IgnoredPatterns)
		}
		for _, sw := range l.rules.SoftwareStop {
			sw.DefaultChecked = false
			if _, ok := swMap[sw.ID]; !ok {
				swOrder = append(swOrder, sw.ID)
			}
			swMap[sw.ID] = sw
		}
		for _, ag := range l.rules.Agents {
			if _, ok := agentMap[ag.ID]; !ok {
				agentOrder = append(agentOrder, ag.ID)
			}
			agentMap[ag.ID] = ag
			record("agents."+ag.ID, l.layer, l.file, ag.Executable)
		}
		for _, op := range l.rules.Openers {
			if _, ok := openerMap[op.ID]; !ok {
				openerOrder = append(openerOrder, op.ID)
			}
			openerMap[op.ID] = op
		}
		for k, v := range l.rules.OpenersDefault.Defaults {
			snap.OpenersDefault.Defaults[k] = v
			record("openers_default."+k, l.layer, l.file, v)
		}
		for proj, m := range l.rules.OpenersDefault.ProjectOverrides {
			if snap.OpenersDefault.ProjectOverrides[proj] == nil {
				snap.OpenersDefault.ProjectOverrides[proj] = map[string]string{}
			}
			for k, v := range m {
				snap.OpenersDefault.ProjectOverrides[proj][k] = v
			}
		}
		for _, rc := range l.rules.RemoteRecipes {
			if _, ok := recipeMap[rc.ID]; !ok {
				recipeOrder = append(recipeOrder, rc.ID)
			}
			recipeMap[rc.ID] = rc
		}
		for _, ha := range l.rules.HostAdapters {
			if _, ok := adapterMap[ha.ID]; !ok {
				adapterOrder = append(adapterOrder, ha.ID)
			}
			adapterMap[ha.ID] = ha
			record("host_adapters."+ha.ID, l.layer, l.file, ha.Label)
		}
		for _, dh := range l.rules.DBDumpHooks {
			if _, ok := dbHookMap[dh.ID]; !ok {
				dbHookOrder = append(dbHookOrder, dh.ID)
			}
			dbHookMap[dh.ID] = dh
		}
		for _, st := range l.rules.StackTemplates {
			if _, ok := stackTplMap[st.ID]; !ok {
				stackTplOrder = append(stackTplOrder, st.ID)
			}
			stackTplMap[st.ID] = st
		}
		for k, v := range l.rules.Activity.PopupByKind {
			snap.Activity.PopupByKind[k] = v
		}
		if l.rules.Activity.CloseBehavior != "" {
			snap.Activity.CloseBehavior = l.rules.Activity.CloseBehavior
		}
		if l.rules.Activity.PinToolWindows != nil {
			snap.Activity.PinToolWindows = *l.rules.Activity.PinToolWindows
		}
		if l.rules.Activity.RememberGeometry != nil {
			snap.Activity.RememberGeometry = *l.rules.Activity.RememberGeometry
		}
		if l.rules.Activity.MiddleClickNewWindow != nil {
			snap.Activity.MiddleClickNewWindow = *l.rules.Activity.MiddleClickNewWindow
		}
		if l.rules.Worktree.Enabled != nil {
			snap.Worktree.Enabled = *l.rules.Worktree.Enabled
			record("worktree.enabled", l.layer, l.file, snap.Worktree.Enabled)
		}
		if strings.TrimSpace(l.rules.Worktree.RootDir) != "" {
			snap.Worktree.RootDir = strings.TrimSpace(l.rules.Worktree.RootDir)
			record("worktree.root_dir", l.layer, l.file, snap.Worktree.RootDir)
		}
		if len(l.rules.Worktree.CopyFiles) > 0 {
			snap.Worktree.CopyFiles = append([]string(nil), l.rules.Worktree.CopyFiles...)
			record("worktree.copy_files", l.layer, l.file, snap.Worktree.CopyFiles)
		}
		if len(l.rules.Worktree.LinkFiles) > 0 {
			snap.Worktree.LinkFiles = append([]string(nil), l.rules.Worktree.LinkFiles...)
			record("worktree.link_files", l.layer, l.file, snap.Worktree.LinkFiles)
		}
		if l.rules.Worktree.PortStride != nil && *l.rules.Worktree.PortStride > 0 {
			snap.Worktree.PortStride = *l.rules.Worktree.PortStride
			record("worktree.port_stride", l.layer, l.file, snap.Worktree.PortStride)
		}
		if l.rules.Worktree.DetectUnmanaged != nil {
			snap.Worktree.DetectUnmanaged = *l.rules.Worktree.DetectUnmanaged
			record("worktree.detect_unmanaged", l.layer, l.file, snap.Worktree.DetectUnmanaged)
		}
		if strings.TrimSpace(l.rules.GitHub.DefaultCloneRoot) != "" {
			snap.GitHub.DefaultCloneRoot = strings.TrimSpace(l.rules.GitHub.DefaultCloneRoot)
			record("github.default_clone_root", l.layer, l.file, snap.GitHub.DefaultCloneRoot)
		}
		if l.rules.GitHub.StaleDays != nil && *l.rules.GitHub.StaleDays > 0 {
			snap.GitHub.StaleDays = *l.rules.GitHub.StaleDays
			record("github.stale_days", l.layer, l.file, snap.GitHub.StaleDays)
		}
	}

	for _, id := range portOrder {
		snap.PortBands = append(snap.PortBands, portMap[id])
	}
	for _, id := range detOrder {
		snap.Detectors = append(snap.Detectors, detMap[id])
	}
	for _, id := range cacheOrder {
		snap.CacheItems = append(snap.CacheItems, cacheMap[id])
	}
	for _, id := range cleanOrder {
		snap.CleanRules = append(snap.CleanRules, cleanMap[id])
	}
	for _, id := range swOrder {
		snap.Software = append(snap.Software, swMap[id])
	}
	for _, id := range presetOrder {
		snap.AgentPresets = append(snap.AgentPresets, presetMap[id])
	}
	for _, id := range agentOrder {
		snap.Agents = append(snap.Agents, agentMap[id])
	}
	for _, id := range openerOrder {
		snap.Openers = append(snap.Openers, openerMap[id])
	}
	for _, id := range recipeOrder {
		snap.RemoteRecipes = append(snap.RemoteRecipes, recipeMap[id])
	}
	for _, id := range adapterOrder {
		snap.HostAdapters = append(snap.HostAdapters, adapterMap[id])
	}
	for _, id := range dbHookOrder {
		snap.DBDumpHooks = append(snap.DBDumpHooks, dbHookMap[id])
	}
	for _, id := range stackTplOrder {
		snap.StackTemplates = append(snap.StackTemplates, stackTplMap[id])
	}

	keys := make([]string, 0, len(chains))
	for k := range chains {
		if !explainedKeyMatchesOS(k, cacheMap, runtime.GOOS) {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		w := winners[k]
		snap.Explained = append(snap.Explained, ExplainedField{
			Key:          k,
			Effective:    w.Value,
			WinningLayer: w.Layer,
			WinningFile:  w.File,
			Chain:        chains[k],
		})
	}
	return snap
}

func explainedKeyMatchesOS(key string, cacheMap map[string]CacheItemRule, goos string) bool {
	switch goos {
	case "windows":
		if strings.HasSuffix(key, "_darwin") {
			return false
		}
	case "darwin":
		if strings.HasSuffix(key, "_windows") {
			return false
		}
	}
	if id, ok := strings.CutPrefix(key, "cache_items."); ok {
		if ci, exists := cacheMap[id]; exists && len(ci.Platforms) > 0 {
			matched := false
			for _, p := range ci.Platforms {
				if p == goos {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
	}
	return true
}

func decodeRulesTOML(layer LayerName, file string, raw []byte, out *RulesFile) []ConfigDiagnostic {
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		return extractTOMLDiagnostics(layer, file, err)
	}
	if out.Schema != 1 {
		return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: "每个 TOML 配置文件开头必须声明 schema = 1"}}
	}
	if err := validateAgentRules(out); err != nil {
		return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: err.Error()}}
	}
	for _, sw := range out.SoftwareStop {
		if !allowedSoftwareActions[sw.Action] {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("不支持的软件停机动作 %q（仅允许受控动作枚举）", sw.Action)}}
		}
	}
	for _, ci := range out.CacheItems {
		if !allowedCleanTools[ci.CleanTool] {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("不支持的清理工具动作 %q", ci.CleanTool)}}
		}
	}
	for _, pb := range out.PortBands {
		if pb.Start <= 0 || pb.End < pb.Start || pb.End > 65535 {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("无效端口段 %s: %d-%d", pb.ID, pb.Start, pb.End)}}
		}
	}
	return nil
}

func decodeProjectTOML(layer LayerName, file string, raw []byte, out *ProjectFile) []ConfigDiagnostic {
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		return extractTOMLDiagnostics(layer, file, err)
	}
	if out.Schema != 1 {
		return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: "项目配置文件开头必须声明 schema = 1"}}
	}
	if strings.TrimSpace(out.Name) == "" {
		return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: "项目配置必须提供 name 字段"}}
	}
	var pres projectPresence
	_ = toml.Unmarshal(raw, &pres)
	for svcName, svc := range out.Services {
		sPres := pres.Services[svcName]
		if svc.Disabled {
			continue
		}
		if sPres.Command != nil && strings.TrimSpace(*sPres.Command) == "" {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("服务 %s 缺少启动 command", svcName)}}
		}
		if strings.TrimSpace(svc.Command) == "" && layer != LayerManaged && layer != LayerLocal {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("服务 %s 缺少启动 command", svcName)}}
		}
		if svc.Port < 0 || svc.Port > 65535 {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("服务 %s 端口超出有效范围: %d", svcName, svc.Port)}}
		}
		if svc.FixedPort && svc.Port <= 0 && layer != LayerManaged && layer != LayerLocal {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("服务 %s 启用 fixed_port 时必须指定有效 port", svcName)}}
		}
	}
	if strings.TrimSpace(out.Gate.PreviewURL) != "" {
		if _, err := PreviewPortFromURL(out.Gate.PreviewURL); err != nil {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: err.Error()}}
		}
	}
	for _, pt := range out.Gate.FixedPorts {
		if pt < 1 || pt > 65535 {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("gate.fixed_ports 包含无效端口: %d", pt)}}
		}
	}
	for _, wp := range out.Gate.WatchBuildPaths {
		trimmed := strings.TrimSpace(wp)
		if trimmed == "" || filepath.IsAbs(trimmed) {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("gate.watch_build_paths 仅允许非空项目内相对路径: %q", wp)}}
		}
		clean := filepath.Clean(filepath.FromSlash(trimmed))
		if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(os.PathSeparator)) {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("gate.watch_build_paths 拒绝越界路径: %q", wp)}}
		}
	}
	seenContainers := map[string]bool{}
	for _, bc := range out.Gate.BoundContainers {
		name := strings.TrimSpace(bc.Name)
		if name == "" || strings.ContainsAny(name, " \t\r\n/\\") {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("gate.bound_containers 包含无效容器名: %q", bc.Name)}}
		}
		key := strings.ToLower(name)
		if seenContainers[key] {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("gate.bound_containers 重复声明容器: %s", name)}}
		}
		seenContainers[key] = true
		if !allowedBoundRoles[bc.Role] {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("容器 %s 的 role %q 无效（仅支持 preview、service、database、infra）", name, bc.Role)}}
		}
		if bc.Port < 0 || bc.Port > 65535 {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("容器 %s 端口超出有效范围: %d", name, bc.Port)}}
		}
	}
	return nil
}

func extractTOMLDiagnostics(layer LayerName, file string, err error) []ConfigDiagnostic {
	var strictErr *toml.StrictMissingError
	if errors.As(err, &strictErr) {
		out := make([]ConfigDiagnostic, 0, len(strictErr.Errors))
		for _, de := range strictErr.Errors {
			line, col := de.Position()
			out = append(out, ConfigDiagnostic{
				Layer:   layer,
				File:    file,
				Line:    line,
				Column:  col,
				Message: "存在未知配置字段: " + de.Error(),
			})
		}
		return out
	}
	var decErr *toml.DecodeError
	if errors.As(err, &decErr) {
		line, col := decErr.Position()
		return []ConfigDiagnostic{{
			Layer:   layer,
			File:    file,
			Line:    line,
			Column:  col,
			Message: decErr.Error(),
		}}
	}
	return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: err.Error()}}
}

func isModuleConfig(layer LayerName, file string) bool {
	if layer != LayerManaged {
		return false
	}
	switch strings.ToLower(filepath.Base(file)) {
	case "ssh.toml", "ssh-assets.toml", "ssh-backups.toml", "ssh-workspace.toml", "plugins.toml", "ext-plugins.toml":
		return true
	default:
		return false
	}
}

func listTopTOMLFiles(dir string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".toml") {
			continue
		}
		out = append(out, filepath.Join(dir, e.Name()))
	}
	sort.Strings(out)
	return out
}

func formatDiagnostics(diags []ConfigDiagnostic) string {
	parts := make([]string, 0, len(diags))
	for _, d := range diags {
		parts = append(parts, fmt.Sprintf("%s:%d:%d [%s] %s", d.File, d.Line, d.Column, d.Layer, d.Message))
	}
	return strings.Join(parts, "; ")
}
