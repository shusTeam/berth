package projects

import (
	"bytes"
	"context"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"

	"github.com/charlievieth/fastwalk"
	toml "github.com/pelletier/go-toml/v2"
)

var heavySkipDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	"target":       true,
	"dist":         true,
	"build":        true,
	"vendor":       true,
	"bin":          true,
	"obj":          true,
	"__pycache__":  true,
	".venv":        true,
	"venv":         true,
	".next":        true,
	".turbo":       true,
	".gradle":      true,
	".pytest_cache": true,
	".mypy_cache":  true,
	".ruff_cache":  true,
	"Pods":         true,
}

type IndexedProject struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	RootDir  string `json:"root_dir"`
	Kind     string `json:"kind"`
	Imported bool   `json:"imported"`
}

type DiscoveredProject struct {
	Directory    string   `json:"directory"`
	SuggestedID  string   `json:"suggested_id"`
	Name         string   `json:"name"`
	Kind         string   `json:"kind"`
	RemoteURL    string   `json:"remote_url,omitempty"`
	Branch       string   `json:"branch,omitempty"`
	Manifests    []string `json:"manifests"`
	PreviewClues []string `json:"preview_clues,omitempty"`
	PortClues    []int    `json:"port_clues,omitempty"`
	ScriptsCount int      `json:"scripts_count"`
	Imported     bool     `json:"imported"`
}

type FolderScanResult struct {
	RootDir            string              `json:"root_dir"`
	Engine             string              `json:"engine"`
	IsSingleProject    bool                `json:"is_single_project"`
	AlreadyInScanRoots bool                `json:"already_in_scan_roots"`
	Candidates         []DiscoveredProject `json:"candidates"`
}

type ImportDirsRequest struct {
	Dirs        []string         `json:"dirs"`
	Layer       config.LayerName `json:"layer,omitempty"`
	Name        string           `json:"name,omitempty"`
	Kind        string           `json:"kind,omitempty"`
	ServiceName string           `json:"service_name,omitempty"`
	Command     string           `json:"command,omitempty"`
	Port        int              `json:"port,omitempty"`
	PreviewURL  string           `json:"preview_url,omitempty"`
	AddScanRoot string           `json:"add_scan_root,omitempty"`
}

// MeasureDirectoryFast 使用开源并发遍历底座 charlievieth/fastwalk 计算目录体积。
func MeasureDirectoryFast(root string, maxEntries int, budget time.Duration) (int64, bool) {
	deadline := time.Now().Add(budget)
	var total atomic.Int64
	var count atomic.Int64
	var incomplete atomic.Bool

	conf := fastwalk.Config{
		Follow: false,
	}
	_ = fastwalk.Walk(&conf, root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if count.Add(1) > int64(maxEntries) || time.Now().After(deadline) {
			incomplete.Store(true)
			return fs.SkipAll
		}
		if path != root && d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return fastwalk.SkipDir
			}
			return nil
		}
		if !d.IsDir() {
			if fi, infoErr := d.Info(); infoErr == nil {
				total.Add(fi.Size())
			}
		}
		return nil
	})
	return total.Load(), !incomplete.Load()
}

