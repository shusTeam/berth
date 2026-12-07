package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	gosync "sync"
	"sync/atomic"
	"time"

	"berth/internal/actionrun"
	"berth/internal/buildinfo"
	"berth/internal/config"
	"berth/internal/dbview"
	"berth/internal/docker"
	"berth/internal/extplugin"
	"berth/internal/ipc"
	"berth/internal/monitor"
	"berth/internal/placement"
	"berth/internal/pluginrt"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/skills"
	"berth/internal/sshbroker"
	"berth/internal/supervisor"
	"berth/internal/sync"
	"berth/internal/telemetry"

	"github.com/shirou/gopsutil/v4/process"
)

type EngineOptions struct {
	DataDir     string
	HomeDir     string
	BinDir      string
	EnvStore    placement.EnvStore
	Media       placement.MediaDetector
	DockerRun   docker.Runner
	PortScan    supervisor.TCPConnScanner
	ProcScan    supervisor.ProcessLister
	PortProbe   supervisor.PortFreeProbe
	SecretStore sync.SecretStore

	LockFixtureAllowed func(int32) bool
	LockFixtureSignal  func(safety.ProcessIdentity) error
}

type Engine struct {
	DataDir    string
	Telemetry  *telemetry.Manager
	Config     *config.Store
	Supervisor *supervisor.Manager
	Placement  *placement.Manager
	Projects   *projects.Manager
	Docker     *docker.Manager
	Sync       *sync.Manager
	Skills     *skills.Manager
	Sampler    *SamplingCoordinator
	IPCServer  *ipc.Server
	Plugins    *pluginrt.Runtime
	ExtPlugins *extplugin.Manager
	SSH        *sshbroker.Manager
	Sensors    *monitor.SensorHub
	History    *monitor.RingStore // single history store behind every trend and window query (ADR 0053)
	Actions    *actionrun.Manager

	hookMu             gosync.RWMutex
	onShowWindow       func(target string)
	onShowNoFocus      func(target string)
	onHandover         func()
	procScan           supervisor.ProcessLister
	volScanRunning     atomic.Bool
	lockFixtureAllowed func(int32) bool
	lockFixtureSignal  func(safety.ProcessIdentity) error
	fastScanMu         gosync.Mutex
	fastScans          map[string]*fastScanSession
	fastScanClosed     bool
	worktreeMu         gosync.Mutex
	spotlights         map[string]*projects.SpotlightRouter
	spotlightsClosed   bool
	leaseMu            gosync.Mutex
	leaseHistory       map[worktreeProcessKey]projects.AgentProcessAncestor
}

func (e *Engine) listProcesses(ctx context.Context) ([]*process.Process, error) {
	if e != nil && e.procScan != nil {
		return e.procScan(ctx)
	}
	return process.ProcessesWithContext(ctx)
}

var (
	selfBinOnce gosync.Once
	selfExePath string
	selfBinHash string
)

// SelfBinaryIdentity 返回当前进程可执行文件路径与 SHA-256 指纹，用于单实例新旧构建交接核对。
func SelfBinaryIdentity() (string, string) {
	selfBinOnce.Do(func() {
		exe, err := os.Executable()
		if err != nil {
			return
		}
		if resolved, rErr := filepath.EvalSymlinks(exe); rErr == nil && resolved != "" {
			exe = resolved
		}
		selfExePath = exe
		f, err := os.Open(exe)
		if err != nil {
			return
		}
		defer f.Close()
		h := sha256.New()
		if _, err := io.Copy(h, f); err == nil {
			selfBinHash = hex.EncodeToString(h.Sum(nil))
		}
	})
	return selfExePath, selfBinHash
}

func (e *Engine) SetWindowHooks(showWindow func(target string), handover func()) {
	e.hookMu.Lock()
	e.onShowWindow = showWindow
	e.onHandover = handover
	e.hookMu.Unlock()
}

