package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

var (
	ctxNameRe     = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)
	fullHexIDRe   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	fullImageIDRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

type Runner interface {
	LookPath() (string, error)
	Exec(ctx context.Context, exe string, args []string, timeout time.Duration) (string, error)
}

var replayRunnerState struct {
	sync.RWMutex
	runner Runner
}

func SetReplayRunner(runner Runner) {
	replayRunnerState.Lock()
	defer replayRunnerState.Unlock()
	replayRunnerState.runner = runner
}

func runnerForReplay() Runner {
	replayRunnerState.RLock()
	runner := replayRunnerState.runner
	replayRunnerState.RUnlock()
	if runner != nil {
		return runner
	}
	return DefaultRunner{}
}

type DefaultRunner struct{}

func (DefaultRunner) LookPath() (string, error) {
	return exec.LookPath("docker")
}

func (DefaultRunner) Exec(ctx context.Context, exe string, args []string, timeout time.Duration) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, exe, args...)
	hideDockerWindow(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	if isLogsSubcommand(args) {
		cmd.Stderr = &stdout
	} else {
		cmd.Stderr = &stderr
	}
	err := cmd.Run()
	if cctx.Err() == context.DeadlineExceeded {
		return "", context.DeadlineExceeded
	}
	if err != nil {
		return "", fmt.Errorf("docker %s 失败: %w", firstArg(args), err)
	}
	return stdout.String(), nil
}

func isLogsSubcommand(args []string) bool {
	if len(args) >= 3 && args[0] == "--context" {
		return args[2] == "logs"
	}
	return len(args) > 0 && args[0] == "logs"
}

type TaskClaimChecker interface {
	AssertDockerUnclaimed(daemonID, kind string, ids []string) error
}

type ContainerGuard interface {
	CheckProtectedContainer(c ContainerView) (reason string, protected bool)
}

type DaemonIdentity struct {
	Context  string `json:"context"`
	Endpoint string `json:"endpoint"`
	DaemonID string `json:"daemon_id"`
	Root     string `json:"root"`
	OS       string `json:"os"`
	ExePath  string `json:"exe_path"`
	ExeSize  int64  `json:"exe_size"`
}

type MountView struct {
	Type        string `json:"Type"`
	Name        string `json:"Name,omitempty"`
	Source      string `json:"Source,omitempty"`
	Destination string `json:"Destination"`
	RW          bool   `json:"RW"`
}

type ContainerPortBinding struct {
	HostIP        string `json:"host_ip"`
	HostPort      int    `json:"host_port"`
	ContainerPort int    `json:"container_port"`
	Protocol      string `json:"protocol"`
}

type ContainerView struct {
	ID             string                 `json:"id"`
	Name           string                 `json:"name"`
	Image          string                 `json:"image"`
	ImageName      string                 `json:"image_name"`
	Created        string                 `json:"created"`
	StartedAt      string                 `json:"started_at,omitempty"`
	Status         string                 `json:"status"`
	Running        bool                   `json:"running"`
	Project        string                 `json:"project,omitempty"`
	ComposeService string                 `json:"compose_service,omitempty"`
	WorkingDir     string                 `json:"working_dir,omitempty"`
	Ports          []ContainerPortBinding `json:"ports,omitempty"`
	Mounts         []MountView            `json:"mounts"`
}

type ImageView struct {
	ID            string   `json:"id"`
	Tags          []string `json:"tags"`
	Digests       []string `json:"digests"`
	Created       string   `json:"created"`
	LogicalBytes  int64    `json:"logical_bytes"`
	ContainerRefs []string `json:"container_refs"`
	SharedHint    bool     `json:"shared_hint"`
}

type VolumeView struct {
	ID                 string   `json:"id"`
	Driver             string   `json:"driver"`
	Created            string   `json:"created,omitempty"`
	Mountpoint         string   `json:"mountpoint,omitempty"`
	HasOptions         bool     `json:"has_options"`
	OptionsDigest      string   `json:"options_digest"`
	MetadataDigest     string   `json:"metadata_digest"`
	Project            string   `json:"project,omitempty"`
	DeclaredDisposable bool     `json:"declared_disposable"`
	ContainerRefs      []string `json:"container_refs"`
	Size               string   `json:"size"`
}

type BuilderGroup struct {
	Driver    string   `json:"driver"`
	Workers   []string `json:"workers"`
	Aliases   []string `json:"aliases"`
	Endpoints []string `json:"endpoints"`
}

type BuildCacheSummary struct {
	Target           string `json:"target"`
	TotalBytes       int64  `json:"total_bytes"`
	ReclaimableBytes int64  `json:"reclaimable_bytes"`
	InUseCount       int    `json:"in_use_count"`
	EntryCount       int    `json:"entry_count"`
}

type Inventory struct {
	Available         bool               `json:"available"`
	UnavailableReason string             `json:"unavailable_reason,omitempty"`
	Identity          DaemonIdentity     `json:"identity"`
	Containers        []ContainerView    `json:"containers"`
	Images            []ImageView        `json:"images"`
	Volumes           []VolumeView       `json:"volumes"`
	Builders          []BuilderGroup     `json:"builders"`
	BuildCache        *BuildCacheSummary `json:"build_cache,omitempty"`
	Notes             []string           `json:"notes"`
}

type CleanupPlanPayload struct {
	Kind       string              `json:"kind"` // container | image | volume | build-cache
	IDs        []string            `json:"ids"`
	KeepHours  int                 `json:"keep_hours,omitempty"`
	Disposable bool                `json:"disposable_confirmed"`
	Identity   DaemonIdentity      `json:"identity"`
	ItemTags   map[string][]string `json:"item_tags,omitempty"`
}

type cachedDaemonIdentity struct {
	identity  DaemonIdentity
	expiresAt time.Time
}

const daemonIdentityTTL = 60 * time.Second

type Manager struct {
	dataDir        string
	tel            *telemetry.Manager
	claims         TaskClaimChecker
	guard          ContainerGuard
	runner         Runner
	identityMu     sync.Mutex
	cachedIdentity map[string]cachedDaemonIdentity
}

func NewManager(dataDir string, tel *telemetry.Manager, claims TaskClaimChecker, runner Runner) *Manager {
	if runner == nil {
		runner = DefaultRunner{}
	}
	return &Manager{dataDir: dataDir, tel: tel, claims: claims, runner: runner}
}

func (m *Manager) SetContainerGuard(guard ContainerGuard) {
	m.guard = guard
}

