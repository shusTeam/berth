package projects

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
)

type ArtifactEntry struct {
	RuleID     string `json:"rule_id"`
	Label      string `json:"label"`
	Path       string `json:"path"`
	RelPath    string `json:"rel_path"`
	Bytes      int64  `json:"bytes"`
	Complete   bool   `json:"complete"`
	TaskLocked bool   `json:"task_locked"`
}

type ProjectSummary struct {
	ID            string               `json:"id"`
	Name          string               `json:"name"`
	LocalPath     string               `json:"local_path"`
	RemoteURL     string               `json:"remote_url,omitempty"`
	Kind          string               `json:"kind"`
	Imported      bool                 `json:"imported"`
	Starred       bool                 `json:"starred"`
	Archived      bool                 `json:"archived"`
	ServiceCount  int                  `json:"service_count"`
	RunningCount  int                  `json:"running_count"`
	PreviewURL    string               `json:"preview_url,omitempty"`
	HasGate       bool                 `json:"has_gate"`
	Git           safety.GitRepoStatus `json:"git"`
	Artifacts     []ArtifactEntry      `json:"artifacts"`
	ArtifactBytes int64                `json:"artifact_bytes"`
	ToolVersions  map[string]string    `json:"tool_versions,omitempty"`
	DeleteBlocked string               `json:"delete_blocked,omitempty"`
	LogoDataURL   string               `json:"logo_data_url,omitempty"`
	LogoStatus    string               `json:"logo_status,omitempty"`
	LogoSource    string               `json:"logo_source,omitempty"`
}

type InspectFacts struct {
	Directory    string               `json:"directory"`
	SuggestedID  string               `json:"suggested_id"`
	Name         string               `json:"name"`
	Git          safety.GitRepoStatus `json:"git"`
	Manifests    []string             `json:"manifests"`
	Scripts      map[string]string    `json:"scripts,omitempty"`
	ToolClues    map[string]string    `json:"tool_clues,omitempty"`
	PortClues    []int                `json:"port_clues,omitempty"`
	PreviewClues []string             `json:"preview_clues,omitempty"`
	ComposeClues []ComposeClue        `json:"compose_clues,omitempty"`
	DetectedKind string               `json:"detected_kind,omitempty"`
}

type cachedArtSize struct {
	modUnixNano int64
	size        int64
	complete    bool
}

type Manager struct {
	dataDir       string
	cfg           *config.Store
	tel           *telemetry.Manager
	artCache      sync.Map
	sizingPending sync.Map
	onAsyncUpdate func()
	gitCache      sync.Map // 仅供 ScanFleet 扫描路径，见 git_cache.go

	indexMu         sync.RWMutex
	indexed         []IndexedProject
	indexAt         time.Time
	indexRefreshing atomic.Bool
	inferredCache   sync.Map
}

var portClueRegex = regexp.MustCompile(`(?:--port|-p|PORT=|:)\s*([0-9]{4,5})\b`)

func NewManager(dataDir string, cfg *config.Store, tel *telemetry.Manager) *Manager {
	m := &Manager{dataDir: dataDir, cfg: cfg, tel: tel}
	if m.indexRefreshing.CompareAndSwap(false, true) {
		go func() {
			defer m.indexRefreshing.Store(false)
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			m.RefreshIndex(ctx)
		}()
	}
	return m
}

func (m *Manager) SetOnAsyncUpdate(fn func()) {
	m.indexMu.Lock()
	m.onAsyncUpdate = fn
	m.indexMu.Unlock()
}

// ClearArtifactCache 供用户手动刷新和配置变更使用：清掉产物大小、推断结果和扫描用的 git 状态缓存。
func (m *Manager) ClearArtifactCache() {
	m.artCache.Clear()
	m.inferredCache.Clear()
	m.gitCache.Clear()
}