type StorageWorkspaceView struct {
	VolumeUsage       []placement.VolumeUsage           `json:"volume_usage"`
	CategoryScanning  bool                              `json:"category_scanning,omitempty"`
	ScanIssues        map[string]string                 `json:"scan_issues,omitempty"`
	ScannedAt         string                            `json:"scanned_at"`
	Placement         placement.PlacementAudit          `json:"placement"`
	ToolCaches        []placement.ToolCacheStatus       `json:"tool_caches"`
	Toolchains        []placement.ToolchainItem         `json:"toolchains"`
	Artifacts         []ProjectArtifactGroup            `json:"artifacts"`
	Docker            docker.Inventory                  `json:"docker"`
	Tasks             []placement.TaskRegistration      `json:"tasks"`
	Preflight         placement.DowntimePreflight       `json:"preflight"`
	RelocationBackups []placement.RelocationBackupEntry `json:"relocation_backups,omitempty"`
}

type ProjectArtifactGroup struct {
	ProjectID   string                   `json:"project_id"`
	ProjectName string                   `json:"project_name"`
	Running     bool                     `json:"running"`
	Entries     []projects.ArtifactEntry `json:"entries"`
}

type SyncWorkspaceView struct {
	Explained   []config.ExplainedField        `json:"explained"`
	Diagnostics []config.ConfigDiagnostic      `json:"diagnostics"`
	Sync        sync.SyncStatus                `json:"sync"`
	RestorePlan sync.RestoreReport             `json:"restore_plan"`
	Skills      skills.SkillStatus             `json:"skills"`
	Journals    []safety.JournalEntry          `json:"journals"`
	Worktree    config.EffectiveWorktreePolicy `json:"worktree"`
	GitHub      config.EffectiveGitHubPolicy   `json:"github"`
}

func NewEngine(opts EngineOptions) (*Engine, error) {
	dataDir := opts.DataDir
	if dataDir == "" {
		var err error
		dataDir, err = buildinfo.DataDir()
		if err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(filepath.Join(dataDir, "state"), 0o700); err != nil {
		return nil, err
	}
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		return nil, err
	}
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		_ = tel.Shutdown(context.Background())
		return nil, err
	}
	_ = cfg.StartWatching()

	syncMgr := sync.NewManager(dataDir, cfg, tel, opts.SecretStore)
	supMgr, err := supervisor.NewManager(dataDir, cfg, tel, syncMgr.GetSecret, opts.PortScan, opts.PortProbe, opts.ProcScan)
	if err != nil {
		_ = cfg.Close()
		_ = tel.Shutdown(context.Background())
		return nil, err
	}
	history, historyErr := monitor.OpenRingStore(filepath.Join(dataDir, "state", "monitor-history.bin"))
	if historyErr != nil {
		_, span := tel.StartFlow(context.Background(), "加载监视历史快照")
		telemetry.EndSpan(span, historyErr)
	}
	history.StartAutosave(monitor.RingSnapshotInterval)
	supMgr.SetHistoryStore(history)
	placeMgr := placement.NewManager(dataDir, cfg, tel, opts.EnvStore, opts.Media)
	projMgr := projects.NewManager(dataDir, cfg, tel)
	dockerMgr := docker.NewManager(dataDir, tel, placeMgr, opts.DockerRun)
	supMgr.SetDockerInspector(dockerMgr)
	supMgr.SetProjectsManager(projMgr)
	supMgr.SetProjectDirResolver(projMgr.ResolveLocalPathByID)
	dockerMgr.SetContainerGuard(supMgr)
	skillMgr := skills.NewManager(dataDir, opts.HomeDir, opts.BinDir, tel, placeMgr, cfg)
	_, _ = skillMgr.EnsureBootstrapBundle()

	eng := &Engine{
		DataDir:    dataDir,
		Telemetry:  tel,
		Config:     cfg,
		Supervisor: supMgr,
		Placement:  placeMgr,
		Projects:   projMgr,
		Docker:     dockerMgr,
		Sync:       syncMgr,
		Skills:     skillMgr,
		ExtPlugins: extplugin.NewManager(dataDir, tel),
		SSH:        sshbroker.NewManager(dataDir, tel, syncMgr.SecretBackend()),
		History:    history,
		procScan:   opts.ProcScan,

		lockFixtureAllowed: opts.LockFixtureAllowed,
		lockFixtureSignal:  opts.LockFixtureSignal,
	}
	eng.SSH.SetHistoryStore(history)
	eng.Sampler = newSamplingCoordinator(eng)
	eng.Actions = actionrun.New(dataDir, cfg, tel)
	eng.Actions.SetRemoteRunner(eng.SSH)
	eng.SSH.SetConfigSnapshotFn(func() *config.Snapshot {
		s, _ := cfg.Snapshot()
		return s
	})
	eng.SSH.StartBackupScheduler()
	eng.Sampler.RefreshRemoteAlerts()
	go func() {
		rctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		eng.SSH.RestorePersistentTunnels(rctx)
	}()
	// 异步产物测量完成只标记 fleet 过期并合并推送；不能走 Invalidate，
	// 否则会清空刚测好的产物缓存，触发“重扫 → 测不完 → 再异步测 → 再清空”的死循环。
	projMgr.SetOnAsyncUpdate(func() {
		eng.Sampler.MarkStale("fleet")
	})
	return eng, nil
}