// discoverProjectDirs 双层开源扫描底座：优先尝试本机索引器（Windows es/goz/fd，macOS mdfind/fd），并结合 fastwalk 限深剪枝补齐。
func discoverProjectDirs(ctx context.Context, rootDir string, maxDepth int, detectors []config.DetectorRule) ([]string, string) {
	cleanRoot := filepath.Clean(rootDir)
	if maxDepth <= 0 {
		maxDepth = 3
	}
	found := map[string]string{}
	engineUsed := "fastwalk"

	// 第一层：可选外部极速索引加速（毫秒级定位 .git 目录，失败或未安装自动忽略）
	if accelDirs, accelName := tryExternalIndexers(ctx, cleanRoot, maxDepth); len(accelDirs) > 0 {
		engineUsed = accelName + "+fastwalk"
		for _, d := range accelDirs {
			found[normalizeKey(d)] = filepath.Clean(d)
		}
	}

	// 第二层：内置开源 fastwalk 限深剪枝并发扫描（命中项目根立即 SkipDir，绝不钻进 node_modules/target）
	var visitedDirs atomic.Int64
	deadline := time.Now().Add(4 * time.Second)
	conf := fastwalk.Config{Follow: false}
	_ = fastwalk.Walk(&conf, cleanRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		if path == cleanRoot {
			return nil
		}
		if visitedDirs.Add(1) > 4500 || time.Now().After(deadline) {
			return fs.SkipAll
		}
		name := d.Name()
		if strings.HasPrefix(name, ".") || heavySkipDirs[name] || d.Type()&os.ModeSymlink != 0 {
			return fastwalk.SkipDir
		}
		rel, rErr := filepath.Rel(cleanRoot, path)
		if rErr != nil {
			return fastwalk.SkipDir
		}
		depth := strings.Count(filepath.ToSlash(rel), "/") + 1
		if isProjectDir(path, detectors) {
			cleanPath := filepath.Clean(path)
			mMu.Lock()
			found[normalizeKey(cleanPath)] = cleanPath
			mMu.Unlock()
			return fastwalk.SkipDir
		}
		if depth >= maxDepth {
			return fastwalk.SkipDir
		}
		return nil
	})

	out := make([]string, 0, len(found))
	for _, dir := range found {
		out = append(out, dir)
	}
	sort.Strings(out)
	return out, engineUsed
}

var mMu sync.Mutex

func tryExternalIndexers(ctx context.Context, rootDir string, maxDepth int) ([]string, string) {
	cctx, cancel := context.WithTimeout(ctx, 900*time.Millisecond)
	defer cancel()

	parseGitDirs := func(raw []byte) []string {
		var out []string
		for _, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
			p := strings.TrimSpace(line)
			if p == "" {
				continue
			}
			clean := filepath.Clean(p)
			if strings.EqualFold(filepath.Base(clean), ".git") {
				clean = filepath.Dir(clean)
			}
			rel, err := filepath.Rel(rootDir, clean)
			if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
				continue
			}
			if strings.Count(filepath.ToSlash(rel), "/")+1 > maxDepth {
				continue
			}
			if st, sErr := os.Stat(clean); sErr == nil && st.IsDir() {
				out = append(out, clean)
			}
		}
		return out
	}

	if runtime.GOOS == "darwin" {
		if mdfindExe, err := exec.LookPath("mdfind"); err == nil {
			cmd := exec.CommandContext(cctx, mdfindExe, "-onlyin", rootDir, "kMDItemFSName == '.git'")
			hideGitWindow(cmd)
			if out, err := cmd.Output(); err == nil {
				if dirs := parseGitDirs(out); len(dirs) > 0 {
					return dirs, "mdfind"
				}
			}
		}
	} else if runtime.GOOS == "windows" {
		if esExe, err := exec.LookPath("es"); err == nil {
			cmd := exec.CommandContext(cctx, esExe, "-path", rootDir, "-ad", "exact:.git", "-n", "400")
			hideGitWindow(cmd)
			if out, err := cmd.Output(); err == nil {
				if dirs := parseGitDirs(out); len(dirs) > 0 {
					return dirs, "everything-es"
				}
			}
		}
		if gozExe, err := exec.LookPath("goz"); err == nil {
			cmd := exec.CommandContext(cctx, gozExe, "search", "--path", rootDir, "--limit", "400", ".git")
			hideGitWindow(cmd)
			if out, err := cmd.Output(); err == nil {
				if dirs := parseGitDirs(out); len(dirs) > 0 {
					return dirs, "goz"
				}
			}
		}
	}

	if fdExe, err := exec.LookPath("fd"); err == nil {
		var stdout bytes.Buffer
		cmd := exec.CommandContext(cctx, fdExe, "-H", "-I", "-t", "d", "-d", itoaSmall(maxDepth+1), `^\.git$`, rootDir)
		hideGitWindow(cmd)
		cmd.Stdout = &stdout
		if err := cmd.Run(); err == nil {
			if dirs := parseGitDirs(stdout.Bytes()); len(dirs) > 0 {
				return dirs, "fd"
			}
		}
	}
	return nil, ""
}

func itoaSmall(v int) string {
	if v <= 1 {
		return "1"
	}
	if v >= 9 {
		return "9"
	}
	return string(rune('0' + v))
}