func (m *Manager) InspectContainers(ctx context.Context, dockerCtx string) ([]ContainerView, DaemonIdentity, error) {
	return m.inspectContainersWithCache(ctx, dockerCtx, true)
}

func (m *Manager) inspectContainersWithCache(ctx context.Context, dockerCtx string, allowCache bool) ([]ContainerView, DaemonIdentity, error) {
	exe, err := m.runner.LookPath()
	if err != nil || exe == "" {
		return nil, DaemonIdentity{}, safety.NewInvalidError("本机未安装或未找到 Docker CLI")
	}
	id, err := m.resolveIdentity(ctx, exe, dockerCtx, allowCache)
	if err != nil {
		return nil, DaemonIdentity{}, err
	}
	containers, err := m.fetchContainers(ctx, id)
	if err != nil {
		return nil, id, err
	}
	return containers, id, nil
}

func (m *Manager) fetchContainers(ctx context.Context, id DaemonIdentity) ([]ContainerView, error) {
	cIDsOut, err := m.callScoped(ctx, id, 30*time.Second, "ps", "-aq", "--no-trunc")
	if err != nil {
		return nil, err
	}
	rawContainers, err := m.inspectBatch(ctx, id, "container", strings.Fields(cIDsOut))
	if err != nil {
		return nil, err
	}
	containers := make([]ContainerView, 0, len(rawContainers))
	for _, rc := range rawContainers {
		cid, _ := rc["Id"].(string)
		name, _ := rc["Name"].(string)
		imgID, _ := rc["Image"].(string)
		created, _ := rc["Created"].(string)
		cfgMap, _ := rc["Config"].(map[string]any)
		imgName, _ := cfgMap["Image"].(string)
		labels, _ := cfgMap["Labels"].(map[string]any)
		proj, _ := labels["com.docker.compose.project"].(string)
		composeSvc, _ := labels["com.docker.compose.service"].(string)
		workDir, _ := labels["com.docker.compose.project.working_dir"].(string)
		stMap, _ := rc["State"].(map[string]any)
		stStr, _ := stMap["Status"].(string)
		running, _ := stMap["Running"].(bool)
		startedAt, _ := stMap["StartedAt"].(string)
		if strings.HasPrefix(startedAt, "0001-01-01") {
			startedAt = ""
		}

		var mounts []MountView
		if mList, ok := rc["Mounts"].([]any); ok {
			for _, mi := range mList {
				mm, _ := mi.(map[string]any)
				tp, _ := mm["Type"].(string)
				mn, _ := mm["Name"].(string)
				src, _ := mm["Source"].(string)
				dst, _ := mm["Destination"].(string)
				rw, _ := mm["RW"].(bool)
				mounts = append(mounts, MountView{Type: tp, Name: mn, Source: src, Destination: dst, RW: rw})
			}
		}
		containers = append(containers, ContainerView{
			ID:             cid,
			Name:           strings.TrimPrefix(name, "/"),
			Image:          imgID,
			ImageName:      imgName,
			Created:        created,
			StartedAt:      startedAt,
			Status:         stStr,
			Running:        running,
			Project:        proj,
			ComposeService: composeSvc,
			WorkingDir:     workDir,
			Ports:          extractContainerPorts(rc),
			Mounts:         mounts,
		})
	}
	return containers, nil
}

// Containers 只读取容器列表，供本机页轻量刷新；不拉镜像、数据卷、buildx 和构建缓存。
func (m *Manager) Containers(ctx context.Context, dockerCtx string) (Inventory, error) {
	exe, err := m.runner.LookPath()
	if err != nil || exe == "" {
		return Inventory{Available: false, UnavailableReason: "本机未安装或未找到 Docker CLI"}, nil
	}
	id, err := m.resolveIdentity(ctx, exe, dockerCtx, true)
	if err != nil {
		return Inventory{Available: false, UnavailableReason: err.Error()}, nil
	}
	containers, err := m.fetchContainers(ctx, id)
	if err != nil {
		return Inventory{Available: false, UnavailableReason: err.Error()}, err
	}
	return Inventory{Available: true, Identity: id, Containers: containers}, nil
}

func (m *Manager) Inspect(ctx context.Context, dockerCtx, cacheBuilder string) (Inventory, error) {
	return m.inspectWithCache(ctx, dockerCtx, cacheBuilder, true)
}