func (m *Manager) ScanFleet(ctx context.Context, runningByProj map[string]int, lockedPaths []string) ([]ProjectSummary, error) {
	snap, _ := m.cfg.Snapshot()
	roots := config.EffectiveScanRoots(snap)

	candidateDirs := map[string]string{}
	for _, rp := range snap.Projects {
		if rp.Project.LocalPath != "" {
			if st, err := os.Stat(rp.Project.LocalPath); err == nil && st.IsDir() {
				clean := filepath.Clean(rp.Project.LocalPath)
				candidateDirs[normalizeKey(clean)] = clean
			}
		}
	}
	for _, r := range roots {
		exp := expandHomeAndEnv(r)
		if st, err := os.Stat(exp); err != nil || !st.IsDir() {
			continue
		}
		foundDirs, _ := discoverProjectDirs(ctx, exp, 3, snap.Detectors)
		for _, full := range foundDirs {
			clean := filepath.Clean(full)
			candidateDirs[normalizeKey(clean)] = clean
		}
	}

	dirs := make([]string, 0, len(candidateDirs))
	for _, d := range candidateDirs {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)

	results := make([]ProjectSummary, len(dirs))
	// 每个项目最多串行起 8 个 git 子进程，并发压到 4 路，避免启动时把机器打满。
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for idx, dir := range dirs {
		wg.Add(1)
		go func(i int, d string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			results[i] = m.summarizeOne(ctx, snap, d, runningByProj, lockedPaths)
		}(idx, dir)
	}
	wg.Wait()

	SortFleet(results)
	return results, nil
}

// SortFleet 是舰队列表的唯一排序口径：先运行中项目，再星标，最后按名称。
func SortFleet(results []ProjectSummary) {
	sort.Slice(results, func(i, j int) bool {
		if results[i].RunningCount != results[j].RunningCount {
			return results[i].RunningCount > results[j].RunningCount
		}
		if results[i].Starred != results[j].Starred {
			return results[i].Starred
		}
		return strings.ToLower(results[i].Name) < strings.ToLower(results[j].Name)
	})
}

func (m *Manager) InspectDirectory(ctx context.Context, dir string) (InspectFacts, error) {
	ctx, span := m.tel.StartFlow(ctx, "识别项目")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	abs, err := filepath.Abs(dir)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return InspectFacts{}, retErr
	}
	st, err := os.Stat(abs)
	if err != nil || !st.IsDir() {
		retErr = safety.NewInvalidError("目标项目目录不存在: " + abs)
		return InspectFacts{}, retErr
	}

	snap, _ := m.cfg.Snapshot()
	gitSt, _ := safety.InspectGitRepo(ctx, abs)
	facts := InspectFacts{
		Directory:    abs,
		SuggestedID:  config.ProjectIDFor(gitSt.RemoteURL, abs),
		Name:         filepath.Base(abs),
		Git:          gitSt,
		Scripts:      map[string]string{},
		ToolClues:    discoverToolVersions(abs),
		DetectedKind: detectProjectKind(abs, snap.Detectors),
	}

	knownManifests := []string{
		"package.json", "go.mod", "Cargo.toml", "pyproject.toml",
		"Taskfile.yml", "Makefile", "docker-compose.yml", "compose.yaml",
		"mise.toml", ".tool-versions", ".node-version", ".python-version",
	}
	portSet := map[int]bool{}
	for _, mf := range knownManifests {
		p := filepath.Join(abs, mf)
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			facts.Manifests = append(facts.Manifests, mf)
		}
	}
	for _, pkgRel := range []string{"package.json", "frontend/package.json", "web/package.json"} {
		raw, err := os.ReadFile(filepath.Join(abs, filepath.FromSlash(pkgRel)))
		if err != nil {
			continue
		}
		if pkgRel != "package.json" {
			facts.Manifests = append(facts.Manifests, pkgRel)
		}
		var pkg struct {
			Scripts map[string]string `json:"scripts"`
		}
		if json.Unmarshal(raw, &pkg) == nil {
			prefix := ""
			if pkgRel != "package.json" {
				prefix = filepath.Dir(pkgRel) + ":"
			}
			for k, v := range pkg.Scripts {
				facts.Scripts[prefix+k] = v
				for _, m := range portClueRegex.FindAllStringSubmatch(v, -1) {
					if pt, err := strconv.Atoi(m[1]); err == nil && pt >= 1024 && pt <= 65535 {
						portSet[pt] = true
					}
				}
			}
		}
	}
	previewClues, docPorts := extractDocPreviewClues(abs)
	facts.PreviewClues = previewClues
	for _, pt := range docPorts {
		portSet[pt] = true
	}
	composeClues, composePorts := extractComposeClues(abs)
	facts.ComposeClues = composeClues
	for _, pt := range composePorts {
		portSet[pt] = true
	}
	for pt := range portSet {
		facts.PortClues = append(facts.PortClues, pt)
	}
	sort.Ints(facts.PortClues)
	return facts, nil
}