func (e *Engine) StartIPC() error {
	srv, err := ipc.StartServer(e.DataDir, e.Telemetry, e.HandleRPC)
	if err != nil {
		return err
	}
	e.IPCServer = srv
	return nil
}

func (e *Engine) Close() error {
	e.closeFastScans()
	spotlightErr := e.closeWorktreeSpotlights()
	if e.Actions != nil {
		e.Actions.Close()
	}
	if e.ExtPlugins != nil {
		_ = e.ExtPlugins.Close()
	}
	if e.Plugins != nil {
		e.Plugins.Close()
	}
	if e.Sampler != nil {
		e.Sampler.Close()
	}
	if e.IPCServer != nil {
		_ = e.IPCServer.Close()
	}
	if e.SSH != nil {
		e.SSH.Close()
	}
	if e.Supervisor != nil {
		_ = e.Supervisor.Close()
	}
	if e.History != nil {
		_ = e.History.Close()
	}
	if e.Config != nil {
		_ = e.Config.Close()
	}
	if e.Telemetry != nil {
		_ = e.Telemetry.Shutdown(context.Background())
	}
	return spotlightErr
}

func (e *Engine) StorageWorkspace(ctx context.Context, freshAudit, measureCaches bool) (StorageWorkspaceView, error) {
	return e.Sampler.GetStorage(ctx, freshAudit, measureCaches)
}