func (m *Manager) inspectWithCache(ctx context.Context, dockerCtx, cacheBuilder string, allowCache bool) (Inventory, error) {
	ctx, span := m.tel.StartFlow(ctx, "管理 Docker 资源")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	exe, err := m.runner.LookPath()
	if err != nil || exe == "" {
		return Inventory{Available: false, UnavailableReason: "本机未安装或未找到 Docker CLI"}, nil
	}
	id, err := m.resolveIdentity(ctx, exe, dockerCtx, allowCache)
	if err != nil {
		return Inventory{Available: false, UnavailableReason: err.Error()}, nil
	}

	containers, err := m.fetchContainers(ctx, id)
	if err != nil {
		retErr = err
		return Inventory{Available: false, UnavailableReason: err.Error()}, err
	}

	iIDsOut, err := m.callScoped(ctx, id, 30*time.Second, "image", "ls", "-aq", "--no-trunc")
	if err != nil {
		retErr = err
		return Inventory{}, err
	}
	uniqImgIDs := uniqueSorted(strings.Fields(iIDsOut))
	rawImages, err := m.inspectBatch(ctx, id, "image", uniqImgIDs)
	if err != nil {
		retErr = err
		return Inventory{}, err
	}
	layerFreq := map[string]int{}
	for _, ri := range rawImages {
		if rfs, ok := ri["RootFS"].(map[string]any); ok {
			if layers, ok := rfs["Layers"].([]any); ok {
				for _, l := range layers {
					if ls, ok := l.(string); ok {
						layerFreq[ls]++
					}
				}
			}
		}
	}
	images := make([]ImageView, 0, len(rawImages))
	for _, ri := range rawImages {
		iid, _ := ri["Id"].(string)
		created, _ := ri["Created"].(string)
		sizeF, _ := ri["Size"].(float64)
		tags := toStringSlice(ri["RepoTags"])
		digests := toStringSlice(ri["RepoDigests"])
		sort.Strings(tags)
		sort.Strings(digests)
		var refs []string
		for _, c := range containers {
			if c.Image == iid {
				refs = append(refs, c.ID)
			}
		}
		sort.Strings(refs)
		shared := false
		if rfs, ok := ri["RootFS"].(map[string]any); ok {
			if layers, ok := rfs["Layers"].([]any); ok {
				for _, l := range layers {
					if ls, ok := l.(string); ok && layerFreq[ls] > 1 {
						shared = true
						break
					}
				}
			}
		}
		images = append(images, ImageView{
			ID:            iid,
			Tags:          tags,
			Digests:       digests,
			Created:       created,
			LogicalBytes:  int64(sizeF),
			ContainerRefs: refs,
			SharedHint:    shared,
		})
	}

	vIDsOut, err := m.callScoped(ctx, id, 30*time.Second, "volume", "ls", "-q")
	if err != nil {
		retErr = err
		return Inventory{}, err
	}
	rawVolumes, err := m.inspectBatch(ctx, id, "volume", strings.Fields(vIDsOut))
	if err != nil {
		retErr = err
		return Inventory{}, err
	}
	volumes := make([]VolumeView, 0, len(rawVolumes))
	for _, rv := range rawVolumes {
		vName, _ := rv["Name"].(string)
		drv, _ := rv["Driver"].(string)
		created, _ := rv["CreatedAt"].(string)
		mp, _ := rv["Mountpoint"].(string)
		opts, _ := rv["Options"].(map[string]any)
		labels, _ := rv["Labels"].(map[string]any)
		optDigest, _ := safety.DigestValue(opts)
		lblDigest, _ := safety.DigestValue(labels)
		proj, _ := labels["com.docker.compose.project"].(string)
		disp := labels["dev-environment.disposable"] == "true"
		var refs []string
		for _, c := range containers {
			for _, mt := range c.Mounts {
				if mt.Type == "volume" && mt.Name == vName {
					refs = append(refs, c.ID)
					break
				}
			}
		}
		sort.Strings(refs)
		volumes = append(volumes, VolumeView{
			ID:                 vName,
			Driver:             drv,
			Created:            created,
			Mountpoint:         mp,
			HasOptions:         len(opts) > 0,
			OptionsDigest:      optDigest,
			MetadataDigest:     lblDigest,
			Project:            proj,
			DeclaredDisposable: disp,
			ContainerRefs:      refs,
			Size:               "unmeasured",
		})
	}

	var bGroups []BuilderGroup
	if bxOut, bxErr := m.callScoped(ctx, id, 15*time.Second, "buildx", "ls", "--format", "{{json .}}"); bxErr == nil {
		bGroups = groupBuilders(decodeJSONStream(bxOut))
	}

	var cacheSummary *BuildCacheSummary
	if strings.TrimSpace(cacheBuilder) != "" {
		cs, csErr := m.measureBuildCache(ctx, id, bGroups, containers, cacheBuilder)
		if csErr != nil {
			retErr = csErr
			return Inventory{}, csErr
		}
		cacheSummary = cs
	}

	return Inventory{
		Available:  true,
		Identity:   id,
		Containers: containers,
		Images:     images,
		Volumes:    volumes,
		Builders:   bGroups,
		BuildCache: cacheSummary,
		Notes: []string{
			"镜像逻辑大小包含共享层，不能直接相加当作预计释放空间",
			"数据卷默认不挂载扫描大小；无容器引用不等于数据可丢弃",
			"清理引擎内部空间不会立即缩小宿主机虚拟磁盘文件",
		},
	}, nil
}

func (m *Manager) PlanCleanup(ctx context.Context, dockerCtx, kind string, ids []string, keepHours int, disposableConfirmed bool) (*safety.StoredPlan, error) {
	ctx, span := m.tel.StartFlow(ctx, "管理 Docker 资源")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if len(ids) == 0 || len(uniqueSorted(ids)) != len(ids) {
		retErr = safety.NewInvalidError("必须明确指定不重复的完整对象 ID")
		return nil, retErr
	}
	inv, err := m.inspectWithCache(ctx, dockerCtx, "", false)
	if err != nil {
		retErr = err
		return nil, err
	}
	if !inv.Available {
		retErr = safety.NewInvalidError(inv.UnavailableReason)
		return nil, retErr
	}
	if inv.Identity.Endpoint != "" &&
		!strings.HasPrefix(inv.Identity.Endpoint, "npipe://") &&
		!strings.HasPrefix(inv.Identity.Endpoint, "unix://") {
		retErr = safety.NewBlockedError("remote_endpoint_blocked", "仅允许清理本机 Docker endpoint，拒绝操作远程引擎: "+inv.Identity.Endpoint)
		return nil, retErr
	}

	itemTags := map[string][]string{}
	switch kind {
	case "container":
		if !disposableConfirmed {
			retErr = safety.NewBlockedError("disposable_required", "清理容器 writable layer 需显式确认 --disposable-confirmed")
			return nil, retErr
		}
		byID := map[string]ContainerView{}
		for _, c := range inv.Containers {
			byID[c.ID] = c
		}
		for _, cid := range ids {
			if !fullHexIDRe.MatchString(cid) {
				retErr = safety.NewInvalidError("容器必须使用 64 位完整 ID: " + cid)
				return nil, retErr
			}
			c, ok := byID[cid]
			if !ok {
				retErr = safety.NewInvalidError("未找到指定容器: " + cid)
				return nil, retErr
			}
			if c.Running || (c.Status != "exited" && c.Status != "dead" && c.Status != "created") {
				retErr = safety.NewBlockedError("container_running", fmt.Sprintf("容器 %s 状态为 %s，仅允许移除已停止容器", c.Name, c.Status))
				return nil, retErr
			}
			if m.guard != nil {
				if reason, prot := m.guard.CheckProtectedContainer(c); prot {
					retErr = safety.NewBlockedError("protected_container", reason)
					return nil, retErr
				}
			}
		}
	case "image":
		byID := map[string]ImageView{}
		for _, im := range inv.Images {
			byID[im.ID] = im
		}
		for _, iid := range ids {
			if !fullImageIDRe.MatchString(iid) {
				retErr = safety.NewInvalidError("镜像必须使用完整 sha256 ID: " + iid)
				return nil, retErr
			}
			im, ok := byID[iid]
			if !ok {
				retErr = safety.NewInvalidError("未找到指定镜像: " + iid)
				return nil, retErr
			}
			if len(im.ContainerRefs) > 0 {
				retErr = safety.NewBlockedError("image_referenced", fmt.Sprintf("镜像 %s 仍被 %d 个容器引用，拒绝清理", iid[:19], len(im.ContainerRefs)))
				return nil, retErr
			}
			itemTags[iid] = im.Tags
		}
	case "volume":
		if !disposableConfirmed {
			retErr = safety.NewBlockedError("disposable_required", "清理数据卷需逐个核实数据可丢弃并传入 --disposable-confirmed")
			return nil, retErr
		}
		byID := map[string]VolumeView{}
		for _, v := range inv.Volumes {
			byID[v.ID] = v
		}
		for _, vid := range ids {
			v, ok := byID[vid]
			if !ok {
				retErr = safety.NewInvalidError("未找到数据卷: " + vid)
				return nil, retErr
			}
			if len(v.ContainerRefs) > 0 {
				retErr = safety.NewBlockedError("volume_referenced", fmt.Sprintf("数据卷 %s 仍被容器引用，拒绝删除", vid))
				return nil, retErr
			}
			if v.Driver != "local" || v.HasOptions {
				retErr = safety.NewBlockedError("volume_non_standard", fmt.Sprintf("数据卷 %s 使用自定义驱动或挂载选项，拒绝自动删除", vid))
				return nil, retErr
			}
		}
	case "build-cache":
		if len(ids) != 1 {
			retErr = safety.NewInvalidError("构建缓存清理每次只允许指定一个 builder")
			return nil, retErr
		}
		if keepHours == 0 {
			keepHours = 168
		}
		if keepHours < 24 {
			retErr = safety.NewBlockedError("retention_too_short", "构建缓存最少保留最近 24 小时")
			return nil, retErr
		}
		if _, err := m.measureBuildCache(ctx, inv.Identity, inv.Builders, inv.Containers, ids[0]); err != nil {
			retErr = err
			return nil, err
		}
	default:
		retErr = safety.NewInvalidError("不支持的清理类型: " + kind)
		return nil, retErr
	}

	ctxDigest, err := m.snapshotDigest(inv, kind, ids)
	if err != nil {
		retErr = err
		return nil, err
	}
	payload := CleanupPlanPayload{
		Kind:       kind,
		IDs:        append([]string(nil), ids...),
		KeepHours:  keepHours,
		Disposable: disposableConfirmed,
		Identity:   inv.Identity,
		ItemTags:   itemTags,
	}
	return safety.SavePlan(m.dataDir, "docker-cleanup", ctxDigest, payload)
}