type ServiceCandidate struct {
	Name          string `json:"name"`
	Command       string `json:"command"`
	WorkingSubdir string `json:"working_subdir,omitempty"`
	Port          int    `json:"port,omitempty"`
	ReadyHTTP     string `json:"ready_http,omitempty"`
	ReadyTCP      bool   `json:"ready_tcp,omitempty"`
	Source        string `json:"source"`
}

// EnsureRegistered 确保项目已登记在配置快照中；若尚未导入则探测目录并写入 managed/projects/<id>.toml。
func (m *Manager) EnsureRegistered(ctx context.Context, projectID, localPath string, tok safety.ConfirmToken) (config.ResolvedProject, error) {
	projectID = strings.TrimSpace(projectID)
	localPath = strings.TrimSpace(localPath)

	snap, _ := m.cfg.Snapshot()
	if projectID != "" && snap != nil {
		if rp, ok := snap.Projects[projectID]; ok {
			return rp, nil
		}
	}

	dir := localPath
	if dir == "" {
		dir = m.ResolveLocalPathByID(ctx, projectID)
	}
	if dir == "" {
		return config.ResolvedProject{}, safety.NewInvalidError("未找到项目目录: " + projectID)
	}

	facts, err := m.InspectDirectory(ctx, dir)
	if err != nil {
		return config.ResolvedProject{}, err
	}

	if projectID == "" && snap != nil {
		for _, rp := range snap.Projects {
			if rp.Project.LocalPath != "" && normalizeKey(rp.Project.LocalPath) == normalizeKey(facts.Directory) {
				return rp, nil
			}
		}
	}

	targetID := facts.SuggestedID
	if projectID != "" && config.IsValidProjectID(projectID) {
		targetID = projectID
	}
	if snap != nil {
		if rp, ok := snap.Projects[targetID]; ok {
			return rp, nil
		}
	}

	name := facts.Name
	if name == "" {
		name = filepath.Base(facts.Directory)
	}
	kind := facts.DetectedKind
	if kind == "" || kind == "unknown" {
		if facts.Git.IsGitRepo {
			kind = "git"
		} else {
			kind = "custom"
		}
	}

	pf := config.ProjectFile{
		Schema:       1,
		ID:           targetID,
		Name:         name,
		RemoteURL:    facts.Git.RemoteURL,
		LocalPath:    facts.Directory,
		Kind:         kind,
		ToolVersions: facts.ToolClues,
	}
	rawTOML, err := toml.Marshal(pf)
	if err != nil {
		return config.ResolvedProject{}, err
	}
	if _, _, err := m.cfg.ImportProject(ctx, config.LayerManaged, rawTOML, tok); err != nil {
		return config.ResolvedProject{}, err
	}
	m.inferredCache.Clear()
	m.RefreshIndex(ctx)
	updatedSnap, _ := m.cfg.Snapshot()
	if updatedSnap != nil {
		if rp, ok := updatedSnap.Projects[targetID]; ok {
			return rp, nil
		}
	}
	return config.ResolvedProject{
		Project:     pf,
		SourceLayer: config.LayerManaged,
	}, nil
}