func (e *Engine) computeStorageWorkspace(ctx context.Context, freshAudit, measureCaches bool) (view StorageWorkspaceView, retErr error) {
	ctx, span := e.Telemetry.StartFlow(ctx, "扫描储存分类")
	defer func() { telemetry.EndSpan(span, retErr) }()
	var (
		audit                       placement.PlacementAudit
		audErr                      error
		cacheErr, fleetErr, toolErr error
		caches                      []placement.ToolCacheStatus
		fleet                       []projects.ProjectSummary
		dk                          docker.Inventory
		pre                         placement.DowntimePreflight
		tchains                     []placement.ToolchainItem
		wg                          gosync.WaitGroup
	)

	wg.Add(5)
	go func() {
		defer wg.Done()
		audit, audErr = e.Placement.Audit(ctx, freshAudit)
		pre, _ = e.Placement.PreflightDowntimeMigration(ctx)
	}()
	go func() {
		defer wg.Done()
		caches, cacheErr = e.Placement.InspectToolCaches(ctx, measureCaches)
	}()
	go func() {
		defer wg.Done()
		fleet, _, fleetErr = e.Sampler.GetFleet(ctx, freshAudit)
	}()
	go func() {
		defer wg.Done()
		var dkErr error
		dk, dkErr = e.Docker.Inspect(ctx, "", "engine")
		if dkErr != nil {
			dk, _ = e.Docker.Inspect(ctx, "", "")
		}
	}()
	go func() {
		defer wg.Done()
		tchains, toolErr = e.Placement.InspectToolchains(ctx)
	}()
	wg.Wait()

	if audErr != nil {
		return StorageWorkspaceView{}, audErr
	}
	var artGroups []ProjectArtifactGroup
	for _, p := range fleet {
		if len(p.Artifacts) == 0 {
			continue
		}
		artGroups = append(artGroups, ProjectArtifactGroup{
			ProjectID:   p.ID,
			ProjectName: p.Name,
			Running:     p.RunningCount > 0,
			Entries:     p.Artifacts,
		})
	}
	tasks, _ := e.Placement.ListTasks()
	issues := map[string]string{}
	if cacheErr != nil {
		issues["cache"] = "工具缓存读取失败"
	}
	if fleetErr != nil {
		issues["artifact"] = "构建产物读取失败"
	}
	if toolErr != nil {
		issues["toolchain"] = "工具链读取失败"
	}
	if !dk.Available {
		issues["docker"] = "Docker 分类不可用"
	}
	var roots []placement.UsageRoot
	for _, cache := range caches {
		if !cache.Complete && cache.Available {
			issues["cache"] = "部分工具缓存未扫完"
		}
		if cache.Complete && cache.Available {
			roots = append(roots, placement.UsageRoot{Path: cache.CacheDir, Category: "cache"})
		}
	}
	for _, group := range artGroups {
		for _, item := range group.Entries {
			if !item.Complete {
				issues["artifact"] = "部分构建产物未扫完"
			}
			if item.Complete {
				roots = append(roots, placement.UsageRoot{Path: item.Path, Category: "artifact"})
			}
		}
	}
	seenToolRoots := map[string]struct{}{}
	for _, tc := range tchains {
		if !tc.Installed || tc.ActivePath == "" {
			continue
		}
		if tRoot := inferManagedToolchainDir(tc.ActivePath); tRoot != "" {
			low := strings.ToLower(filepath.Clean(tRoot))
			if _, exists := seenToolRoots[low]; !exists {
				seenToolRoots[low] = struct{}{}
				roots = append(roots, placement.UsageRoot{Path: tRoot, Category: "toolchain"})
			}
		}
	}
	var usage []placement.VolumeUsage
	if measureCaches {
		snapshot, _ := e.Config.Snapshot()
		for _, rule := range projects.AttributionRules(snapshot, "") {
			if rule.Kind == "process" {
				continue
			}
			category := "project-data"
			if rule.Kind == "tool" {
				category = "tool-data"
			}
			roots = append(roots, placement.UsageRoot{Path: rule.Path, Category: category})
		}
		dkBytes := dockerInventoryBytes(dk)
		roots = append(roots, localStorageRoots("")...)
		catCache := loadVolumeCategoryCache(e.DataDir)
		if cachedUsage := cachedCategoriesAsVolumeUsage(catCache, audit.Disks); len(cachedUsage) > 0 {
			usage = cachedUsage
			if volumeCategoryCacheNeedsRefresh(catCache, audit.Disks, time.Now()) {
				e.maybeStartProgressiveVolumeScan(audit.Disks, roots, dkBytes)
			}
		} else {
			usage = placement.MeasureVolumeUsage(ctx, roots)
			usage = append(usage, detectDockerDiskUsage(audit.Disks, dkBytes)...)
			usage = append(usage, measureSpecialSystemFiles(audit.Disks)...)
			e.maybeStartProgressiveVolumeScan(audit.Disks, roots, dkBytes)
		}
	}
	return StorageWorkspaceView{
		VolumeUsage:       usage,
		CategoryScanning:  e.volScanRunning.Load(),
		ScanIssues:        issues,
		ScannedAt:         time.Now().UTC().Format(time.RFC3339Nano),
		Placement:         audit,
		ToolCaches:        caches,
		Toolchains:        tchains,
		Artifacts:         artGroups,
		Docker:            dk,
		Tasks:             tasks,
		Preflight:         pre,
		RelocationBackups: e.Placement.ListRelocationBackups(),
	}, nil
}

func (e *Engine) FleetWorkspace(ctx context.Context) ([]projects.ProjectSummary, []config.AgentCommandSpec, error) {
	return e.Sampler.GetFleet(ctx, false)
}