func (m *Manager) ApplyCleanup(ctx context.Context, dockerCtx string, plan *safety.StoredPlan, tok safety.ConfirmToken) (map[string]any, error) {
	ctx, span := m.tel.StartFlow(ctx, "管理 Docker 资源")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if !tok.Confirmed || !tok.IdleConfirmed {
		retErr = safety.NewBlockedError("idle_confirmation_required", "执行 Docker 清理需同时提供 --confirmed 与 --idle-confirmed")
		return nil, retErr
	}
	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		retErr = err
		return nil, err
	}
	defer lock.Release()

	planID := tok.PlanID
	if plan != nil && planID == "" {
		planID = plan.PlanID
	}
	if err := safety.ValidatePlanID(planID); err != nil {
		retErr = err
		return nil, retErr
	}
	var stored safety.StoredPlan
	if err := safety.ReadJSON(filepath.Join(m.dataDir, "state", "plans", planID+".json"), &stored); err != nil {
		retErr = safety.NewBlockedError("unknown_plan", "未找到登记的 Docker 清理计划")
		return nil, retErr
	}
	rawBytes, _ := json.Marshal(stored.Payload)
	var payload CleanupPlanPayload
	if err := json.Unmarshal(rawBytes, &payload); err != nil {
		retErr = safety.NewInvalidError("Docker 清理计划格式损坏")
		return nil, retErr
	}

	inv, err := m.inspectWithCache(ctx, dockerCtx, "", false)
	if err != nil || !inv.Available {
		retErr = safety.NewBlockedError("daemon_unreachable", "重新核验 Docker 引擎失败")
		return nil, retErr
	}
	curDigest, err := m.snapshotDigest(inv, payload.Kind, payload.IDs)
	if err != nil {
		retErr = err
		return nil, err
	}
	if err := safety.VerifyAndConsumePlan(m.dataDir, "docker-cleanup", curDigest, tok, plan); err != nil {
		retErr = err
		return nil, err
	}
	if m.claims != nil {
		if err := m.claims.AssertDockerUnclaimed(inv.Identity.DaemonID, payload.Kind, payload.IDs); err != nil {
			retErr = err
			return nil, err
		}
	}

	var executed []string
	switch payload.Kind {
	case "container":
		byID := map[string]ContainerView{}
		for _, c := range inv.Containers {
			byID[c.ID] = c
		}
		for _, cid := range payload.IDs {
			if m.guard != nil {
				if c, ok := byID[cid]; ok {
					if reason, prot := m.guard.CheckProtectedContainer(c); prot {
						retErr = safety.NewBlockedError("protected_container", reason)
						return nil, retErr
					}
				}
			}
			if _, err := m.callScoped(ctx, inv.Identity, 120*time.Second, "container", "rm", cid); err != nil {
				retErr = m.recordDockerFailure(planID, executed, err)
				return nil, retErr
			}
			executed = append(executed, cid)
		}
	case "volume":
		for _, vid := range payload.IDs {
			if _, err := m.callScoped(ctx, inv.Identity, 120*time.Second, "volume", "rm", vid); err != nil {
				retErr = m.recordDockerFailure(planID, executed, err)
				return nil, retErr
			}
			executed = append(executed, vid)
		}
	case "image":
		for idx, iid := range payload.IDs {
			if idx > 0 {
				freshInv, fErr := m.inspectWithCache(ctx, dockerCtx, "", false)
				if fErr != nil {
					retErr = m.recordDockerFailure(planID, executed, fErr)
					return nil, retErr
				}
				freshDigest, _ := m.snapshotDigest(freshInv, "image", payload.IDs[idx:])
				origSubDigest, _ := m.expectedSubImageDigest(payload, payload.IDs[idx:])
				if freshDigest != origSubDigest {
					retErr = safety.NewBlockedError("image_retagged_mid_run", "执行期间镜像标签或容器引用发生变化，已停止后续删除")
					return nil, retErr
				}
			}
			tags := payload.ItemTags[iid]
			if len(tags) == 0 {
				if _, err := m.callScoped(ctx, inv.Identity, 120*time.Second, "image", "rm", iid); err != nil {
					retErr = m.recordDockerFailure(planID, executed, err)
					return nil, retErr
				}
				executed = append(executed, iid)
			} else {
				for _, tag := range tags {
					if _, err := m.callScoped(ctx, inv.Identity, 120*time.Second, "image", "rm", tag); err != nil {
						retErr = m.recordDockerFailure(planID, executed, err)
						return nil, retErr
					}
					executed = append(executed, tag)
				}
			}
		}
	case "build-cache":
		target := payload.IDs[0]
		cs, err := m.measureBuildCache(ctx, inv.Identity, inv.Builders, inv.Containers, target)
		if err != nil {
			retErr = err
			return nil, err
		}
		if cs.InUseCount > 0 {
			retErr = safety.NewBlockedError("cache_in_use", "构建缓存中存在正在使用的活跃条目，已阻止清理")
			return nil, retErr
		}
		var out string
		if target == "engine" {
			out, err = m.callScoped(ctx, inv.Identity, 120*time.Second, "buildx", "prune", "--builder", inv.Identity.Context, fmt.Sprintf("--filter=until=%dh", payload.KeepHours), "--force")
		} else {
			bkID := strings.TrimPrefix(target, "buildkit:")
			out, err = m.callScoped(ctx, inv.Identity, 120*time.Second, "exec", bkID, "buildctl", "--addr", "unix:///run/buildkit/buildkitd.sock", "prune", fmt.Sprintf("--keep-duration=%dh", payload.KeepHours))
		}
		if err != nil {
			retErr = m.recordDockerFailure(planID, executed, err)
			return nil, retErr
		}
		executed = append(executed, strings.TrimSpace(out))
	}

	receipt := map[string]any{
		"plan_id":    planID,
		"kind":       payload.Kind,
		"executed":   executed,
		"status":     "ok",
		"created_at": time.Now().UTC().Format(time.RFC3339),
	}
	_ = safety.WriteJSONAtomic(filepath.Join(m.dataDir, "state", "receipts", "docker-"+planID+".json"), receipt)
	m.tel.Audit(ctx, "管理 Docker 资源", "apply", payload.Kind, "ok", map[string]string{"count": strconv.Itoa(len(executed))})
	return receipt, nil
}