// SuggestServices 从项目目录中的清单与脚本线索推断可直接启用的候选开发服务。
func (m *Manager) SuggestServices(ctx context.Context, dir string) ([]ServiceCandidate, error) {
	facts, err := m.InspectDirectory(ctx, dir)
	if err != nil {
		return nil, err
	}

	candidates := []ServiceCandidate{}
	usedNames := map[string]bool{}
	uniqueName := func(base string) string {
		clean := strings.TrimSpace(base)
		if clean == "" {
			clean = "dev"
		}
		if !usedNames[clean] {
			usedNames[clean] = true
			return clean
		}
		for i := 2; i < 100; i++ {
			cand := fmt.Sprintf("%s-%d", clean, i)
			if !usedNames[cand] {
				usedNames[cand] = true
				return cand
			}
		}
		return clean
	}

	uniquePortClue := 0
	if len(facts.PortClues) == 1 {
		uniquePortClue = facts.PortClues[0]
	}

	// 1. Node package.json 脚本（根、frontend/、web/）
	prefixes := []struct {
		prefix string
		subdir string
		source string
	}{
		{"", "", "package.json"},
		{"frontend:", "frontend", "frontend/package.json"},
		{"web:", "web", "web/package.json"},
	}
	entryScripts := []string{"dev", "start", "serve", "preview"}

	for _, pf := range prefixes {
		pm := detectNodePackageManager(facts.Directory, pf.subdir)
		for _, scriptName := range entryScripts {
			scriptBody, ok := facts.Scripts[pf.prefix+scriptName]
			if !ok || strings.TrimSpace(scriptBody) == "" {
				continue
			}
			svcName := scriptName
			if pf.subdir != "" {
				if !usedNames[pf.subdir] {
					svcName = pf.subdir
				} else {
					svcName = pf.subdir + "-" + scriptName
				}
			}
			port := extractPortFromScript(scriptBody)
			if port == 0 && uniquePortClue > 0 {
				port = uniquePortClue
			}
			candidates = append(candidates, ServiceCandidate{
				Name:          uniqueName(svcName),
				Command:       pm + " run " + scriptName,
				WorkingSubdir: pf.subdir,
				Port:          port,
				ReadyTCP:      port > 0,
				Source:        pf.source,
			})
		}
	}

	// 2. 无 Node 启动脚本时，回退 Go / Rust / Python
	if len(candidates) == 0 {
		if hasManifest(facts.Manifests, "go.mod") {
			goCmds := detectGoRunCandidates(facts.Directory)
			for _, g := range goCmds {
				candidates = append(candidates, ServiceCandidate{
					Name:     uniqueName(g.name),
					Command:  g.cmd,
					Port:     uniquePortClue,
					ReadyTCP: uniquePortClue > 0,
					Source:   "go.mod",
				})
			}
		}
		if hasManifest(facts.Manifests, "Cargo.toml") {
			candidates = append(candidates, ServiceCandidate{
				Name:     uniqueName("app"),
				Command:  "cargo run",
				Port:     uniquePortClue,
				ReadyTCP: uniquePortClue > 0,
				Source:   "Cargo.toml",
			})
		}
		if hasManifest(facts.Manifests, "pyproject.toml") {
			pyCmd := detectPythonRunCommand(facts.Directory)
			candidates = append(candidates, ServiceCandidate{
				Name:     uniqueName("app"),
				Command:  pyCmd,
				Port:     uniquePortClue,
				ReadyTCP: uniquePortClue > 0,
				Source:   "pyproject.toml",
			})
		}
	}

	// 3. Compose service / preview 线索补充
	for _, cc := range facts.ComposeClues {
		if cc.RoleHint != "service" && cc.RoleHint != "preview" {
			continue
		}
		port := 0
		if len(cc.Ports) > 0 {
			port = cc.Ports[0]
		}
		candidates = append(candidates, ServiceCandidate{
			Name:     uniqueName("compose-" + cc.Service),
			Command:  "docker compose up " + cc.Service,
			Port:     port,
			ReadyTCP: port > 0,
			Source:   "compose",
		})
	}

	return candidates, nil
}

func detectNodePackageManager(rootDir, subdir string) string {
	dirs := []string{}
	if subdir != "" {
		dirs = append(dirs, filepath.Join(rootDir, subdir))
	}
	dirs = append(dirs, rootDir)
	for _, d := range dirs {
		if fileExists(filepath.Join(d, "pnpm-lock.yaml")) {
			return "pnpm"
		}
		if fileExists(filepath.Join(d, "bun.lockb")) || fileExists(filepath.Join(d, "bun.lock")) {
			return "bun"
		}
		if fileExists(filepath.Join(d, "yarn.lock")) {
			return "yarn"
		}
	}
	return "npm"
}

func extractPortFromScript(script string) int {
	for _, m := range portClueRegex.FindAllStringSubmatch(script, -1) {
		if pt, err := strconv.Atoi(m[1]); err == nil && pt >= 1024 && pt <= 65535 {
			return pt
		}
	}
	return 0
}

type goRunCandidate struct {
	name string
	cmd  string
}