func (e *Engine) computeFleetWorkspace(ctx context.Context) ([]projects.ProjectSummary, []config.AgentCommandSpec, error) {
	lockedPaths, _ := e.Placement.ActiveLockedPaths()
	// 目录/git 扫描可能耗时数秒；先扫舰队骨架，最后再取新鲜运行态填 running_count，避免把扫描开始前的过渡态写进缓存。
	fleet, err := e.Projects.ScanFleet(ctx, map[string]int{}, lockedPaths)
	if err != nil {
		return nil, nil, err
	}
	rt, _ := e.Sampler.GetRuntime(ctx, true)
	runningByProj := map[string]int{}
	for _, s := range rt.ManagedServices {
		if s.Running {
			runningByProj[s.ProjectID]++
		}
	}
	for i := range fleet {
		fleet[i].RunningCount = runningByProj[fleet[i].ID]
	}
	projects.SortFleet(fleet)
	snap, _ := e.Config.Snapshot()
	return fleet, snap.Agents, nil
}

func (e *Engine) SyncWorkspace(ctx context.Context) (SyncWorkspaceView, error) {
	return e.Sampler.GetSync(ctx, false)
}

func (e *Engine) computeSyncWorkspace(ctx context.Context) (SyncWorkspaceView, error) {
	snap, diags := e.Config.Snapshot()
	syncSt, _ := e.Sync.Status(ctx)
	restorePlan, _ := e.Sync.Restore(ctx, false, safety.ConfirmToken{}, nil)
	skillSt, _ := e.Skills.Status()
	journals, _ := safety.ListJournals(e.DataDir, 30)
	return SyncWorkspaceView{
		Explained:   snap.Explained,
		Diagnostics: nonNilDiags(diags),
		Sync:        syncSt,
		RestorePlan: restorePlan,
		Skills:      skillSt,
		Journals:    journals,
		Worktree:    snap.Worktree,
		GitHub:      snap.GitHub,
	}, nil
}

func nonNilDiags(d []config.ConfigDiagnostic) []config.ConfigDiagnostic {
	if d == nil {
		return []config.ConfigDiagnostic{}
	}
	return d
}

func inferManagedToolchainDir(activeExe string) string {
	clean := filepath.Clean(activeExe)
	low := strings.ToLower(filepath.ToSlash(clean))
	markers := []string{"/mise/installs/", "/scoop/apps/", "/.rustup/toolchains/", "/.cargo/", "/.nvm/", "/fnm/", "/.pyenv/", "/.volta/", "/cellar/"}
	matched := false
	for _, m := range markers {
		if strings.Contains(low, m) {
			matched = true
			break
		}
	}
	if !matched {
		return ""
	}
	parent := filepath.Dir(clean)
	if strings.EqualFold(filepath.Base(parent), "bin") {
		parent = filepath.Dir(parent)
	}
	return parent
}

func dockerInventoryBytes(dk docker.Inventory) uint64 {
	if !dk.Available {
		return 0
	}
	var sum uint64
	for _, img := range dk.Images {
		if img.LogicalBytes > 0 {
			sum += uint64(img.LogicalBytes)
		}
	}
	if dk.BuildCache != nil && dk.BuildCache.TotalBytes > 0 {
		sum += uint64(dk.BuildCache.TotalBytes)
	}
	return sum
}