func (m *Manager) recordDockerFailure(planID string, executed []string, err error) error {
	status := "failed"
	if err == context.DeadlineExceeded {
		status = "uncertain"
	}
	_ = safety.WriteJSONAtomic(filepath.Join(m.dataDir, "state", "receipts", "docker-"+planID+".json"), map[string]any{
		"plan_id":  planID,
		"status":   status,
		"executed": executed,
		"error":    err.Error(),
	})
	if status == "uncertain" {
		return safety.NewPartialError("Docker 命令超过 120 秒超时，后台可能仍在处理，请先复查，不自动重试")
	}
	return err
}

func (m *Manager) snapshotDigest(inv Inventory, kind string, ids []string) (string, error) {
	idSet := map[string]bool{}
	for _, id := range ids {
		idSet[id] = true
	}
	sub := map[string]any{
		"identity": inv.Identity,
		"kind":     kind,
	}
	switch kind {
	case "container":
		var sel []ContainerView
		for _, c := range inv.Containers {
			if idSet[c.ID] {
				sel = append(sel, c)
			}
		}
		sub["items"] = sel
	case "image":
		var sel []map[string]any
		for _, im := range inv.Images {
			if idSet[im.ID] {
				sel = append(sel, map[string]any{"id": im.ID, "tags": im.Tags, "refs": im.ContainerRefs})
			}
		}
		sub["items"] = sel
	case "volume":
		var sel []VolumeView
		for _, v := range inv.Volumes {
			if idSet[v.ID] {
				sel = append(sel, v)
			}
		}
		sub["items"] = sel
	case "build-cache":
		sub["items"] = ids
	}
	return safety.DigestValue(sub)
}

func (m *Manager) expectedSubImageDigest(payload CleanupPlanPayload, remIDs []string) (string, error) {
	var sel []map[string]any
	for _, iid := range remIDs {
		tags := payload.ItemTags[iid]
		if tags == nil {
			tags = []string{}
		}
		sel = append(sel, map[string]any{"id": iid, "tags": tags, "refs": []string(nil)})
	}
	return safety.DigestValue(map[string]any{
		"identity": payload.Identity,
		"kind":     "image",
		"items":    sel,
	})
}

func (m *Manager) measureBuildCache(ctx context.Context, id DaemonIdentity, builders []BuilderGroup, containers []ContainerView, target string) (*BuildCacheSummary, error) {
	if target == "engine" {
		matched := false
		for _, b := range builders {
			if b.Driver == "docker" && len(b.Workers) > 0 && contains(b.Aliases, id.Context) {
				matched = true
				break
			}
		}
		if !matched {
			return nil, safety.NewInvalidError("无法确认当前 Docker context 的原生 docker builder，拒绝跨 context 计量或清理")
		}
		out, err := m.callScoped(ctx, id, 20*time.Second, "buildx", "du", "--builder", id.Context, "--format", "{{json .}}")
		if err != nil {
			return nil, err
		}
		rows := decodeJSONStream(out)
		cs := &BuildCacheSummary{Target: target}
		for _, r := range rows {
			cs.EntryCount++
			szStr, _ := r["Size"].(string)
			szBytes := parseHumanSize(szStr)
			cs.TotalBytes += szBytes
			reclaimable, hasRec := r["Reclaimable"].(bool)
			shared, _ := r["Shared"].(bool)
			if (!hasRec || reclaimable) && !shared {
				cs.ReclaimableBytes += szBytes
			}
		}
		return cs, nil
	}
	if strings.HasPrefix(target, "buildkit:") {
		bkID := strings.TrimPrefix(target, "buildkit:")
		if !fullHexIDRe.MatchString(bkID) {
			return nil, safety.NewInvalidError("独立 BuildKit 必须使用完整 64 位容器 ID")
		}
		found := false
		for _, c := range containers {
			if c.ID == bkID && c.Running && strings.HasPrefix(c.ImageName, "moby/buildkit:") {
				found = true
				break
			}
		}
		if !found {
			return nil, safety.NewInvalidError("未找到运行中的 moby/buildkit 容器: " + bkID)
		}
		out, err := m.callScoped(ctx, id, 20*time.Second, "exec", bkID, "buildctl", "--addr", "unix:///run/buildkit/buildkitd.sock", "du", "--format", "{{json .}}")
		if err != nil {
			return nil, err
		}
		rows := decodeJSONStream(out)
		cs := &BuildCacheSummary{Target: target}
		for _, r := range rows {
			cs.EntryCount++
			sz, ok := r["size"].(float64)
			if !ok {
				sz, _ = r["Size"].(float64)
			}
			inUse, ok := r["inUse"].(bool)
			if !ok {
				inUse, _ = r["InUse"].(bool)
			}
			cs.TotalBytes += int64(sz)
			if inUse {
				cs.InUseCount++
			} else {
				cs.ReclaimableBytes += int64(sz)
			}
		}
		return cs, nil
	}
	return nil, safety.NewInvalidError("仅支持 engine 或 buildkit:<完整容器ID> 构建缓存计量")
}