func detectGoRunCandidates(dir string) []goRunCandidate {
	if fileExists(filepath.Join(dir, "main.go")) {
		return []goRunCandidate{{name: "app", cmd: "go run ."}}
	}
	cmdDir := filepath.Join(dir, "cmd")
	entries, err := os.ReadDir(cmdDir)
	if err == nil {
		var out []goRunCandidate
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			if fileExists(filepath.Join(cmdDir, e.Name(), "main.go")) {
				out = append(out, goRunCandidate{name: e.Name(), cmd: "go run ./cmd/" + e.Name()})
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	return []goRunCandidate{{name: "app", cmd: "go run ."}}
}

func detectPythonRunCommand(dir string) string {
	raw, _ := os.ReadFile(filepath.Join(dir, "pyproject.toml"))
	low := strings.ToLower(string(raw))
	hasAppPy := fileExists(filepath.Join(dir, "app.py"))
	hasMainPy := fileExists(filepath.Join(dir, "main.py"))
	if strings.Contains(low, "uvicorn") {
		if hasAppPy && !hasMainPy {
			return "uv run uvicorn app:app --reload"
		}
		return "uv run uvicorn main:app --reload"
	}
	if hasAppPy && !hasMainPy {
		return "uv run python app.py"
	}
	return "uv run python main.py"
}

func hasManifest(manifests []string, target string) bool {
	for _, m := range manifests {
		if m == target {
			return true
		}
	}
	return false
}

func fileExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && !st.IsDir()
}

func (m *Manager) CleanArtifacts(ctx context.Context, artifactPaths []string, runningProjects map[string]int, lockedPaths []string, tok safety.ConfirmToken) (*safety.JournalEntry, int64, error) {
	ctx, span := m.tel.StartFlow(ctx, "清理构建产物")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "清理构建产物"); err != nil {
		retErr = err
		return nil, 0, err
	}
	if len(artifactPaths) == 0 {
		retErr = safety.NewInvalidError("未选择要清理的构建产物目录")
		return nil, 0, retErr
	}

	fleet, err := m.ScanFleet(ctx, runningProjects, lockedPaths)
	if err != nil {
		retErr = err
		return nil, 0, err
	}
	allowed := map[string]struct {
		entry   ArtifactEntry
		running bool
	}{}
	for _, proj := range fleet {
		for _, a := range proj.Artifacts {
			allowed[normalizeKey(a.Path)] = struct {
				entry   ArtifactEntry
				running bool
			}{entry: a, running: proj.RunningCount > 0}
		}
	}

	var steps []safety.TxStep
	var freedBytes int64
	for _, rawP := range artifactPaths {
		abs, err := filepath.Abs(rawP)
		if err != nil {
			retErr = safety.NewInvalidError(err.Error())
			return nil, 0, retErr
		}
		meta, ok := allowed[normalizeKey(abs)]
		if !ok {
			retErr = safety.NewBlockedError("unrecognized_artifact", "拒绝清理非构建产物规则匹配的目录: "+abs)
			return nil, 0, retErr
		}
		if meta.running {
			retErr = safety.NewBlockedError("project_running", "项目仍有正在运行的服务，已拒绝清理构建产物: "+abs)
			return nil, 0, retErr
		}
		if meta.entry.TaskLocked {
			retErr = safety.NewBlockedError("task_locked", "活动任务已登记保护该目录，拒绝清理: "+abs)
			return nil, 0, retErr
		}
		targetPath := abs
		size := meta.entry.Bytes
		freedBytes += size
		steps = append(steps, safety.TxStep{
			Kind:    "trash_artifact",
			Target:  targetPath,
			Summary: fmt.Sprintf("将构建产物 %s 移入回收站", targetPath),
			Payload: map[string]any{"path": targetPath, "bytes": size},
			Apply: func(context.Context) error {
				return safety.MoveToTrash(targetPath, tok)
			},
			Rollback: nil,
		})
	}

	je, err := safety.RunJournaled(ctx, m.dataDir, "清理构建产物", telemetry.TraceIDFromContext(ctx), tok, steps)
	if err != nil {
		retErr = err
		return je, 0, err
	}
	m.tel.Audit(ctx, "清理构建产物", "trash_artifacts", fmt.Sprintf("%d_dirs", len(steps)), "ok", map[string]string{
		"bytes": strconv.FormatInt(freedBytes, 10),
	})
	return je, freedBytes, nil
}