// RefreshIndex 刷新内存三级项目归属索引（毫秒级目录扫描，不计算构建产物体积）。
func (m *Manager) RefreshIndex(ctx context.Context) []IndexedProject {
	snap, _ := m.cfg.Snapshot()
	if snap == nil {
		return nil
	}
	byRoot := map[string]IndexedProject{}
	for id, rp := range snap.Projects {
		if rp.Project.LocalPath == "" {
			continue
		}
		if st, err := os.Stat(rp.Project.LocalPath); err == nil && st.IsDir() {
			clean := filepath.Clean(rp.Project.LocalPath)
			name := rp.Project.Name
			if name == "" {
				name = filepath.Base(clean)
			}
			kind := rp.Project.Kind
			if kind == "" {
				kind = detectProjectKind(clean, snap.Detectors)
			}
			byRoot[normalizeKey(clean)] = IndexedProject{
				ID:       id,
				Name:     name,
				RootDir:  clean,
				Kind:     kind,
				Imported: true,
			}
		}
	}

	for _, rawRoot := range config.EffectiveScanRoots(snap) {
		exp := expandHomeAndEnv(rawRoot)
		if st, err := os.Stat(exp); err != nil || !st.IsDir() {
			continue
		}
		dirs, _ := discoverProjectDirs(ctx, exp, 3, snap.Detectors)
		for _, d := range dirs {
			k := normalizeKey(d)
			if _, exists := byRoot[k]; exists {
				continue
			}
			byRoot[k] = IndexedProject{
				ID:       m.projectIDForDir(ctx, d),
				Name:     filepath.Base(d),
				RootDir:  d,
				Kind:     detectProjectKind(d, snap.Detectors),
				Imported: false,
			}
		}
	}

	list := make([]IndexedProject, 0, len(byRoot))
	for _, item := range byRoot {
		list = append(list, item)
	}
	sort.Slice(list, func(i, j int) bool {
		return len(list[i].RootDir) > len(list[j].RootDir)
	})
	m.indexMu.Lock()
	m.indexed = list
	m.indexAt = time.Now()
	m.indexMu.Unlock()
	return list
}

// ResolvePathAttribution 三级实时项目识别：① 已导入 TOML 项目 → ② scan_roots 发现项目 → ③ 任意路径向上回溯 .git / 语言清单。
func (m *Manager) ResolvePathAttribution(rawPath string) (projID, projName, projRoot string, imported bool) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", "", "", false
	}
	clean := filepath.Clean(trimmed)
	if !filepath.IsAbs(clean) {
		return "", "", "", false
	}
	norm := normalizeKey(clean)

	snap, _ := m.cfg.Snapshot()
	// 第 1 级：优先匹配已导入 TOML 的项目（最长路径匹配）
	if snap != nil {
		bestLen := 0
		for id, rp := range snap.Projects {
			if rp.Project.LocalPath == "" {
				continue
			}
			rootClean := filepath.Clean(rp.Project.LocalPath)
			rootNorm := normalizeKey(rootClean)
			if isSameOrSubpath(rootNorm, norm) && len(rootNorm) > bestLen {
				bestLen = len(rootNorm)
				projID = id
				projName = rp.Project.Name
				if projName == "" {
					projName = filepath.Base(rootClean)
				}
				projRoot = rootClean
				imported = true
			}
		}
		if projID != "" {
			return projID, projName, projRoot, true
		}
	}

	// 第 2 级：匹配常驻扫描工作区内存索引
	m.indexMu.RLock()
	idxList := m.indexed
	indexAt := m.indexAt
	m.indexMu.RUnlock()
	if (indexAt.IsZero() || time.Since(indexAt) > 45*time.Second) && m.indexRefreshing.CompareAndSwap(false, true) {
		go func() {
			defer m.indexRefreshing.Store(false)
			cctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			m.RefreshIndex(cctx)
		}()
	}
	for _, item := range idxList {
		rootNorm := normalizeKey(item.RootDir)
		if isSameOrSubpath(rootNorm, norm) {
			return item.ID, item.Name, item.RootDir, item.Imported
		}
	}

	// 第 3 级：对非系统路径与非 TCC 受保护隐私路径向上回溯 .git 或项目清单文件即时识别并缓存
	if isSystemNonProjectPath(norm) || isProtectedUserPath(clean, snap) {
		return "", "", "", false
	}
	if hit, ok := m.inferredCache.Load(norm); ok {
		cached := hit.(IndexedProject)
		if cached.ID == "" {
			return "", "", "", false
		}
		return cached.ID, cached.Name, cached.RootDir, cached.Imported
	}

	var detectors []config.DetectorRule
	if snap != nil {
		detectors = snap.Detectors
	}
	cur := clean
	if st, err := os.Stat(cur); err == nil && !st.IsDir() {
		cur = filepath.Dir(cur)
	}
	for depth := 0; depth < 7; depth++ {
		parent := filepath.Dir(cur)
		if parent == cur || isSystemNonProjectPath(normalizeKey(cur)) {
			break
		}
		if isProjectDir(cur, detectors) {
			cctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			projID := m.projectIDForDir(cctx, cur)
			cancel()
			inferred := IndexedProject{
				ID:       projID,
				Name:     filepath.Base(cur),
				RootDir:  cur,
				Kind:     detectProjectKind(cur, detectors),
				Imported: false,
			}
			m.inferredCache.Store(norm, inferred)
			return inferred.ID, inferred.Name, inferred.RootDir, false
		}
		cur = parent
	}
	m.inferredCache.Store(norm, IndexedProject{})
	return "", "", "", false
}