func (m *Manager) resolveIdentity(ctx context.Context, exe, dockerCtx string, allowCache bool) (DaemonIdentity, error) {
	lookupCached := func(key string) (DaemonIdentity, bool) {
		now := time.Now()
		m.identityMu.Lock()
		defer m.identityMu.Unlock()
		if m.cachedIdentity == nil {
			return DaemonIdentity{}, false
		}
		if cached, ok := m.cachedIdentity[key]; ok && cached.expiresAt.After(now) && cached.identity.ExePath == exe {
			return cached.identity, true
		}
		return DaemonIdentity{}, false
	}

	dockerHost := strings.TrimSpace(os.Getenv("DOCKER_HOST"))
	if strings.TrimSpace(dockerCtx) == "" && dockerHost != "" {
		hostKey := "host:" + dockerHost
		if allowCache {
			if id, ok := lookupCached(hostKey); ok {
				return id, nil
			}
		}
		infoRaw, err := m.runner.Exec(ctx, exe, []string{"info", "--format", `{"id":{{json .ID}},"root":{{json .DockerRootDir}},"os":{{json .OSType}}}`}, 15*time.Second)
		if err == nil {
			var info struct {
				ID   string `json:"id"`
				Root string `json:"root"`
				OS   string `json:"os"`
			}
			if json.Unmarshal([]byte(infoRaw), &info) == nil && info.ID != "" {
				var exeSize int64
				if fi, sErr := os.Stat(exe); sErr == nil {
					exeSize = fi.Size()
				}
				resolved := DaemonIdentity{
					Context:  "",
					Endpoint: dockerHost,
					DaemonID: info.ID,
					Root:     info.Root,
					OS:       info.OS,
					ExePath:  exe,
					ExeSize:  exeSize,
				}
				m.identityMu.Lock()
				if m.cachedIdentity == nil {
					m.cachedIdentity = map[string]cachedDaemonIdentity{}
				}
				m.cachedIdentity[hostKey] = cachedDaemonIdentity{identity: resolved, expiresAt: time.Now().Add(daemonIdentityTTL)}
				m.identityMu.Unlock()
				return resolved, nil
			}
		}
	}

	if strings.TrimSpace(dockerCtx) == "" {
		out, err := m.runner.Exec(ctx, exe, []string{"context", "show"}, 10*time.Second)
		if err != nil {
			return DaemonIdentity{}, err
		}
		dockerCtx = strings.TrimSpace(out)
	}
	if allowCache {
		if id, ok := lookupCached(dockerCtx); ok {
			return id, nil
		}
	}
	if !ctxNameRe.MatchString(dockerCtx) {
		return DaemonIdentity{}, safety.NewInvalidError("无效的 Docker context 名称")
	}
	epRaw, err := m.runner.Exec(ctx, exe, []string{"context", "inspect", dockerCtx, "--format", "{{json .Endpoints.docker}}"}, 10*time.Second)
	if err != nil {
		return DaemonIdentity{}, err
	}
	var ep struct {
		Host string `json:"Host"`
	}
	_ = json.Unmarshal([]byte(epRaw), &ep)

	infoRaw, err := m.runner.Exec(ctx, exe, []string{"--context", dockerCtx, "info", "--format", `{"id":{{json .ID}},"root":{{json .DockerRootDir}},"os":{{json .OSType}}}`}, 15*time.Second)
	if err != nil {
		return DaemonIdentity{}, err
	}
	var info struct {
		ID   string `json:"id"`
		Root string `json:"root"`
		OS   string `json:"os"`
	}
	if err := json.Unmarshal([]byte(infoRaw), &info); err != nil || info.ID == "" {
		return DaemonIdentity{}, fmt.Errorf("无法确认 Docker daemon 身份")
	}
	var exeSize int64
	if fi, err := os.Stat(exe); err == nil {
		exeSize = fi.Size()
	}
	resolved := DaemonIdentity{
		Context:  dockerCtx,
		Endpoint: ep.Host,
		DaemonID: info.ID,
		Root:     info.Root,
		OS:       info.OS,
		ExePath:  exe,
		ExeSize:  exeSize,
	}
	m.identityMu.Lock()
	if m.cachedIdentity == nil {
		m.cachedIdentity = map[string]cachedDaemonIdentity{}
	}
	expires := time.Now().Add(daemonIdentityTTL)
	entry := cachedDaemonIdentity{identity: resolved, expiresAt: expires}
	m.cachedIdentity[dockerCtx] = entry
	m.identityMu.Unlock()
	return resolved, nil
}

func (m *Manager) invalidateIdentity(dockerCtx string) {
	m.identityMu.Lock()
	defer m.identityMu.Unlock()
	if m.cachedIdentity == nil {
		return
	}
	delete(m.cachedIdentity, dockerCtx)
	delete(m.cachedIdentity, "")
	for k := range m.cachedIdentity {
		if strings.HasPrefix(k, "host:") {
			delete(m.cachedIdentity, k)
		}
	}
}

func (m *Manager) callScoped(ctx context.Context, id DaemonIdentity, timeout time.Duration, args ...string) (string, error) {
	if strings.TrimSpace(id.Context) == "" {
		return m.runner.Exec(ctx, id.ExePath, args, timeout)
	}
	full := append([]string{"--context", id.Context}, args...)
	out, err := m.runner.Exec(ctx, id.ExePath, full, timeout)
	if err != nil {
		m.invalidateIdentity(id.Context)
	}
	return out, err
}