func (m *Manager) TrashProject(ctx context.Context, projectDir string, stopProjectFn func(context.Context, string) error, tok safety.ConfirmToken) (*safety.JournalEntry, error) {
	ctx, span := m.tel.StartFlow(ctx, "删除项目")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "将项目移入回收站"); err != nil {
		retErr = err
		return nil, err
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return nil, retErr
	}
	if err := safety.AssertGitSafeToDelete(ctx, abs); err != nil {
		retErr = err
		return nil, err
	}

	snap, _ := m.cfg.Snapshot()
	gitSt, _ := safety.InspectGitRepo(ctx, abs)
	projID := config.ProjectIDFor(gitSt.RemoteURL, abs)
	for id, rp := range snap.Projects {
		if normalizeKey(rp.Project.LocalPath) == normalizeKey(abs) {
			projID = id
			break
		}
	}
	if stopProjectFn != nil {
		if err := stopProjectFn(ctx, projID); err != nil {
			retErr = err
			return nil, err
		}
	}

	steps := []safety.TxStep{
		{
			Kind:    "trash_project",
			Target:  abs,
			Summary: fmt.Sprintf("将项目目录 %s 移入回收站", abs),
			Payload: map[string]string{"project_id": projID, "path": abs},
			Apply: func(context.Context) error {
				return safety.MoveToTrash(abs, tok)
			},
		},
	}
	je, err := safety.RunJournaled(ctx, m.dataDir, "删除项目", telemetry.TraceIDFromContext(ctx), tok, steps)
	retErr = err
	m.tel.Audit(ctx, "删除项目", "trash_project", abs, errResult(err), map[string]string{"project_id": projID})
	return je, err
}

func (m *Manager) InvokeAgent(ctx context.Context, agentID, projectDir, reason string, tok safety.ConfirmToken) (string, error) {
	ctx, span := m.tel.StartFlow(ctx, "调起 agent")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "调起外部 agent 识别项目"); err != nil {
		retErr = err
		return "", err
	}
	snap, _ := m.cfg.Snapshot()
	var spec *config.AgentCommandSpec
	for i := range snap.Agents {
		if snap.Agents[i].ID == agentID || (agentID == "" && i == 0) {
			spec = &snap.Agents[i]
			break
		}
	}
	if spec == nil {
		retErr = safety.NewInvalidError("尚未在 user/agents.toml 中配置可调起的外部 agent")
		return "", retErr
	}
	absDir, err := filepath.Abs(projectDir)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return "", retErr
	}
	prompt := strings.ReplaceAll(spec.PromptTemplate, "{{dir}}", absDir)
	if reason == "维护项目动作配置" {
		prompt = "先读项目文档与现有脚本，核对可复用的构建、测试或发布命令。用 berth project-config 为项目维护分文件配置，先 check 后 import。说明文件、动作与参数。仅配置，不运行项目动作或发布。项目目录：" + absDir
	}
	if subject, ok := strings.CutPrefix(reason, "核对项目归属："); ok {
		prompt = "检查以下线索与项目的实际关系。核实后读取现有 attribution TOML，保留其他规则，新增或更新稳定的路径匹配。用 berth project-config preview-attribution 检查命中，再导入。仅维护归属规则。项目目录：" + absDir + "。线索：" + subject
	}
	args := make([]string, 0, len(spec.Args)+1)
	replaced := false
	for _, a := range spec.Args {
		if strings.Contains(a, "{{prompt}}") {
			args = append(args, strings.ReplaceAll(a, "{{prompt}}", prompt))
			replaced = true
		} else {
			args = append(args, strings.ReplaceAll(a, "{{dir}}", absDir))
		}
	}
	if !replaced && prompt != "" {
		args = append(args, prompt)
	}

	cctx, cancel := context.WithTimeout(ctx, 180*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, spec.Executable, args...)
	cmd.Dir = absDir
	safety.HideChildWindow(cmd)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	runErr := cmd.Run()
	m.tel.Audit(ctx, "调起 agent", "invoke", spec.ID, errResult(runErr), map[string]string{
		"caller": "berth-ui",
		"dir":    absDir,
		"reason": reason,
	})
	if runErr != nil {
		retErr = fmt.Errorf("外部 agent 执行失败: %w", runErr)
		return out.String(), retErr
	}
	return out.String(), nil
}

