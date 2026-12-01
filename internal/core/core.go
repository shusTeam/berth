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
	Actions    *actionrun.Manager

	hookMu         gosync.RWMutex
	onShowWindow   func(target string)
	onHandover     func()
	volScanRunning atomic.Bool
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
	Explained   []config.ExplainedField   `json:"explained"`
	Diagnostics []config.ConfigDiagnostic `json:"diagnostics"`
	Sync        sync.SyncStatus           `json:"sync"`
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
	placeMgr := placement.NewManager(dataDir, cfg, tel, opts.EnvStore, opts.Media)
	projMgr := projects.NewManager(dataDir, cfg, tel)
	dockerMgr := docker.NewManager(dataDir, tel, placeMgr, opts.DockerRun)
	supMgr.SetDockerInspector(dockerMgr)
	supMgr.SetProjectsManager(projMgr)
	supMgr.SetProjectDirResolver(projMgr.ResolveLocalPathByID)
	dockerMgr.SetContainerGuard(supMgr)
	skillMgr := skills.NewManager(dataDir, opts.HomeDir, opts.BinDir, tel, placeMgr)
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
	}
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
	if e.Actions != nil {
		e.Actions.Close()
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
	if e.Config != nil {
		_ = e.Config.Close()
	}
	if e.Telemetry != nil {
		_ = e.Telemetry.Shutdown(context.Background())
	}
	return nil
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
		home, _ := os.UserHomeDir()
		roots = append(roots, localStorageRoots(home)...)
		catCache := loadVolumeCategoryCache(e.DataDir)
		if cachedUsage := cachedCategoriesAsVolumeUsage(catCache, audit.Disks); len(cachedUsage) > 0 {
			usage = cachedUsage
			if volumeCategoryCacheNeedsRefresh(catCache, audit.Disks, time.Now()) {
				e.maybeStartProgressiveVolumeScan(audit.Disks, roots)
			}
		} else {
			usage = placement.MeasureVolumeUsage(ctx, roots)
			usage = append(usage, detectDockerDiskUsage(audit.Disks)...)
			usage = append(usage, measureSpecialSystemFiles(audit.Disks)...)
			e.maybeStartProgressiveVolumeScan(audit.Disks, roots)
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

func detectDockerDiskUsage(disks []placement.DiskGauge) []placement.VolumeUsage {
	var candidates []string
	if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
		candidates = append(candidates,
			filepath.Join(localApp, "Docker", "wsl", "disk", "docker_data.vhdx"),
			filepath.Join(localApp, "Docker", "wsl", "data", "ext4.vhdx"),
			filepath.Join(localApp, "Docker", "wsl", "main", "ext4.vhdx"),
		)
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates = append(candidates,
			filepath.Join(home, "Library", "Containers", "com.docker.docker", "Data", "vms", "0", "data", "Docker.raw"),
		)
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
		sizeBytes := uint64(st.Size())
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

func (e *Engine) dispatchRPC(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "runtime.tasks":
		return e.TaskManager(ctx)
	case "jobs.cancel", "jobs.approvals", "jobs.approval.resolve", "space.deep_scan",
		"ssh.pool_stats", "ssh.inspect", "ssh.probe", "ssh.probes", "ssh.discover", "ssh.import_config", "ssh.note", "ssh.trust",
		"ssh.session.grant", "ssh.session.revoke", "ssh.deploy_key",
		"ssh.recipes.list", "ssh.recipe.run", "ssh.recipe.rollback",
		"ssh.sftp.ls", "ssh.sftp.read", "ssh.sftp.write", "ssh.sftp.upload", "ssh.sftp.download",
		"ssh.sftp.mkdir", "ssh.sftp.rename", "ssh.sftp.remove", "ssh.sftp.chmod", "ssh.push_run",
		"ssh.harden.suggest_port", "ssh.harden.apply", "ssh.harden.finalize", "ssh.harden.revert", "ssh.sudo.save",
		"ssh.tunnel.list", "ssh.tunnel.start", "ssh.tunnel.stop",
		"ssh.keys.list", "ssh.known_hosts.list", "ssh.known_hosts.remove",
		"openers.list", "openers.save", "openers.launch", "activity.policy.get", "activity.policy.save", "process.ignore.set", "projects.archive", "projects.delete_lifecycle", "github.repos", "github.starred", "github.repo.mutate", "github.scope.refresh":
		return e.handleRedesignRPC(ctx, method, raw)
	case "ssh.group.rename", "ssh.terminals.list", "ssh.workspace.get", "ssh.workspace.save",
		"ssh.panel.inspect", "ssh.panel.control", "ssh.assets.get", "ssh.assets.save", "ssh.assets.discover_agent",
		"ssh.stacks.list", "ssh.stacks.files", "ssh.stacks.save", "ssh.stacks.control", "ssh.stacks.create", "ssh.docker.prune",
		"ssh.sites.list", "ssh.sites.save", "ssh.sites.create_proxy",
		"ssh.procs.list", "ssh.procs.kill", "ssh.firewall.inspect", "ssh.firewall.apply", "ssh.system.tune", "ssh.sftp.search",
		"ssh.cron.list", "ssh.cron.mutate",
		"ssh.backup.list", "ssh.backup.save", "ssh.backup.delete", "ssh.backup.snapshots", "ssh.backup.run", "ssh.backup.restore",
		"ssh.migrate.inspect", "ssh.migrate.run",
		"project.release.template", "project.release.rollback":
		return e.handleSSHOpsAndReleaseRPC(ctx, method, raw)
	case "project.action.preview", "project.action.start", "project.action.runs", "project.action.get", "project.action.logs", "project.extension.list", "project.extension.import", "project.extension.check", "project.extension.read", "project.attribution.preview", "project.worktrees", "project.backups", "project.worktree.add", "project.worktree.archive":
		return e.handleProjectActionRPC(ctx, method, raw)
	case "ping", "version":
		ep := ""
		if e.IPCServer != nil {
			ep = e.IPCServer.Endpoint()
		}
		exePath, binHash := SelfBinaryIdentity()
		return map[string]any{
			"version":       buildinfo.Version,
			"commit":        buildinfo.Commit,
			"data_dir":      e.DataDir,
			"ipc_endpoint":  ep,
			"pid":           os.Getpid(),
			"exe_path":      exePath,
			"binary_sha256": binHash,
		}, nil

	case "daemon.show_window":
		var p struct {
			Target string `json:"target"`
		}
		if len(raw) > 0 {
			_ = json.Unmarshal(raw, &p)
		}
		e.hookMu.RLock()
		fn := e.onShowWindow
		e.hookMu.RUnlock()
		if fn != nil {
			go fn(p.Target)
		}
		return map[string]any{"ok": true}, nil

	case "daemon.handover":
		e.hookMu.RLock()
		fn := e.onHandover
		e.hookMu.RUnlock()
		if fn == nil {
			return nil, safety.NewBlockedError("handover_unsupported", "当前守护实例未挂载界面退位处理器")
		}
		time.AfterFunc(40*time.Millisecond, fn)
		return map[string]any{"ok": true, "pid": os.Getpid()}, nil

	case "runtime.overview":
		return e.Supervisor.RuntimeOverview(ctx)

	case "plugins.list":
		return e.PluginStates(), nil
	case "plugins.set":
		var p struct {
			ID      string              `json:"id"`
			Enabled *bool               `json:"enabled"`
			Config  map[string]any      `json:"config"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SetPlugin(ctx, p.ID, p.Enabled, p.Config, p.Confirm)

	case "monitor.snapshot":
		var p struct {
			Top int `json:"top"`
		}
		if len(raw) > 0 {
			if err := dec(raw, &p); err != nil {
				return nil, err
			}
		}
		return e.MonitorView(ctx, p.Top), nil

	case "service.start":
		var p struct {
			ProjectID string              `json:"project_id"`
			Services  []string            `json:"services"`
			Confirm   safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.StartProjectZeroConfig(ctx, p.ProjectID, p.Services, p.Confirm); err != nil {
			return nil, err
		}
		e.Sampler.Invalidate("runtime", "fleet")
		return e.Supervisor.RuntimeOverview(ctx)

	case "service.start_overrides":
		var p struct {
			ProjectID     string              `json:"project_id"`
			Services      []string            `json:"services"`
			PortOverrides map[string]int      `json:"port_overrides"`
			Confirm       safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.StartProjectWithOverrides(ctx, p.ProjectID, p.Services, p.PortOverrides, p.Confirm)

	case "service.save":
		var p struct {
			ProjectID   string              `json:"project_id"`
			LocalPath   string              `json:"local_path"`
			ServiceName string              `json:"service_name"`
			Spec        config.ServiceSpec  `json:"spec"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SaveProjectService(ctx, p.ProjectID, p.LocalPath, p.ServiceName, p.Spec, p.Confirm)

	case "service.delete":
		var p struct {
			ProjectID   string              `json:"project_id"`
			ServiceName string              `json:"service_name"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.DeleteProjectService(ctx, p.ProjectID, p.ServiceName, p.Confirm)

	case "service.adopt_and_restart":
		var p struct {
			Identity    safety.ProcessIdentity `json:"identity"`
			ProjectName string                 `json:"project_name"`
			LocalPath   string                 `json:"local_path"`
			ServiceName string                 `json:"service_name"`
			Command     string                 `json:"command"`
			Port        int                    `json:"port"`
			Confirm     safety.ConfirmToken    `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.AdoptAndRestartService(ctx, p.Identity, p.ProjectName, p.LocalPath, p.ServiceName, p.Command, p.Port, p.Confirm)

	case "service.stop_project":
		var p struct {
			ProjectID string              `json:"project_id"`
			Confirm   safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.Supervisor.StopProject(ctx, p.ProjectID, p.Confirm); err != nil {
			return nil, err
		}
		e.Sampler.Invalidate("runtime", "fleet")
		return map[string]any{"stopped": p.ProjectID}, nil

	case "service.stop":
		var p struct {
			ProjectID string              `json:"project_id"`
			Service   string              `json:"service"`
			Confirm   safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.Supervisor.StopService(ctx, p.ProjectID, p.Service, p.Confirm); err != nil {
			return nil, err
		}
		e.Sampler.Invalidate("runtime", "fleet")
		return map[string]any{"stopped": p.ProjectID + "/" + p.Service}, nil

	case "service.restart":
		var p struct {
			ProjectID string              `json:"project_id"`
			Service   string              `json:"service"`
			Confirm   safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.Supervisor.RestartService(ctx, p.ProjectID, p.Service, p.Confirm); err != nil {
			return nil, err
		}
		e.Sampler.Invalidate("runtime", "fleet")
		return map[string]any{"restarted": p.ProjectID + "/" + p.Service}, nil

	case "service.logs":
		var p struct {
			ProjectID string `json:"project_id"`
			Service   string `json:"service"`
			Limit     int    `json:"limit"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		lines, err := e.Supervisor.ServiceLogs(p.ProjectID, p.Service, p.Limit)
		if err != nil {
			return nil, err
		}
		return map[string]any{"lines": lines}, nil

	case "service.approve_command":
		var p struct {
			Scope      string              `json:"scope"`
			ProjectID  string              `json:"project_id"`
			Service    string              `json:"service"`
			Command    string              `json:"command"`
			WorkingDir string              `json:"working_dir"`
			Confirm    safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return safety.ApproveCommand(e.DataDir, p.Scope, p.ProjectID, p.Service, p.Command, p.WorkingDir, p.Confirm)

	case "service.stop_unregistered":
		var p struct {
			Identity safety.ProcessIdentity `json:"identity"`
			Confirm  safety.ConfirmToken    `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.Supervisor.StopUnregisteredProcess(ctx, p.Identity, p.Confirm); err != nil {
			return nil, err
		}
		e.Sampler.Invalidate("runtime")
		return map[string]any{"stopped_pid": p.Identity.PID}, nil

	case "service.adopt_unregistered":
		var p struct {
			ProjectName string              `json:"project_name"`
			LocalPath   string              `json:"local_path"`
			ServiceName string              `json:"service_name"`
			Command     string              `json:"command"`
			Port        int                 `json:"port"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Supervisor.AdoptUnregisteredService(ctx, p.ProjectName, p.LocalPath, p.ServiceName, p.Command, p.Port, p.Confirm)

	case "placement.audit":
		var p struct {
			Fresh bool `json:"fresh"`
		}
		_ = dec(raw, &p)
		return e.Placement.Audit(ctx, p.Fresh)

	case "placement.apply":
		var p struct {
			Accept       []string            `json:"accept"`
			Decline      []string            `json:"decline"`
			HotRoot      string              `json:"hot_root"`
			MinFreeGB    float64             `json:"min_free_gb"`
			OldCacheMode string              `json:"old_cache_mode"`
			Confirm      safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.ApplyWithMode(ctx, p.Accept, p.Decline, p.HotRoot, p.MinFreeGB, p.OldCacheMode, p.Confirm)

	case "placement.clean_path":
		var p struct {
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.CleanUserPath(ctx, p.Confirm)

	case "placement.clean_env":
		var p struct {
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.CleanUserEnvDuplicates(ctx, p.Confirm)

	case "placement.path_remove":
		var p struct {
			Entry   string              `json:"entry"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.RemoveUserPathEntry(ctx, p.Entry, p.Confirm)

	case "placement.fix_wslconfig":
		var p struct {
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.FixWSLConfig(ctx, p.Confirm)

	case "placement.machine_path_script":
		return e.Placement.GenerateMachinePathScript()

	case "placement.toolchains":
		return e.Placement.InspectToolchains(ctx)

	case "placement.relocate":
		var p struct {
			Src     string              `json:"src"`
			Dst     string              `json:"dst"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if dstClean := strings.TrimSpace(p.Dst); dstClean != "" {
			if st, lErr := os.Lstat(dstClean); lErr == nil {
				if st.Mode()&os.ModeSymlink != 0 {
					return nil, safety.NewBlockedError("dst_is_link", "迁移目标已存在符号链接或目录联接，拒绝覆盖: "+dstClean)
				}
				if _, rErr := os.Readlink(dstClean); rErr == nil {
					return nil, safety.NewBlockedError("dst_is_link", "迁移目标已存在符号链接或目录联接，拒绝覆盖: "+dstClean)
				}
			}
		}
		return e.Placement.RelocateDirectory(ctx, p.Src, p.Dst, p.Confirm)

	case "placement.plan_relocation":
		var p struct{ Source, Destination string }
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.PlanRelocation(ctx, p.Source, p.Destination)
	case "placement.apply_relocation":
		var p struct {
			Plan    placement.RelocationPlan
			Confirm safety.ConfirmToken
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.StartRelocation(ctx, p.Plan, p.Confirm, "CLI")
	case "placement.trash_backup":
		var p struct {
			Operation string
			Confirm   safety.ConfirmToken
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return nil, e.Placement.TrashRelocationBackup(ctx, p.Operation, p.Confirm)
	case "placement.mise_install", "placement.mise_use":
		var p struct {
			Spec    string
			Confirm safety.ConfirmToken
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if method == "placement.mise_use" {
			return e.Placement.MiseUse(ctx, p.Spec, p.Confirm)
		}
		return e.Placement.MiseInstall(ctx, p.Spec, p.Confirm)
	case "placement.preflight":
		return e.Placement.PreflightDowntimeMigration(ctx)

	case "placement.memory":
		return e.Placement.SampleMemory(ctx)

	case "placement.migrate_legacy":
		var p struct {
			LegacyDir string              `json:"legacy_dir"`
			Confirm   safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.ImportLegacyDevEnvironment(ctx, p.LegacyDir, p.Confirm)

	case "task.layout":
		var p struct {
			TaskID string `json:"task_id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.TaskLayout(p.TaskID)

	case "task.register":
		var p placement.TaskRegistration
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.RegisterTask(ctx, p)

	case "task.release":
		var p struct {
			TaskID string `json:"task_id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.ReleaseTask(ctx, p.TaskID)

	case "task.list":
		return e.Placement.ListTasks()

	case "cache.inspect":
		var p struct {
			Measure bool `json:"measure"`
		}
		_ = dec(raw, &p)
		return e.Placement.InspectToolCaches(ctx, p.Measure)

	case "cache.plan":
		var p struct {
			Tool string `json:"tool"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.PlanToolCacheCleanup(ctx, p.Tool)

	case "cache.apply":
		var p struct {
			Plan    *safety.StoredPlan  `json:"plan"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Placement.ApplyToolCacheCleanup(ctx, p.Plan, p.Confirm)

	case "projects.fleet":
		fleet, agents, err := e.FleetWorkspace(ctx)
		if err != nil {
			return nil, err
		}
		snap, _ := e.Config.Snapshot()
		return map[string]any{
			"projects":   fleet,
			"agents":     agents,
			"scan_roots": config.EffectiveScanRoots(snap),
		}, nil

	case "projects.set_logo":
		var p struct {
			ProjectID string              `json:"project_id"`
			Logo      string              `json:"logo"`
			Declined  bool                `json:"declined"`
			Confirm   safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.Config.SetProjectLogo(ctx, p.ProjectID, p.Logo, p.Declined, p.Confirm); err != nil {
			return nil, err
		}
		projects.ClearProjectLogoCache(e.DataDir, p.ProjectID)
		e.Sampler.Invalidate("fleet")
		snap, _ := e.Config.Snapshot()
		var resolved projects.ProjectLogoInfo
		if snap != nil {
			if rp, ok := snap.Projects[p.ProjectID]; ok {
				resolved = projects.ResolveProjectLogo(e.DataDir, rp.Project.ID, rp.Project.LocalPath, rp.Project.Logo, rp.Project.LogoDeclined)
			}
		}
		return map[string]any{
			"project_id":  p.ProjectID,
			"logo_status": resolved.Status,
			"logo_source": resolved.Source,
		}, nil

	case "projects.scan":
		var p struct {
			Dir       string              `json:"dir"`
			Depth     int                 `json:"depth"`
			ImportAll bool                `json:"import_all"`
			AddRoot   bool                `json:"add_root"`
			Confirm   safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		scanRes, err := e.Projects.ScanFolder(ctx, p.Dir, p.Depth)
		if err != nil {
			return nil, err
		}
		if p.ImportAll || p.AddRoot {
			var dirs []string
			if p.ImportAll {
				for _, c := range scanRes.Candidates {
					dirs = append(dirs, c.Directory)
				}
			}
			addRoot := ""
			if p.AddRoot {
				addRoot = scanRes.RootDir
			}
			imported, impErr := e.Projects.ImportDirectories(ctx, projects.ImportDirsRequest{
				Dirs:        dirs,
				AddScanRoot: addRoot,
			}, p.Confirm)
			if impErr != nil {
				return nil, impErr
			}
			e.Sampler.Invalidate("fleet", "runtime", "storage", "sync")
			return map[string]any{"scan": scanRes, "imported": imported}, nil
		}
		return scanRes, nil

	case "projects.scan_roots":
		var p struct {
			Add     string              `json:"add"`
			Remove  string              `json:"remove"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if len(raw) > 0 {
			if err := dec(raw, &p); err != nil {
				return nil, err
			}
		}
		if strings.TrimSpace(p.Add) == "" && strings.TrimSpace(p.Remove) == "" {
			snap, _ := e.Config.Snapshot()
			return map[string]any{"scan_roots": config.EffectiveScanRoots(snap)}, nil
		}
		roots, err := e.Config.UpdateScanRoots(ctx, p.Add, p.Remove, p.Confirm)
		if err != nil {
			return nil, err
		}
		e.Projects.RefreshIndex(ctx)
		e.Sampler.Invalidate("fleet", "storage", "sync")
		return map[string]any{"scan_roots": roots}, nil

	case "projects.inspect":
		var p struct {
			Dir string `json:"dir"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Projects.InspectDirectory(ctx, p.Dir)

	case "projects.suggest_services":
		var p struct {
			Dir string `json:"dir"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SuggestProjectServices(ctx, p.Dir)

	case "projects.import":
		var p struct {
			Layer       config.LayerName    `json:"layer"`
			RawTOML     string              `json:"raw_toml"`
			Dir         string              `json:"dir"`
			Dirs        []string            `json:"dirs"`
			Name        string              `json:"name"`
			Kind        string              `json:"kind"`
			ServiceName string              `json:"service_name"`
			Command     string              `json:"command"`
			Port        int                 `json:"port"`
			PreviewURL  string              `json:"preview_url"`
			AddScanRoot string              `json:"add_scan_root"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if strings.TrimSpace(p.RawTOML) != "" {
			if p.Layer == "" {
				p.Layer = config.LayerProject
			}
			pf, dst, err := e.Config.ImportProject(ctx, p.Layer, []byte(p.RawTOML), p.Confirm)
			if err != nil {
				return nil, err
			}
			e.Projects.RefreshIndex(ctx)
			e.Sampler.Invalidate("fleet", "runtime", "sync")
			return map[string]any{"project": pf, "saved_to": dst}, nil
		}
		dirs := p.Dirs
		if strings.TrimSpace(p.Dir) != "" {
			dirs = append(dirs, p.Dir)
		}
		saved, err := e.Projects.ImportDirectories(ctx, projects.ImportDirsRequest{
			Dirs:        dirs,
			Layer:       p.Layer,
			Name:        p.Name,
			Kind:        p.Kind,
			ServiceName: p.ServiceName,
			Command:     p.Command,
			Port:        p.Port,
			PreviewURL:  p.PreviewURL,
			AddScanRoot: p.AddScanRoot,
		}, p.Confirm)
		if err != nil {
			return nil, err
		}
		e.Sampler.Invalidate("fleet", "runtime", "storage", "sync")
		return map[string]any{"projects": saved}, nil

	case "projects.clean_artifacts":
		var p struct {
			Paths   []string            `json:"paths"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		items := make([]RecycleItem, 0, len(p.Paths))
		for _, path := range p.Paths {
			items = append(items, RecycleItem{Kind: "artifact", Target: path})
		}
		return e.StartRecycle(ctx, items, p.Confirm, "CLI")

	case "space.recycle":
		var p struct {
			Items   []RecycleItem       `json:"items"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.StartRecycle(ctx, p.Items, p.Confirm, "CLI")

	case "projects.trash":
		var p struct {
			Dir     string              `json:"dir"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		stopFn := func(c context.Context, pid string) error {
			return e.Supervisor.StopProject(c, pid, p.Confirm)
		}
		return e.Projects.TrashProject(ctx, p.Dir, stopFn, p.Confirm)

	case "projects.invoke_agent":
		var p struct {
			AgentID string              `json:"agent_id"`
			Dir     string              `json:"dir"`
			Reason  string              `json:"reason"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		out, err := e.Projects.InvokeAgent(ctx, p.AgentID, p.Dir, p.Reason, p.Confirm)
		if err != nil {
			return nil, err
		}
		return map[string]any{"output": out}, nil

	case "config.check":
		diags, err := e.Config.Check(ctx)
		if err != nil {
			return map[string]any{"valid": false, "diagnostics": diags}, err
		}
		return map[string]any{"valid": true, "diagnostics": []config.ConfigDiagnostic{}}, nil

	case "config.explain":
		snap, diags := e.Config.Snapshot()
		return map[string]any{"explained": snap.Explained, "diagnostics": nonNilDiags(diags)}, nil

	case "config.schema":
		var p struct {
			Kind string `json:"kind"`
		}
		_ = dec(raw, &p)
		rawSchema, err := config.ExportJSONSchema(p.Kind)
		if err != nil {
			return nil, err
		}
		var parsed any
		_ = json.Unmarshal(rawSchema, &parsed)
		return parsed, nil

	case "config.import_rules":
		var p struct {
			Layer    config.LayerName    `json:"layer"`
			Filename string              `json:"filename"`
			RawTOML  string              `json:"raw_toml"`
			Confirm  safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if p.Layer == "" {
			p.Layer = config.LayerUser
		}
		if p.Filename == "" {
			p.Filename = "imported.toml"
		}
		dst, err := e.Config.ImportRules(ctx, p.Layer, p.Filename, []byte(p.RawTOML), p.Confirm)
		if err != nil {
			return nil, err
		}
		return map[string]any{"saved_to": dst}, nil

	case "docker.inspect":
		var p struct {
			Context      string `json:"context"`
			CacheBuilder string `json:"cache_builder"`
		}
		_ = dec(raw, &p)
		return e.Docker.Inspect(ctx, p.Context, p.CacheBuilder)

	case "docker.plan":
		var p struct {
			Context    string   `json:"context"`
			Kind       string   `json:"kind"`
			IDs        []string `json:"ids"`
			KeepHours  int      `json:"keep_hours"`
			Disposable bool     `json:"disposable_confirmed"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Docker.PlanCleanup(ctx, p.Context, p.Kind, p.IDs, p.KeepHours, p.Disposable)

	case "docker.apply":
		var p struct {
			Context string              `json:"context"`
			Plan    *safety.StoredPlan  `json:"plan"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		res, err := e.Docker.ApplyCleanup(ctx, p.Context, p.Plan, p.Confirm)
		if err == nil {
			e.Supervisor.InvalidateContainersCache()
			if e.Sampler != nil {
				e.Sampler.Invalidate("runtime", "storage")
			}
		}
		return res, err

	case "docker.control":
		var p struct {
			Context string              `json:"context"`
			Ref     string              `json:"ref"`
			Action  string              `json:"action"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		res, err := e.Docker.ControlContainer(ctx, p.Context, p.Ref, p.Action, p.Confirm)
		if err == nil {
			e.Supervisor.InvalidateContainersCache()
			if e.Sampler != nil {
				e.Sampler.Invalidate("runtime", "storage", "fleet")
			}
		}
		return res, err

	case "docker.logs":
		var p struct {
			Context    string `json:"context"`
			Ref        string `json:"ref"`
			Tail       int    `json:"tail"`
			SinceStart bool   `json:"since_start"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Docker.ContainerLogs(ctx, p.Context, p.Ref, p.Tail, p.SinceStart)

	case "gate.check":
		var p struct {
			Target string `json:"target"`
			Strict bool   `json:"strict"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Supervisor.GateCheck(ctx, p.Target, p.Strict)

	case "gate.adopt":
		var p struct {
			Input   supervisor.AdoptGateInput `json:"input"`
			Confirm safety.ConfirmToken       `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		saved, err := e.Supervisor.AdoptGateContract(ctx, p.Input, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("runtime", "fleet", "sync")
		}
		return saved, err

	case "gate.replace_file":
		var p struct {
			Dir     string              `json:"dir"`
			Src     string              `json:"src"`
			Dst     string              `json:"dst"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		res, err := e.Projects.ReplaceBuildFile(ctx, p.Dir, p.Src, p.Dst, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("runtime", "fleet")
		}
		return res, err

	case "sync.status":
		return e.Sync.Status(ctx)

	case "sync.init":
		var p struct {
			Remote  string              `json:"remote"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Sync.Init(ctx, p.Remote, p.Confirm)

	case "sync.auth":
		return e.Sync.InspectGitHubAuth(ctx), nil
	case "sync.preview":
		var p struct{ Direction string }
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Sync.PreviewSync(ctx, p.Direction)
	case "sync.push", "sync.pull":
		var p struct {
			Digest  string
			Confirm safety.ConfirmToken
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.StartSync(ctx, strings.TrimPrefix(method, "sync."), p.Digest, p.Confirm, "CLI")
	case "sync.undo":
		var p struct{ Confirm safety.ConfirmToken }
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Sync.UndoLastPull(ctx, p.Confirm)
	case "projects.git":
		var p struct {
			Action, Dir, Message string
			Paths                []string
			Confirm              safety.ConfirmToken
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		switch p.Action {
		case "inspect":
			return e.Projects.InspectGitWorkspace(ctx, p.Dir)
		case "repair":
			return e.Projects.FixWindowsGitIssues(ctx, p.Dir, p.Paths, p.Confirm)
		case "commit":
			return e.Projects.CommitGitChanges(ctx, p.Dir, p.Paths, p.Message, p.Confirm)
		case "pull", "push":
			return e.Projects.SyncGitRemote(ctx, p.Dir, p.Action, p.Confirm)
		default:
			return nil, safety.NewInvalidError("未知 Git 操作")
		}
	case "projects.clone":
		var p struct {
			Remote, Root string
			Confirm      safety.ConfirmToken
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Projects.CloneRepository(ctx, p.Remote, p.Root, p.Confirm)
	case "sync.set_secret":
		var p struct {
			Name    string              `json:"name"`
			Value   string              `json:"value"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.Sync.SetSecret(ctx, p.Name, p.Value, p.Confirm); err != nil {
			return nil, err
		}
		return map[string]any{"secret": p.Name, "saved": true}, nil

	case "restore.run":
		var p struct {
			Execute bool                `json:"execute"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if p.Execute {
			return e.StartRestore(ctx, p.Confirm, "CLI")
		}
		return e.Sync.Restore(ctx, false, p.Confirm, e.CheckRestorePlacement)

	case "skills.status":
		return e.Skills.Status()

	case "skills.inject":
		var p struct {
			Targets     []string            `json:"targets"`
			IncludePath bool                `json:"include_path"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Skills.Inject(ctx, p.Targets, p.IncludePath, p.Confirm)

	case "skills.eject":
		var p struct {
			Targets []string            `json:"targets"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Skills.Eject(ctx, p.Targets, p.Confirm)

	case "journal.list":
		return safety.ListJournals(e.DataDir, 30)

	case "journal.rollback":
		var p struct {
			OpID    string              `json:"op_id"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return safety.RollbackJournal(ctx, e.DataDir, p.OpID, p.Confirm)

	case "extplugins.overview":
		return e.ExtPlugins.Overview(), nil

	case "extplugins.market":
		var p struct {
			URL     string              `json:"url"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		_ = dec(raw, &p)
		return e.ExtPlugins.RefreshMarket(ctx, p.URL, p.Confirm)

	case "extplugins.set":
		var p struct {
			Source   string              `json:"source"`
			Enabled  *bool               `json:"enabled"`
			Bin      string              `json:"bin"`
			Download bool                `json:"download"`
			Confirm  safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.ExtPlugins.InstallOrToggle(ctx, p.Source, p.Enabled, p.Bin, p.Download, p.Confirm)

	case "extplugins.remove":
		var p struct {
			ID      string              `json:"id"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.ExtPlugins.Remove(ctx, p.ID, p.Confirm)

	case "extplugins.invoke":
		var p struct {
			PluginID string            `json:"plugin_id"`
			ActionID string            `json:"action_id"`
			Params   map[string]string `json:"params"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.ExtPlugins.InvokeAction(ctx, p.PluginID, p.ActionID, p.Params); err != nil {
			return nil, err
		}
		return map[string]any{"invoked": p.PluginID + "." + p.ActionID}, nil

	case "ssh.list":
		return e.SSH.List()

	case "ssh.save":
		var p struct {
			Host    sshbroker.HostEntry `json:"host"`
			Secret  string              `json:"secret"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		saved, err := e.SSH.SaveHost(ctx, p.Host, p.Secret, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return saved, err

	case "ssh.delete":
		var p struct {
			ID      string              `json:"id"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.SSH.DeleteHost(ctx, p.ID, p.Confirm); err != nil {
			return nil, err
		}
		if e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return map[string]any{"deleted": p.ID}, nil

	case "ssh.test":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.TestConnection(ctx, p.ID)

	case "ssh.exec":
		var p struct {
			Host            string              `json:"host"`
			Command         string              `json:"command"`
			Async           bool                `json:"async"`
			Stateful        bool                `json:"stateful"`
			RequestApproval bool                `json:"request_approval"`
			Reason          string              `json:"reason"`
			Confirm         safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.ExecSSHCommand(ctx, p.Host, p.Command, p.Async, p.Stateful, p.RequestApproval, p.Reason, p.Confirm)

	case "ssh.ops.inspect":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.InspectHostOps(ctx, p.ID)

	case "ssh.ops.control":
		var p struct {
			ID      string              `json:"id"`
			Kind    string              `json:"kind"`
			Action  string              `json:"action"`
			Target  string              `json:"target"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ControlHostUnit(ctx, p.ID, p.Kind, p.Action, p.Target, p.Confirm)

	case "git.graph":
		var p struct {
			ProjectDir string `json:"project_dir"`
			Dir        string `json:"dir"`
			Branch     string `json:"branch"`
			Limit      int    `json:"limit"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		dir := p.ProjectDir
		if strings.TrimSpace(dir) == "" {
			dir = p.Dir
		}
		return e.InspectProjectGitGraph(ctx, dir, p.Branch, p.Limit)

	case "git.commit":
		var p struct {
			ProjectDir string `json:"project_dir"`
			Dir        string `json:"dir"`
			Hash       string `json:"hash"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		dir := p.ProjectDir
		if strings.TrimSpace(dir) == "" {
			dir = p.Dir
		}
		return e.InspectProjectGitCommit(ctx, dir, p.Hash)

	case "dbview.inspect":
		var p struct {
			ProjectDir string `json:"project_dir"`
			Dir        string `json:"dir"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		dir := p.ProjectDir
		if strings.TrimSpace(dir) == "" {
			dir = p.Dir
		}
		return e.InspectProjectDatabase(ctx, dir)

	case "dbview.preview":
		var p struct {
			ProjectDir string `json:"project_dir"`
			Dir        string `json:"dir"`
			Schema     string `json:"schema"`
			SchemaName string `json:"schema_name"`
			Table      string `json:"table"`
			TableName  string `json:"table_name"`
			Limit      int    `json:"limit"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		dir := p.ProjectDir
		if strings.TrimSpace(dir) == "" {
			dir = p.Dir
		}
		schema := p.Schema
		if strings.TrimSpace(schema) == "" {
			schema = p.SchemaName
		}
		table := p.Table
		if strings.TrimSpace(table) == "" {
			table = p.TableName
		}
		return e.PreviewProjectDatabaseTable(ctx, dir, schema, table, p.Limit)

	default:
		return nil, safety.NewInvalidError(fmt.Sprintf("未知 IPC 方法: %s", method))
	}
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