func (m *Manager) inspectBatch(ctx context.Context, id DaemonIdentity, kind string, ids []string) ([]map[string]any, error) {
	if len(ids) == 0 {
		return []map[string]any{}, nil
	}
	var out []map[string]any
	for start := 0; start < len(ids); start += 40 {
		end := start + 40
		if end > len(ids) {
			end = len(ids)
		}
		args := append([]string{kind, "inspect"}, ids[start:end]...)
		raw, err := m.callScoped(ctx, id, 30*time.Second, args...)
		if err != nil {
			return nil, err
		}
		var batch []map[string]any
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			return nil, err
		}
		out = append(out, batch...)
	}
	return out, nil
}

func decodeJSONStream(text string) []map[string]any {
	dec := json.NewDecoder(strings.NewReader(text))
	var out []map[string]any
	for dec.More() {
		var val any
		if err := dec.Decode(&val); err != nil {
			break
		}
		switch typed := val.(type) {
		case []any:
			for _, item := range typed {
				if m, ok := item.(map[string]any); ok {
					out = append(out, m)
				}
			}
		case map[string]any:
			out = append(out, typed)
		}
	}
	return out
}

func groupBuilders(rows []map[string]any) []BuilderGroup {
	type keyT struct {
		driver  string
		workers string
	}
	groups := map[keyT]*BuilderGroup{}
	var order []keyT
	for _, r := range rows {
		drv, _ := r["Driver"].(string)
		name, _ := r["Name"].(string)
		workerSet := map[string]bool{}
		epSet := map[string]bool{}
		if nodes, ok := r["Nodes"].([]any); ok {
			for _, n := range nodes {
				nm, _ := n.(map[string]any)
				if ep, _ := nm["Endpoint"].(string); ep != "" {
					epSet[ep] = true
				}
				for _, wid := range toStringSlice(nm["IDs"]) {
					workerSet[wid] = true
				}
			}
		}
		workers := mapKeysSorted(workerSet)
		wKey := strings.Join(workers, ",")
		if wKey == "" {
			wKey = "alias:" + name
		}
		k := keyT{driver: drv, workers: wKey}
		g, exists := groups[k]
		if !exists {
			g = &BuilderGroup{Driver: drv, Workers: workers}
			groups[k] = g
			order = append(order, k)
		}
		if name != "" && !contains(g.Aliases, name) {
			g.Aliases = append(g.Aliases, name)
			sort.Strings(g.Aliases)
		}
		for ep := range epSet {
			if !contains(g.Endpoints, ep) {
				g.Endpoints = append(g.Endpoints, ep)
				sort.Strings(g.Endpoints)
			}
		}
	}
	out := make([]BuilderGroup, 0, len(order))
	for _, k := range order {
		out = append(out, *groups[k])
	}
	return out
}

func parseHumanSize(s string) int64 {
	s = strings.TrimSpace(strings.ToUpper(s))
	if s == "" || s == "0B" {
		return 0
	}
	units := []struct {
		suf string
		mul float64
	}{
		{"TIB", 1 << 40}, {"TB", 1e12},
		{"GIB", 1 << 30}, {"GB", 1e9},
		{"MIB", 1 << 20}, {"MB", 1e6},
		{"KIB", 1 << 10}, {"KB", 1e3},
		{"B", 1},
	}
	for _, u := range units {
		if strings.HasSuffix(s, u.suf) {
			numStr := strings.TrimSpace(strings.TrimSuffix(s, u.suf))
			v, err := strconv.ParseFloat(numStr, 64)
			if err == nil {
				return int64(v * u.mul)
			}
		}
	}
	return 0
}

func uniqueSorted(in []string) []string {
	m := map[string]bool{}
	for _, s := range in {
		if s != "" {
			m[s] = true
		}
	}
	return mapKeysSorted(m)
}