// KnownProjectRoots 返回当前所有已导入 + 已扫描发现的项目根目录快照，用于无端口活跃进程归属。
func (m *Manager) KnownProjectRoots(ctx context.Context) []IndexedProject {
	m.indexMu.RLock()
	list := m.indexed
	age := time.Since(m.indexAt)
	m.indexMu.RUnlock()
	if len(list) == 0 || age > 30*time.Second {
		return m.RefreshIndex(ctx)
	}
	return list
}

// ResolveLocalPathByID 按 projectID 解析本地有效项目目录（不触发写盘）。
// 依次从已导入项目、内存索引 m.indexed、KnownProjectRoots 与推断缓存匹配，同时兼容有 remote ID 与空 remote 回退 ID。
func (m *Manager) ResolveLocalPathByID(ctx context.Context, projectID string) string {
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return ""
	}
	if ctx == nil {
		ctx = context.Background()
	}

	snap, _ := m.cfg.Snapshot()
	if snap != nil {
		if rp, ok := snap.Projects[projectID]; ok && isValidDir(rp.Project.LocalPath) {
			return filepath.Clean(rp.Project.LocalPath)
		}
		for _, rp := range snap.Projects {
			if !isValidDir(rp.Project.LocalPath) {
				continue
			}
			if config.ProjectIDFor(rp.Project.RemoteURL, rp.Project.LocalPath) == projectID || config.ProjectIDFor("", rp.Project.LocalPath) == projectID {
				return filepath.Clean(rp.Project.LocalPath)
			}
		}
	}

	matchList := func(list []IndexedProject) string {
		for _, item := range list {
			if item.ID == projectID && isValidDir(item.RootDir) {
				return filepath.Clean(item.RootDir)
			}
		}
		for _, item := range list {
			if !isValidDir(item.RootDir) {
				continue
			}
			if config.ProjectIDFor("", item.RootDir) == projectID || m.projectIDForDir(ctx, item.RootDir) == projectID {
				return filepath.Clean(item.RootDir)
			}
		}
		return ""
	}

	m.indexMu.RLock()
	idxList := m.indexed
	m.indexMu.RUnlock()
	if dir := matchList(idxList); dir != "" {
		return dir
	}

	if dir := matchList(m.KnownProjectRoots(ctx)); dir != "" {
		return dir
	}

	var inferredMatch string
	m.inferredCache.Range(func(_, v any) bool {
		item, ok := v.(IndexedProject)
		if !ok || item.ID == "" || !isValidDir(item.RootDir) {
			return true
		}
		if item.ID == projectID || config.ProjectIDFor("", item.RootDir) == projectID || m.projectIDForDir(ctx, item.RootDir) == projectID {
			inferredMatch = filepath.Clean(item.RootDir)
			return false
		}
		return true
	})
	return inferredMatch
}