func (m *Manager) summarizeOne(ctx context.Context, snap *config.Snapshot, dir string, runningByProj map[string]int, lockedPaths []string) ProjectSummary {
	gitSt := m.inspectGitCached(ctx, dir)
	id := config.ProjectIDFor(gitSt.RemoteURL, dir)
	var matched *config.ResolvedProject
	if rp, ok := snap.Projects[id]; ok {
		matched = &rp
	} else {
		for k, rp := range snap.Projects {
			if normalizeKey(rp.Project.LocalPath) == normalizeKey(dir) {
				id = k
				copyRP := rp
				matched = &copyRP
				break
			}
		}
	}

	name := filepath.Base(dir)
	kind := detectProjectKind(dir, snap.Detectors)
	starred := false
	archived := false
	svcCount := 0
	previewURL := ""
	hasGate := false
	configuredLogo := ""
	logoDeclined := false
	tools := discoverToolVersions(dir)
	if matched != nil {
		if matched.Project.Name != "" {
			name = matched.Project.Name
		}
		if matched.Project.Kind != "" {
			kind = matched.Project.Kind
		}
		starred = matched.Project.Starred
		archived = matched.Project.Archived
		svcCount = len(matched.Project.Services)
		previewURL = matched.Project.Gate.PreviewURL
		hasGate = matched.Project.HasGateContract()
		configuredLogo = matched.Project.Logo
		logoDeclined = matched.Project.LogoDeclined
		for k, v := range matched.Project.ToolVersions {
			tools[k] = v
		}
	}

	logo := ResolveProjectLogo(m.dataDir, id, dir, configuredLogo, logoDeclined)

	artifacts := m.scanProjectArtifacts(dir, snap.CleanRules, lockedPaths)
	var totalBytes int64
	for _, a := range artifacts {
		totalBytes += a.Bytes
	}

	delBlocked := ""
	if gitSt.IsGitRepo {
		if gitSt.DirtyCount > 0 {
			delBlocked = fmt.Sprintf("%d 处未提交改动", gitSt.DirtyCount)
		} else if gitSt.UnpushedCount > 0 || len(gitSt.UnpushedBranches) > 0 {
			delBlocked = fmt.Sprintf("%d 条未推送提交", maxInt(gitSt.UnpushedCount, len(gitSt.UnpushedBranches)))
		}
	}

	return ProjectSummary{
		ID:            id,
		Name:          name,
		LocalPath:     dir,
		RemoteURL:     gitSt.RemoteURL,
		Kind:          kind,
		Imported:      matched != nil,
		Starred:       starred,
		Archived:      archived,
		ServiceCount:  svcCount,
		RunningCount:  runningByProj[id],
		PreviewURL:    previewURL,
		HasGate:       hasGate,
		Git:           gitSt,
		Artifacts:     artifacts,
		ArtifactBytes: totalBytes,
		ToolVersions:  tools,
		DeleteBlocked: delBlocked,
		LogoDataURL:   logo.DataURL,
		LogoStatus:    logo.Status,
		LogoSource:    logo.Source,
	}
}

func (m *Manager) scanProjectArtifacts(dir string, rules []config.CleanRule, lockedPaths []string) []ArtifactEntry {
	var out []ArtifactEntry
	seen := map[string]bool{}
	for _, rule := range rules {
		if !hasAnyMarker(dir, rule.Markers) {
			continue
		}
		for _, artName := range rule.ArtifactDirs {
			cand := filepath.Join(dir, artName)
			info, err := os.Lstat(cand)
			if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				continue
			}
			key := normalizeKey(cand)
			if seen[key] {
				continue
			}
			seen[key] = true
			modNano := info.ModTime().UnixNano()
			var size int64
			var complete bool
			if hit, ok := m.artCache.Load(key); ok {
				c := hit.(cachedArtSize)
				if c.modUnixNano == modNano {
					size, complete = c.size, c.complete
				} else {
					size, complete = MeasureDirectoryBounded(cand, 20000, 180*time.Millisecond)
					m.artCache.Store(key, cachedArtSize{modUnixNano: modNano, size: size, complete: complete})
					if !complete {
						m.scheduleAsyncArtSize(key, cand, modNano)
					}
				}
			} else {
				size, complete = MeasureDirectoryBounded(cand, 20000, 180*time.Millisecond)
				m.artCache.Store(key, cachedArtSize{modUnixNano: modNano, size: size, complete: complete})
				if !complete {
					m.scheduleAsyncArtSize(key, cand, modNano)
				}
			}
			out = append(out, ArtifactEntry{
				RuleID:     rule.ID,
				Label:      rule.Label,
				Path:       cand,
				RelPath:    artName,
				Bytes:      size,
				Complete:   complete,
				TaskLocked: overlapsAnyPath(cand, lockedPaths),
			})
		}
	}
	return out
}