func mapKeysSorted(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func toStringSlice(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, x := range arr {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func firstArg(args []string) string {
	if len(args) == 0 {
		return ""
	}
	return args[0]
}

type containerLifecyclePayload struct {
	Context    string `json:"context"`
	ExePath    string `json:"exe_path"`
	ID         string `json:"id"`
	Name       string `json:"name"`
	Action     string `json:"action"`
	WasRunning bool   `json:"was_running"`
}

func init() {
	safety.RegisterReplayer("docker_container_lifecycle", func(ctx context.Context, raw json.RawMessage) error {
		var p containerLifecyclePayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		runner := runnerForReplay()
		switch p.Action {
		case "stop":
			if !p.WasRunning {
				return nil
			}
			_, err := runner.Exec(ctx, p.ExePath, []string{"--context", p.Context, "container", "start", p.ID}, 60*time.Second)
			return err
		case "start", "restart":
			if p.WasRunning {
				return nil
			}
			_, err := runner.Exec(ctx, p.ExePath, []string{"--context", p.Context, "container", "stop", p.ID}, 60*time.Second)
			return err
		default:
			return nil
		}
	})
}

func (m *Manager) ControlContainer(ctx context.Context, dockerCtx, ref, action string, tok safety.ConfirmToken) (map[string]any, error) {
	ctx, span := m.tel.StartFlow(ctx, "更新预览实例")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	action = strings.TrimSpace(strings.ToLower(action))
	if action != "stop" && action != "start" && action != "restart" {
		retErr = safety.NewInvalidError("不支持的容器操作（仅支持 stop、start、restart）: " + action)
		return nil, retErr
	}
	if err := safety.RequireConfirmed(tok, fmt.Sprintf("对容器 %s 执行 %s", ref, action)); err != nil {
		retErr = err
		return nil, err
	}
	containers, id, err := m.inspectContainersWithCache(ctx, dockerCtx, false)
	if err != nil {
		retErr = err
		return nil, err
	}
	if err := assertLocalEndpoint(id.Endpoint); err != nil {
		retErr = err
		return nil, err
	}
	target, err := resolveContainerByRef(containers, ref)
	if err != nil {
		retErr = err
		return nil, err
	}
	if (action == "stop" || action == "restart") && m.guard != nil {
		if reason, prot := m.guard.CheckProtectedContainer(target); prot {
			retErr = safety.NewBlockedError("protected_container", reason)
			return nil, retErr
		}
	}
	if action == "stop" && m.claims != nil {
		if err := m.claims.AssertDockerUnclaimed(id.DaemonID, "container", []string{target.ID}); err != nil {
			retErr = err
			return nil, err
		}
	}

	payload := containerLifecyclePayload{
		Context:    id.Context,
		ExePath:    id.ExePath,
		ID:         target.ID,
		Name:       target.Name,
		Action:     action,
		WasRunning: target.Running,
	}
	steps := []safety.TxStep{
		{
			Kind:    "docker_container_lifecycle",
			Target:  target.Name,
			Summary: fmt.Sprintf("执行容器 %s: %s (%s)", action, target.Name, target.ID[:12]),
			Payload: payload,
			Apply: func(c context.Context) error {
				if action == "stop" && !target.Running {
					return nil
				}
				if action == "start" && target.Running {
					return nil
				}
				_, execErr := m.callScoped(c, id, 90*time.Second, "container", action, target.ID)
				return execErr
			},
			Rollback: func(c context.Context) error {
				if action == "stop" && target.Running {
					_, rbErr := m.callScoped(c, id, 60*time.Second, "container", "start", target.ID)
					return rbErr
				}
				if (action == "start" || action == "restart") && !target.Running {
					_, rbErr := m.callScoped(c, id, 60*time.Second, "container", "stop", target.ID)
					return rbErr
				}
				return nil
			},
		},
	}
	je, err := safety.RunJournaled(ctx, m.dataDir, "容器"+action, telemetry.TraceIDFromContext(ctx), tok, steps)
	if err != nil {
		retErr = err
		return nil, err
	}
	updated := target
	if freshList, _, fErr := m.inspectContainersWithCache(ctx, dockerCtx, false); fErr == nil {
		if refreshed, rErr := resolveContainerByRef(freshList, target.ID); rErr == nil {
			updated = refreshed
		}
	}
	m.tel.Audit(ctx, "更新预览实例", "container_"+action, target.Name, "ok", map[string]string{
		"container_id": target.ID,
		"status":       updated.Status,
	})
	return map[string]any{
		"operation_id": je.OperationID,
		"action":       action,
		"container_id": updated.ID,
		"name":         updated.Name,
		"running":      updated.Running,
		"status":       updated.Status,
		"started_at":   updated.StartedAt,
		"ports":        updated.Ports,
	}, nil
}

func (m *Manager) ContainerLogs(ctx context.Context, dockerCtx, ref string, tail int, sinceStart bool) (map[string]any, error) {
	containers, id, err := m.inspectContainersWithCache(ctx, dockerCtx, false)
	if err != nil {
		return nil, err
	}
	if err := assertLocalEndpoint(id.Endpoint); err != nil {
		return nil, err
	}
	target, err := resolveContainerByRef(containers, ref)
	if err != nil {
		return nil, err
	}
	if tail <= 0 {
		tail = 200
	}
	args := []string{"logs", "--tail", strconv.Itoa(tail)}
	if sinceStart && target.StartedAt != "" {
		args = append(args, "--since", target.StartedAt)
	}
	args = append(args, target.ID)
	raw, err := m.callScoped(ctx, id, 20*time.Second, args...)
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > tail {
		lines = lines[len(lines)-tail:]
	}
	return map[string]any{
		"container_id": target.ID,
		"name":         target.Name,
		"running":      target.Running,
		"status":       target.Status,
		"started_at":   target.StartedAt,
		"since_start":  sinceStart && target.StartedAt != "",
		"lines":        lines,
	}, nil
}

func assertLocalEndpoint(ep string) error {
	if ep != "" && !strings.HasPrefix(ep, "npipe://") && !strings.HasPrefix(ep, "unix://") {
		return safety.NewBlockedError("remote_endpoint_blocked", "仅允许操作本机 Docker endpoint，拒绝远程引擎: "+ep)
	}
	return nil
}

func resolveContainerByRef(containers []ContainerView, ref string) (ContainerView, error) {
	trimmed := strings.TrimPrefix(strings.TrimSpace(ref), "/")
	if trimmed == "" {
		return ContainerView{}, safety.NewInvalidError("必须指定容器完整 ID 或精确名称")
	}
	for _, c := range containers {
		if c.ID == trimmed || c.Name == trimmed {
			return c, nil
		}
	}
	return ContainerView{}, safety.NewInvalidError("未找到指定容器: " + trimmed)
}

func extractContainerPorts(rc map[string]any) []ContainerPortBinding {
	seen := map[string]ContainerPortBinding{}
	collect := func(portMap map[string]any) {
		for spec, rawBindings := range portMap {
			cPort, proto := parseContainerPortSpec(spec)
			if cPort <= 0 {
				continue
			}
			arr, ok := rawBindings.([]any)
			if !ok {
				continue
			}
			for _, item := range arr {
				bm, ok := item.(map[string]any)
				if !ok {
					continue
				}
				hpStr, _ := bm["HostPort"].(string)
				hp, err := strconv.Atoi(strings.TrimSpace(hpStr))
				if err != nil || hp <= 0 || hp > 65535 {
					continue
				}
				hip, _ := bm["HostIp"].(string)
				hip = strings.TrimSpace(hip)
				if hip == "" {
					hip = "0.0.0.0"
				}
				key := fmt.Sprintf("%s|%d|%d|%s", hip, hp, cPort, proto)
				seen[key] = ContainerPortBinding{
					HostIP:        hip,
					HostPort:      hp,
					ContainerPort: cPort,
					Protocol:      proto,
				}
			}
		}
	}
	if ns, ok := rc["NetworkSettings"].(map[string]any); ok {
		if pm, ok := ns["Ports"].(map[string]any); ok {
			collect(pm)
		}
	}
	if hc, ok := rc["HostConfig"].(map[string]any); ok {
		if pm, ok := hc["PortBindings"].(map[string]any); ok {
			collect(pm)
		}
	}
	out := make([]ContainerPortBinding, 0, len(seen))
	for _, v := range seen {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].HostPort != out[j].HostPort {
			return out[i].HostPort < out[j].HostPort
		}
		if out[i].ContainerPort != out[j].ContainerPort {
			return out[i].ContainerPort < out[j].ContainerPort
		}
		return out[i].HostIP < out[j].HostIP
	})
	return out
}

func parseContainerPortSpec(spec string) (int, string) {
	parts := strings.SplitN(strings.TrimSpace(spec), "/", 2)
	pt, err := strconv.Atoi(parts[0])
	if err != nil || pt <= 0 || pt > 65535 {
		return 0, ""
	}
	proto := "tcp"
	if len(parts) == 2 && parts[1] != "" {
		proto = strings.ToLower(parts[1])
	}
	return pt, proto
}