func (m *Manager) projectIDForDir(ctx context.Context, dir string) string {
	ck := normalizeKey(dir)
	if hit, ok := m.gitCache.Load(ck); ok {
		e := hit.(gitCacheEntry)
		if time.Since(e.at) < gitStatusTTL {
			return config.ProjectIDFor(e.status.RemoteURL, dir)
		}
	}
	if _, commonDir, ok := resolveGitDirs(dir); ok {
		remote, hasInclude := readGitOriginRemoteFromConfig(commonDir)
		if remote == "" && hasInclude && ctx != nil {
			remote = m.inspectGitCached(ctx, dir).RemoteURL
		}
		return config.ProjectIDFor(remote, dir)
	}
	return config.ProjectIDFor("", dir)
}

func readGitOriginRemoteFromConfig(commonDir string) (string, bool) {
	raw, err := os.ReadFile(filepath.Join(commonDir, "config"))
	if err != nil {
		return "", false
	}
	inOrigin := false
	hasInclude := false
	for _, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, ";") {
			continue
		}
		if strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]") {
			low := strings.ToLower(trimmed)
			if strings.HasPrefix(low, "[include") {
				hasInclude = true
			}
			inOrigin = low == `[remote "origin"]`
			continue
		}
		if inOrigin {
			if k, v, ok := strings.Cut(trimmed, "="); ok && strings.EqualFold(strings.TrimSpace(k), "url") {
				return strings.TrimSpace(v), hasInclude
			}
		}
	}
	return "", hasInclude
}