func (m *Manager) scheduleAsyncArtSize(key, cand string, modNano int64) {
	if _, loaded := m.sizingPending.LoadOrStore(key, true); loaded {
		return
	}
	go func() {
		defer m.sizingPending.Delete(key)
		asyncSizeSem <- struct{}{}
		defer func() { <-asyncSizeSem }()
		fullSize, fullComplete := MeasureDirectoryFast(cand, 120000, 4*time.Second)
		m.artCache.Store(key, cachedArtSize{modUnixNano: modNano, size: fullSize, complete: fullComplete})
		m.indexMu.RLock()
		cb := m.onAsyncUpdate
		m.indexMu.RUnlock()
		if cb != nil {
			cb()
		}
	}()
}

func MeasureDirectoryBounded(root string, maxEntries int, budget time.Duration) (int64, bool) {
	return MeasureDirectoryFast(root, maxEntries, budget)
}

func isProjectDir(dir string, detectors []config.DetectorRule) bool {
	if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
		return true
	}
	return detectProjectKind(dir, detectors) != "unknown"
}

func detectProjectKind(dir string, detectors []config.DetectorRule) string {
	for _, d := range detectors {
		allMatch := true
		for _, m := range d.Markers {
			if !hasMarker(dir, m) {
				allMatch = false
				break
			}
		}
		if allMatch && len(d.Markers) > 0 {
			return d.Kind
		}
	}
	return "unknown"
}

func hasAnyMarker(dir string, markers []string) bool {
	for _, m := range markers {
		if hasMarker(dir, m) {
			return true
		}
	}
	return false
}

func hasMarker(dir, pattern string) bool {
	if strings.ContainsAny(pattern, "*?") {
		matches, _ := filepath.Glob(filepath.Join(dir, pattern))
		return len(matches) > 0
	}
	_, err := os.Stat(filepath.Join(dir, filepath.FromSlash(pattern)))
	return err == nil
}

func discoverToolVersions(dir string) map[string]string {
	out := map[string]string{}
	if raw, err := os.ReadFile(filepath.Join(dir, ".node-version")); err == nil {
		out["node"] = strings.TrimSpace(string(raw))
	}
	if raw, err := os.ReadFile(filepath.Join(dir, ".python-version")); err == nil {
		out["python"] = strings.TrimSpace(string(raw))
	}
	if raw, err := os.ReadFile(filepath.Join(dir, "go.mod")); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			line = strings.TrimSpace(line)
			if strings.HasPrefix(line, "go ") {
				out["go"] = strings.TrimSpace(strings.TrimPrefix(line, "go "))
				break
			}
		}
	}
	return out
}

func overlapsAnyPath(target string, locked []string) bool {
	t := normalizeKey(target)
	for _, l := range locked {
		lk := normalizeKey(l)
		if t == lk || strings.HasPrefix(t, lk+string(os.PathSeparator)) || strings.HasPrefix(lk, t+string(os.PathSeparator)) {
			return true
		}
	}
	return false
}

func expandHomeAndEnv(p string) string {
	if strings.HasPrefix(p, "~/") || p == "~" {
		if home, err := os.UserHomeDir(); err == nil {
			p = filepath.Join(home, strings.TrimPrefix(p, "~"))
		}
	}
	return os.ExpandEnv(winPercentToDollar(p))
}

func winPercentToDollar(s string) string {
	re := regexp.MustCompile(`%([A-Za-z_][A-Za-z0-9_]*)%`)
	return re.ReplaceAllString(s, `${$1}`)
}

func normalizeKey(p string) string {
	c := filepath.Clean(p)
	if c != "" {
		if resolved, err := filepath.EvalSymlinks(c); err == nil && resolved != "" {
			c = resolved
		} else if filepath.IsAbs(c) {
			cur := c
			var tail []string
			for {
				parent := filepath.Dir(cur)
				if parent == cur {
					break
				}
				tail = append(tail, filepath.Base(cur))
				cur = parent
				if resolvedAnc, aErr := filepath.EvalSymlinks(cur); aErr == nil && resolvedAnc != "" {
					for i := len(tail) - 1; i >= 0; i-- {
						resolvedAnc = filepath.Join(resolvedAnc, tail[i])
					}
					c = resolvedAnc
					break
				}
			}
		}
	}
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.ToLower(c)
	}
	return c
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func errResult(err error) string {
	if err != nil {
		return "error"
	}
	return "ok"
}