func detectDockerDiskUsage(disks []placement.DiskGauge, dockerFallbackBytes uint64) []placement.VolumeUsage {
	var candidates []string
	if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
		candidates = append(candidates,
			filepath.Join(localApp, "Docker", "wsl", "disk", "docker_data.vhdx"),
			filepath.Join(localApp, "Docker", "wsl", "data", "ext4.vhdx"),
			filepath.Join(localApp, "Docker", "wsl", "main", "ext4.vhdx"),
		)
	}
	if runtime.GOOS == "darwin" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			// Check OrbStack / Colima outside ~/Library/Containers so macOS 15 does not prompt
			// "access data from other apps" when probing Docker Desktop's sandbox container.
			candidates = append(candidates,
				filepath.Join(home, ".orbstack", "data", "data.img"),
				filepath.Join(home, ".orbstack", "data", "orbstack.qcow2"),
			)
			if colimaMatches, gErr := filepath.Glob(filepath.Join(home, ".colima", "_lima", "*", "diffdisk")); gErr == nil {
				candidates = append(candidates, colimaMatches...)
			}
		}
	}
	seenReal := map[string]struct{}{}
	var out []placement.VolumeUsage
	for _, cand := range candidates {
		real, err := filepath.EvalSymlinks(cand)
		if err != nil || real == "" {
			continue
		}
		key := strings.ToLower(filepath.Clean(real))
		if _, ok := seenReal[key]; ok {
			continue
		}
		st, err := os.Stat(real)
		if err != nil || st.IsDir() || st.Size() <= 0 {
			continue
		}
		seenReal[key] = struct{}{}
		mount := "/"
		if vol := filepath.VolumeName(real); vol != "" {
			mount = strings.ToUpper(vol) + `\`
		}
		sizeBytes := allocatedFileSize(st)
		if sizeBytes == 0 {
			continue
		}
		for _, d := range disks {
			dMount := strings.TrimRight(strings.ToUpper(d.Mount), `\/`)
			mTrim := strings.TrimRight(strings.ToUpper(mount), `\/`)
			if dMount == mTrim {
				used := uint64(0)
				if d.TotalBytes > d.FreeBytes {
					used = uint64(d.TotalBytes - d.FreeBytes)
				}
				if used > 0 && sizeBytes < used {
					out = append(out, placement.VolumeUsage{
						Mount:    d.Mount,
						Source:   real,
						Category: "docker",
						Bytes:    sizeBytes,
					})
				}
				break
			}
		}
	}
	if len(out) == 0 && dockerFallbackBytes > 0 && runtime.GOOS == "darwin" {
		for _, d := range disks {
			if d.Mount == "/" {
				used := uint64(0)
				if d.TotalBytes > d.FreeBytes {
					used = uint64(d.TotalBytes - d.FreeBytes)
				}
				if used > 0 && dockerFallbackBytes < used {
					out = append(out, placement.VolumeUsage{
						Mount:    d.Mount,
						Source:   "docker-daemon",
						Category: "docker",
						Bytes:    dockerFallbackBytes,
					})
				}
				break
			}
		}
	}
	return out
}

func (e *Engine) CheckRestorePlacement(ctx context.Context) error {
	audit, err := e.Placement.Audit(ctx, true)
	if err != nil {
		return err
	}
	if audit.HotRoot == "" || audit.HotFreeGB < 0 || audit.HotFreeGB < audit.MinFreeGB {
		return safety.NewBlockedError("restore_storage", "请先配置热目录并确认磁盘余量")
	}
	return nil
}

func (e *Engine) HandleRPC(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	category := activityCategory(method, raw)
	if category != "" && e.Actions != nil {
		var target struct {
			ProjectID string `json:"project_id"`
		}
		_ = json.Unmarshal(raw, &target)
		return e.Actions.RecordOperation(ctx, category, method, activityTitle(method), target.ProjectID, func() (any, error) {
			return e.dispatchRPC(ctx, method, raw)
		})
	}
	return e.dispatchRPC(ctx, method, raw)
}

func (e *Engine) RequireExtPluginEnabled(id string) error {
	if e.ExtPlugins == nil {
		return safety.NewBlockedError("plugin_disabled", "请先在插件页启用对应官方插件")
	}
	ov := e.ExtPlugins.Overview()
	for _, p := range ov.Plugins {
		if p.ID == id && p.Enabled {
			return nil
		}
	}
	return safety.NewBlockedError("plugin_disabled", "请先在插件页启用对应官方插件")
}

func (e *Engine) InspectProjectGitGraph(ctx context.Context, projectDir, branch string, limit int) ([]projects.GitCommitNode, error) {
	return e.Projects.InspectGitGraph(ctx, projectDir, branch, limit)
}

func (e *Engine) InspectProjectGitGraphPage(ctx context.Context, projectDir, branch string, limit, skip int) ([]projects.GitCommitNode, error) {
	return e.Projects.InspectGitGraphPage(ctx, projectDir, branch, limit, skip)
}

func (e *Engine) InspectProjectGitCommit(ctx context.Context, projectDir, hash string) (projects.GitCommitDetail, error) {
	return e.Projects.InspectGitCommit(ctx, projectDir, hash)
}

func (e *Engine) InspectProjectDatabase(ctx context.Context, projectDir string) (dbview.Overview, error) {
	if err := e.RequireExtPluginEnabled("dbview"); err != nil {
		return dbview.Overview{}, err
	}
	return dbview.Inspect(ctx, e.Telemetry, projectDir)
}

func (e *Engine) PreviewProjectDatabaseTable(ctx context.Context, projectDir, schemaName, tableName string, limit int) (dbview.TablePreview, error) {
	if err := e.RequireExtPluginEnabled("dbview"); err != nil {
		return dbview.TablePreview{}, err
	}
	return dbview.PreviewTable(ctx, e.Telemetry, projectDir, schemaName, tableName, limit)
}

func (e *Engine) PreviewProjectDatabaseTablePage(ctx context.Context, projectDir, schemaName, tableName string, limit, offset int) (dbview.TablePreview, error) {
	if err := e.RequireExtPluginEnabled("dbview"); err != nil {
		return dbview.TablePreview{}, err
	}
	return dbview.PreviewTablePage(ctx, e.Telemetry, projectDir, schemaName, tableName, limit, offset)
}

func dec(raw json.RawMessage, out any) error {
	if len(raw) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return safety.NewInvalidError("参数格式无效: " + err.Error())
	}
	return nil
}

func (e *Engine) SuggestProjectServices(ctx context.Context, dir string) ([]projects.ServiceCandidate, error) {
	ctx, span := e.Telemetry.StartFlow(ctx, "推断项目服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()
	cands, err := e.Projects.SuggestServices(ctx, dir)
	retErr = err
	res := "ok"
	if err != nil {
		res = "error"
	}
	e.Telemetry.Audit(ctx, "推断项目服务", "suggest_services", dir, res, nil)
	return cands, err
}

func (e *Engine) SaveProjectService(ctx context.Context, projectID, localPath, serviceName string, spec config.ServiceSpec, tok safety.ConfirmToken) (config.ResolvedProject, error) {
	ctx, span := e.Telemetry.StartFlow(ctx, "保存项目服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()
	if err := safety.RequireConfirmed(tok, "保存项目服务配置"); err != nil {
		retErr = err
		return config.ResolvedProject{}, err
	}
	rp, err := e.Projects.EnsureRegistered(ctx, projectID, localPath, tok)
	if err != nil {
		retErr = err
		return config.ResolvedProject{}, err
	}
	saved, err := e.Config.SaveProjectService(ctx, rp.Project.ID, serviceName, spec, tok)
	retErr = err
	res := "ok"
	if err != nil {
		res = "error"
	} else if e.Sampler != nil {
		e.Sampler.Invalidate("fleet", "runtime", "sync")
	}
	e.Telemetry.Audit(ctx, "保存项目服务", "service_save", rp.Project.ID+"/"+serviceName, res, nil)
	return saved, err
}

func (e *Engine) PatchProjectService(ctx context.Context, projectID, localPath, serviceName string, patch config.ServiceSpecPatch, tok safety.ConfirmToken) (config.ResolvedProject, error) {
	ctx, span := e.Telemetry.StartFlow(ctx, "增量更新项目服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()
	if err := safety.RequireConfirmed(tok, "保存项目服务配置"); err != nil {
		retErr = err
		return config.ResolvedProject{}, err
	}
	rp, err := e.Projects.EnsureRegistered(ctx, projectID, localPath, tok)
	if err != nil {
		retErr = err
		return config.ResolvedProject{}, err
	}
	saved, err := e.Config.PatchProjectService(ctx, rp.Project.ID, serviceName, patch, tok)
	retErr = err
	res := "ok"
	if err != nil {
		res = "error"
	} else if e.Sampler != nil {
		e.Sampler.Invalidate("fleet", "runtime", "sync")
	}
	e.Telemetry.Audit(ctx, "增量更新项目服务", "service_patch", rp.Project.ID+"/"+serviceName, res, nil)
	return saved, err
}

func (e *Engine) DeleteProjectService(ctx context.Context, projectID, serviceName string, tok safety.ConfirmToken) (config.ResolvedProject, error) {
	ctx, span := e.Telemetry.StartFlow(ctx, "删除项目服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()
	if err := safety.RequireConfirmed(tok, "删除项目服务配置"); err != nil {
		retErr = err
		return config.ResolvedProject{}, err
	}
	saved, err := e.Config.DeleteProjectService(ctx, projectID, serviceName, tok)
	retErr = err
	res := "ok"
	if err != nil {
		res = "error"
	} else if e.Sampler != nil {
		e.Sampler.Invalidate("fleet", "runtime", "sync")
	}
	e.Telemetry.Audit(ctx, "删除项目服务", "service_delete", projectID+"/"+serviceName, res, nil)
	return saved, err
}

func (e *Engine) AdoptAndRestartService(ctx context.Context, id safety.ProcessIdentity, projectName, localPath, serviceName, cmdStr string, port int, tok safety.ConfirmToken) (supervisor.RuntimeSnapshot, error) {
	ctx, span := e.Telemetry.StartFlow(ctx, "停止并接管未登记进程")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()
	snap, err := e.Supervisor.AdoptAndRestartUnregistered(ctx, id, projectName, localPath, serviceName, cmdStr, port, tok)
	retErr = err
	res := "ok"
	if err != nil {
		res = "error"
	} else if e.Sampler != nil {
		e.Sampler.Invalidate("runtime", "fleet", "sync")
	}
	e.Telemetry.Audit(ctx, "停止并接管未登记进程", "adopt_and_restart", serviceName, res, map[string]string{
		"pid": fmt.Sprintf("%d", id.PID),
	})
	return snap, err
}

func (e *Engine) StartProjectZeroConfig(ctx context.Context, projectID string, services []string, tok safety.ConfirmToken) error {
	return e.startProjectZeroConfigInternal(ctx, projectID, services, nil, tok)
}

func (e *Engine) StartProjectWithOverrides(ctx context.Context, projectID string, services []string, portOverrides map[string]int, tok safety.ConfirmToken) (supervisor.RuntimeSnapshot, error) {
	ctx, span := e.Telemetry.StartFlow(ctx, "覆盖端口启动服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()
	err := e.startProjectZeroConfigInternal(ctx, projectID, services, portOverrides, tok)
	retErr = err
	res := "ok"
	if err != nil {
		res = "error"
		e.Telemetry.Audit(ctx, "覆盖端口启动服务", "start_overrides", projectID, res, nil)
		return supervisor.RuntimeSnapshot{}, err
	}
	e.Telemetry.Audit(ctx, "覆盖端口启动服务", "start_overrides", projectID, res, nil)
	if e.Sampler != nil {
		e.Sampler.Invalidate("runtime", "fleet")
	}
	return e.Supervisor.RuntimeOverview(ctx)
}

func (e *Engine) startProjectZeroConfigInternal(ctx context.Context, projectID string, services []string, portOverrides map[string]int, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "启动项目服务"); err != nil {
		return err
	}
	rp, err := e.Projects.EnsureRegistered(ctx, projectID, "", tok)
	if err != nil {
		return err
	}
	effectiveID := rp.Project.ID
	if len(rp.Project.Services) == 0 && len(services) == 0 {
		candidates, sErr := e.Projects.SuggestServices(ctx, rp.Project.LocalPath)
		if sErr == nil && len(candidates) > 0 {
			best := candidates[0]
			spec := config.ServiceSpec{
				Command:       best.Command,
				WorkingSubdir: best.WorkingSubdir,
				Port:          best.Port,
				ReadyHTTP:     best.ReadyHTTP,
				ReadyTCP:      best.ReadyTCP,
			}
			rp, err = e.Config.SaveProjectService(ctx, effectiveID, best.Name, spec, tok)
			if err != nil {
				return err
			}
			if e.Sampler != nil {
				e.Sampler.Invalidate("fleet", "sync")
			}
		}
	}
	if len(portOverrides) > 0 {
		return e.Supervisor.StartProjectWithOverrides(ctx, effectiveID, services, portOverrides, tok)
	}
	return e.Supervisor.StartProject(ctx, effectiveID, services, tok)
}