func isValidDir(p string) bool {
	if strings.TrimSpace(p) == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func isSameOrSubpath(rootNorm, targetNorm string) bool {
	if rootNorm == targetNorm {
		return true
	}
	sep := string(os.PathSeparator)
	if !strings.HasSuffix(rootNorm, sep) {
		rootNorm += sep
	}
	return strings.HasPrefix(targetNorm, rootNorm)
}

func isSystemNonProjectPath(norm string) bool {
	if runtime.GOOS == "windows" {
		for _, sub := range []string{`\windows\`, `\program files`, `\programdata\`, `\appdata\local\programs\`, `\appdata\local\temp`, `\appdata\roaming\`, `\$recycle.bin`} {
			if strings.Contains(norm, sub) {
				return true
			}
		}
		return len(norm) <= 3
	}
	for _, pre := range []string{"/system", "/usr", "/bin", "/sbin", "/library", "/applications", "/private/var", "/private/tmp", "/tmp", "/dev", "/cores"} {
		if strings.HasPrefix(norm, pre) {
			return true
		}
	}
	return norm == "/"
}

// isProtectedUserPath guards macOS TCC-protected directories (Desktop, Documents,
// Downloads, Pictures, Containers, Volumes, etc.) during background process attribution
// unless the path explicitly falls inside a user-configured scan_root.
func isProtectedUserPath(clean string, snap *config.Snapshot) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	norm := normalizeKey(clean)
	if snap != nil {
		for _, rawRoot := range config.EffectiveScanRoots(snap) {
			expanded := expandHomeAndEnv(rawRoot)
			if expanded == "" {
				continue
			}
			if isSameOrSubpath(normalizeKey(expanded), norm) {
				return false
			}
		}
	}
	if strings.HasPrefix(norm, "/volumes/") {
		return true
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return false
	}
	homeNorm := normalizeKey(home)
	if !isSameOrSubpath(homeNorm, norm) {
		return false
	}
	protectedSubs := []string{
		"Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music", ".Trash",
		filepath.Join("Library", "Containers"),
		filepath.Join("Library", "Group Containers"),
		filepath.Join("Library", "Application Support", "AddressBook"),
		filepath.Join("Library", "Calendars"),
		filepath.Join("Library", "Reminders"),
		filepath.Join("Library", "Mail"),
		filepath.Join("Library", "Messages"),
		filepath.Join("Library", "Safari"),
	}
	for _, sub := range protectedSubs {
		if isSameOrSubpath(normalizeKey(filepath.Join(home, sub)), norm) {
			return true
		}
	}
	return false
}

// ScanFolder 扫描用户或 Agent 指定的任意目录：自动区分「单个项目目录」与「含多个子项目的工作区父目录」。
func (m *Manager) ScanFolder(ctx context.Context, rootDir string, maxDepth int) (FolderScanResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "扫描项目目录")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	abs, err := filepath.Abs(strings.TrimSpace(rootDir))
	if err != nil || strings.TrimSpace(rootDir) == "" {
		retErr = safety.NewInvalidError("请输入有效的本地文件夹路径")
		return FolderScanResult{}, retErr
	}
	st, err := os.Stat(abs)
	if err != nil || !st.IsDir() {
		retErr = safety.NewInvalidError("目标文件夹不存在或不是目录: " + abs)
		return FolderScanResult{}, retErr
	}

	snap, _ := m.cfg.Snapshot()
	inRoots := false
	for _, r := range config.EffectiveScanRoots(snap) {
		if normalizeKey(expandHomeAndEnv(r)) == normalizeKey(abs) {
			inRoots = true
			break
		}
	}

	buildCandidate := func(dir string) DiscoveredProject {
		facts, fErr := m.InspectDirectory(ctx, dir)
		if fErr != nil {
			id := config.ProjectIDFor("", dir)
			_, imp := snap.Projects[id]
			return DiscoveredProject{
				Directory:   dir,
				SuggestedID: id,
				Name:        filepath.Base(dir),
				Kind:        "custom",
				Manifests:   []string{},
				Imported:    imp,
			}
		}
		imported := false
		if _, ok := snap.Projects[facts.SuggestedID]; ok {
			imported = true
		} else {
			for _, rp := range snap.Projects {
				if rp.Project.LocalPath != "" && normalizeKey(rp.Project.LocalPath) == normalizeKey(dir) {
					imported = true
					break
				}
			}
		}
		kind := facts.DetectedKind
		if kind == "" || kind == "unknown" {
			if facts.Git.IsGitRepo {
				kind = "git"
			} else {
				kind = "custom"
			}
		}
		return DiscoveredProject{
			Directory:    facts.Directory,
			SuggestedID:  facts.SuggestedID,
			Name:         facts.Name,
			Kind:         kind,
			RemoteURL:    facts.Git.RemoteURL,
			Branch:       facts.Git.Branch,
			Manifests:    nonNilStrs(facts.Manifests),
			PreviewClues: facts.PreviewClues,
			PortClues:    facts.PortClues,
			ScriptsCount: len(facts.Scripts),
			Imported:     imported,
		}
	}

	// 若选定目录自身就是项目根目录，直接按单项目返回
	if isProjectDir(abs, snap.Detectors) {
		return FolderScanResult{
			RootDir:            abs,
			Engine:             "direct",
			IsSingleProject:    true,
			AlreadyInScanRoots: inRoots,
			Candidates:         []DiscoveredProject{buildCandidate(abs)},
		}, nil
	}

	subDirs, engineName := discoverProjectDirs(ctx, abs, maxDepth, snap.Detectors)
	if len(subDirs) == 0 {
		// 即使没有标准语言清单或子仓库，也允许用户将该目录作为自定义单项目手动导入
		return FolderScanResult{
			RootDir:            abs,
			Engine:             engineName,
			IsSingleProject:    true,
			AlreadyInScanRoots: inRoots,
			Candidates:         []DiscoveredProject{buildCandidate(abs)},
		}, nil
	}

	candidates := make([]DiscoveredProject, len(subDirs))
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for idx, d := range subDirs {
		wg.Add(1)
		go func(i int, dir string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			candidates[i] = buildCandidate(dir)
		}(idx, d)
	}
	wg.Wait()

	return FolderScanResult{
		RootDir:            abs,
		Engine:             engineName,
		IsSingleProject:    false,
		AlreadyInScanRoots: inRoots,
		Candidates:         candidates,
	}, nil
}

// ImportDirectories 直接将一个或多个本地项目目录导入 Berth（合并保留已有 services / gate / starred，不侵入目标仓库）。
func (m *Manager) ImportDirectories(ctx context.Context, req ImportDirsRequest, tok safety.ConfirmToken) ([]config.ProjectFile, error) {
	ctx, span := m.tel.StartFlow(ctx, "导入项目")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "导入本地项目目录"); err != nil {
		retErr = err
		return nil, err
	}
	targetLayer := req.Layer
	if targetLayer == "" {
		targetLayer = config.LayerManaged
	}
	if strings.TrimSpace(req.AddScanRoot) != "" {
		if _, err := m.cfg.UpdateScanRoots(ctx, req.AddScanRoot, "", tok); err != nil {
			retErr = err
			return nil, err
		}
	}
	if len(req.Dirs) == 0 && strings.TrimSpace(req.AddScanRoot) != "" {
		m.RefreshIndex(ctx)
		return []config.ProjectFile{}, nil
	}
	if len(req.Dirs) == 0 {
		retErr = safety.NewInvalidError("未指定要导入的项目目录")
		return nil, retErr
	}

	snap, _ := m.cfg.Snapshot()
	var saved []config.ProjectFile
	for _, rawDir := range req.Dirs {
		facts, err := m.InspectDirectory(ctx, rawDir)
		if err != nil {
			retErr = err
			return saved, err
		}
		projID := facts.SuggestedID
		var pf config.ProjectFile
		foundExisting := false
		if existing, ok := snap.Projects[projID]; ok {
			pf = existing.Project
			foundExisting = true
		} else {
			for id, rp := range snap.Projects {
				if rp.Project.LocalPath != "" && normalizeKey(rp.Project.LocalPath) == normalizeKey(facts.Directory) {
					projID = id
					pf = rp.Project
					foundExisting = true
					break
				}
			}
		}
		if !foundExisting {
			pf = config.ProjectFile{
				Schema:       1,
				ID:           projID,
				Name:         facts.Name,
				RemoteURL:    facts.Git.RemoteURL,
				LocalPath:    facts.Directory,
				Kind:         facts.DetectedKind,
				ToolVersions: facts.ToolClues,
			}
		} else {
			pf.Schema = 1
			pf.LocalPath = facts.Directory
			if pf.RemoteURL == "" && facts.Git.RemoteURL != "" {
				pf.RemoteURL = facts.Git.RemoteURL
			}
			if pf.Kind == "" || pf.Kind == "unknown" {
				pf.Kind = facts.DetectedKind
			}
			if len(facts.ToolClues) > 0 {
				if pf.ToolVersions == nil {
					pf.ToolVersions = map[string]string{}
				}
				for k, v := range facts.ToolClues {
					if _, has := pf.ToolVersions[k]; !has {
						pf.ToolVersions[k] = v
					}
				}
			}
		}
		if len(req.Dirs) == 1 && strings.TrimSpace(req.Name) != "" {
			pf.Name = strings.TrimSpace(req.Name)
		}
		if pf.Name == "" {
			pf.Name = filepath.Base(facts.Directory)
		}
		if strings.TrimSpace(req.Kind) != "" {
			pf.Kind = strings.TrimSpace(req.Kind)
		}
		if strings.TrimSpace(req.Command) != "" {
			if pf.Services == nil {
				pf.Services = map[string]config.ServiceSpec{}
			}
			svcKey := strings.TrimSpace(req.ServiceName)
			if svcKey == "" {
				svcKey = "dev"
			}
			pf.Services[svcKey] = config.ServiceSpec{
				Command: strings.TrimSpace(req.Command),
				Port:    req.Port,
			}
		}
		if strings.TrimSpace(req.PreviewURL) != "" {
			pf.Gate.PreviewURL = strings.TrimSpace(req.PreviewURL)
		} else if pf.Gate.PreviewURL == "" && len(facts.PreviewClues) == 1 {
			pf.Gate.PreviewURL = facts.PreviewClues[0]
		}

		encoded, mErr := toml.Marshal(pf)
		if mErr != nil {
			retErr = mErr
			return saved, mErr
		}
		outPF, _, impErr := m.cfg.ImportProject(ctx, targetLayer, encoded, tok)
		if impErr != nil {
			retErr = impErr
			return saved, impErr
		}
		saved = append(saved, outPF)
	}
	m.inferredCache.Clear()
	m.RefreshIndex(ctx)
	m.tel.Audit(ctx, "导入项目", "import_dirs", itoaSmall(len(saved)), "ok", nil)
	return saved, nil
}

func nonNilStrs(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}
