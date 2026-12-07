package placement

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"

	"berth/internal/buildinfo"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/telemetry"

	"github.com/shirou/gopsutil/v4/process"
)

var (
	taskIDRe      = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$`)
	containerIDRe = regexp.MustCompile(`^[0-9a-f]{64}$`)
	imageIDRe     = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

type TaskResource struct {
	Kind     string `json:"kind"` // container | image | volume | build-cache
	ID       string `json:"id"`
	DaemonID string `json:"daemon_id"`
}

type TaskRegistration struct {
	TaskID      string         `json:"task_id"`
	Project     string         `json:"project"`
	Paths       []string       `json:"paths"`
	Resources   []TaskResource `json:"resources"`
	HostID      string         `json:"host"`
	UpdatedAt   float64        `json:"updated_at"`
	Status      string         `json:"status"` // active | released
	Stale       bool           `json:"stale"`
	OperationID string         `json:"operation_id,omitempty"`
}

type ToolCacheStatus struct {
	Tool      string `json:"tool"`
	Available bool   `json:"available"`
	CacheDir  string `json:"cache_dir,omitempty"`
	Bytes     int64  `json:"bytes"`
	Complete  bool   `json:"complete"`
	LockedBy  string `json:"locked_by,omitempty"`
}

type ToolCleanupPlanPayload struct {
	Tool       string `json:"tool"`
	CacheDir   string `json:"cache_dir"`
	Executable string `json:"executable"`
}

func ValidateTaskID(id string) error {
	if !taskIDRe.MatchString(id) {
		return safety.NewInvalidError("任务 ID 仅接受 1–80 位 ASCII 字母、数字、下划线或连字符")
	}
	return nil
}

func (m *Manager) RegisterTask(ctx context.Context, reg TaskRegistration) (TaskRegistration, error) {
	ctx, span := m.tel.StartFlow(ctx, "登记任务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := ValidateTaskID(reg.TaskID); err != nil {
		retErr = err
		return TaskRegistration{}, err
	}
	if !filepath.IsAbs(reg.Project) {
		retErr = safety.NewInvalidError("project 必须是现有项目的绝对目录")
		return TaskRegistration{}, retErr
	}
	if st, err := os.Stat(reg.Project); err != nil || !st.IsDir() {
		retErr = safety.NewInvalidError("project 目录不存在: " + reg.Project)
		return TaskRegistration{}, retErr
	}
	for _, p := range reg.Paths {
		if !filepath.IsAbs(p) {
			retErr = safety.NewInvalidError("paths 需要绝对路径列表: " + p)
			return TaskRegistration{}, retErr
		}
		if normPath(p) == normPath(reg.Project) {
			retErr = safety.NewInvalidError("不能把项目根目录当作共享缓存路径登记")
			return TaskRegistration{}, retErr
		}
	}
	for _, r := range reg.Resources {
		switch r.Kind {
		case "container":
			if !containerIDRe.MatchString(r.ID) {
				retErr = safety.NewInvalidError("容器登记必须使用 64 位完整 ID")
				return TaskRegistration{}, retErr
			}
		case "image":
			if !imageIDRe.MatchString(r.ID) {
				retErr = safety.NewInvalidError("镜像登记必须使用完整 sha256 ID")
				return TaskRegistration{}, retErr
			}
		case "volume", "build-cache":
			if strings.TrimSpace(r.ID) == "" {
				retErr = safety.NewInvalidError("资源登记缺少有效 ID")
				return TaskRegistration{}, retErr
			}
		default:
			retErr = safety.NewInvalidError("不支持的资源类型: " + r.Kind)
			return TaskRegistration{}, retErr
		}
		if strings.TrimSpace(r.DaemonID) == "" {
			retErr = safety.NewInvalidError("资源登记必须包含 daemon_id")
			return TaskRegistration{}, retErr
		}
	}

	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		retErr = err
		return TaskRegistration{}, err
	}
	defer lock.Release()

	path := filepath.Join(m.dataDir, "state", "tasks", reg.TaskID+".json")
	if _, err := os.Stat(path); err == nil {
		var prev TaskRegistration
		if err := safety.ReadJSON(path, &prev); err != nil {
			retErr = safety.NewBlockedError("corrupt_task", "已有任务登记损坏，拒绝覆盖")
			return TaskRegistration{}, retErr
		}
		if prev.HostID != buildinfo.HostID() || normPath(prev.Project) != normPath(reg.Project) {
			retErr = safety.NewBlockedError("task_id_taken", "任务 ID 已被其他项目占用，请使用唯一任务 ID")
			return TaskRegistration{}, retErr
		}
	}

	reg.HostID = buildinfo.HostID()
	reg.UpdatedAt = float64(time.Now().UnixNano()) / 1e9
	reg.Status = "active"
	reg.Stale = false
	reg.OperationID = telemetry.TraceIDFromContext(ctx)
	if reg.Paths == nil {
		reg.Paths = []string{}
	}
	if reg.Resources == nil {
		reg.Resources = []TaskResource{}
	}
	if err := safety.WriteJSONAtomic(path, &reg); err != nil {
		retErr = err
		return TaskRegistration{}, err
	}
	return reg, nil
}

func (m *Manager) ReleaseTask(ctx context.Context, taskID string) (TaskRegistration, error) {
	ctx, span := m.tel.StartFlow(ctx, "登记任务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := ValidateTaskID(taskID); err != nil {
		retErr = err
		return TaskRegistration{}, err
	}
	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		retErr = err
		return TaskRegistration{}, err
	}
	defer lock.Release()

	path := filepath.Join(m.dataDir, "state", "tasks", taskID+".json")
	var cur TaskRegistration
	if err := safety.ReadJSON(path, &cur); err != nil {
		retErr = safety.NewInvalidError("未找到任务登记: " + taskID)
		return TaskRegistration{}, retErr
	}
	if cur.HostID != buildinfo.HostID() {
		retErr = safety.NewBlockedError("cross_device_task", "不能释放其他设备的任务登记")
		return TaskRegistration{}, retErr
	}
	cur.Status = "released"
	cur.UpdatedAt = float64(time.Now().UnixNano()) / 1e9
	if err := safety.WriteJSONAtomic(path, &cur); err != nil {
		retErr = err
		return TaskRegistration{}, err
	}
	return cur, nil
}

func (m *Manager) ListTasks() ([]TaskRegistration, error) {
	dir := filepath.Join(m.dataDir, "state", "tasks")
	entries, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return []TaskRegistration{}, nil
	}
	if err != nil {
		return nil, err
	}
	now := float64(time.Now().UnixNano()) / 1e9
	out := make([]TaskRegistration, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		var tr TaskRegistration
		if err := safety.ReadJSON(filepath.Join(dir, e.Name()), &tr); err != nil {
			return nil, safety.NewBlockedError("corrupt_task_registry", "任务登记文件损坏，拒绝推断为空闲: "+e.Name())
		}
		if tr.HostID != buildinfo.HostID() {
			return nil, safety.NewBlockedError("cross_device_task_registry", "发现其他设备的任务登记，请核实状态目录")
		}
		if tr.Status != "active" && tr.Status != "released" {
			return nil, safety.NewBlockedError("corrupt_task_registry", "任务登记状态异常: "+e.Name())
		}
		tr.Stale = (now - tr.UpdatedAt) > 86400
		out = append(out, tr)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TaskID < out[j].TaskID })
	return out, nil
}

func (m *Manager) ActiveLockedPaths() ([]string, error) {
	tasks, err := m.ListTasks()
	if err != nil {
		return nil, err
	}
	var out []string
	for _, t := range tasks {
		if t.Status != "active" {
			continue
		}
		out = append(out, t.Paths...)
	}
	return out, nil
}

func (m *Manager) AssertPathUnclaimed(targetPath string) error {
	tasks, err := m.ListTasks()
	if err != nil {
		return err
	}
	tp := normPath(targetPath)
	for _, t := range tasks {
		if t.Status != "active" {
			continue
		}
		for _, rp := range t.Paths {
			rk := normPath(rp)
			if tp == rk || strings.HasPrefix(tp, rk+string(os.PathSeparator)) || strings.HasPrefix(rk, tp+string(os.PathSeparator)) {
				return safety.NewBlockedError("task_path_claimed", fmt.Sprintf("任务 %s 仍登记使用此缓存目录，请由任务所有者核实并 release", t.TaskID))
			}
		}
	}
	return nil
}

func (m *Manager) AssertDockerUnclaimed(daemonID, kind string, ids []string) error {
	tasks, err := m.ListTasks()
	if err != nil {
		return err
	}
	idSet := map[string]bool{}
	for _, id := range ids {
		idSet[id] = true
	}
	for _, t := range tasks {
		if t.Status != "active" {
			continue
		}
		for _, r := range t.Resources {
			if r.DaemonID != daemonID {
				continue
			}
			if kind == "build-cache" || (r.Kind == kind && idSet[r.ID]) {
				return safety.NewBlockedError("task_docker_claimed", fmt.Sprintf("任务 %s 仍登记使用相关 Docker 资源，请由任务所有者核实并 release", t.TaskID))
			}
		}
	}
	return nil
}

func (m *Manager) InspectToolCaches(ctx context.Context, measure bool) ([]ToolCacheStatus, error) {
	tools := []string{"go", "uv", "pip", "npm", "pnpm", "yarn", "bun", "cargo", "gradle", "nuget"}
	tasks, taskErr := m.ListTasks()
	out := make([]ToolCacheStatus, 0, len(tools))
	for _, tool := range tools {
		exe, dir, err := m.probeToolCacheDir(ctx, tool)
		if err != nil || exe == "" || dir == "" {
			out = append(out, ToolCacheStatus{Tool: tool, Available: false})
			continue
		}
		st := ToolCacheStatus{Tool: tool, Available: true, CacheDir: dir, Complete: true}
		if taskErr == nil {
			for _, t := range tasks {
				if t.Status != "active" {
					continue
				}
				for _, rp := range t.Paths {
					if pathsOverlap(dir, rp) {
						st.LockedBy = t.TaskID
						break
					}
				}
			}
		}
		if measure {
			if fi, err := os.Stat(dir); err == nil && fi.IsDir() {
				st.Bytes, st.Complete = projects.MeasureDirectoryBounded(dir, 20000, 2*time.Second)
			}
		}
		out = append(out, st)
	}
	return out, nil
}

func (m *Manager) PlanToolCacheCleanup(ctx context.Context, tool string) (*safety.StoredPlan, error) {
	exe, cacheDir, err := m.probeToolCacheDir(ctx, tool)
	if err != nil {
		return nil, err
	}
	ctxDigest, err := toolCleanupContextDigest(tool, exe, cacheDir)
	if err != nil {
		return nil, err
	}
	payload := ToolCleanupPlanPayload{
		Tool:       tool,
		CacheDir:   cacheDir,
		Executable: exe,
	}
	return safety.SavePlan(m.dataDir, "tool-cache-cleanup", ctxDigest, payload)
}

func (m *Manager) ApplyToolCacheCleanup(ctx context.Context, plan *safety.StoredPlan, tok safety.ConfirmToken) (map[string]any, error) {
	ctx, span := m.tel.StartFlow(ctx, "清理工具缓存")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if !tok.Confirmed || !tok.IdleConfirmed {
		retErr = safety.NewBlockedError("idle_confirmation_required", "清理工具缓存需同时确认 --confirmed 与 --idle-confirmed")
		return nil, retErr
	}
	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		retErr = err
		return nil, err
	}
	defer lock.Release()

	var stored safety.StoredPlan
	planID := tok.PlanID
	if plan != nil && planID == "" {
		planID = plan.PlanID
	}
	if err := safety.ValidatePlanID(planID); err != nil {
		retErr = err
		return nil, retErr
	}
	if err := safety.ReadJSON(filepath.Join(m.dataDir, "state", "plans", planID+".json"), &stored); err != nil {
		retErr = safety.NewBlockedError("unknown_plan", "未找到清理计划: "+planID)
		return nil, retErr
	}
	payloadMap, ok := stored.Payload.(map[string]any)
	if !ok {
		retErr = safety.NewInvalidError("清理计划载荷格式无效")
		return nil, retErr
	}
	tool, _ := payloadMap["tool"].(string)
	exeNow, dirNow, err := m.probeToolCacheDir(ctx, tool)
	if err != nil {
		retErr = safety.NewBlockedError("tool_changed", fmt.Sprintf("重查工具 %s 缓存失败: %v", tool, err))
		return nil, retErr
	}
	curDigest, err := toolCleanupContextDigest(tool, exeNow, dirNow)
	if err != nil {
		retErr = err
		return nil, err
	}
	if err := safety.VerifyAndConsumePlan(m.dataDir, "tool-cache-cleanup", curDigest, tok, plan); err != nil {
		retErr = err
		return nil, err
	}
	if err := m.AssertPathUnclaimed(dirNow); err != nil {
		retErr = err
		return nil, err
	}
	if err := assertNoActiveToolProcess(ctx, tool); err != nil {
		retErr = err
		return nil, err
	}

	receipt := map[string]any{
		"tool":       tool,
		"cache_dir":  dirNow,
		"created_at": time.Now().UTC().Format(time.RFC3339),
		"status":     "ok",
	}

	if tool == "bun" || tool == "cargo" || tool == "gradle" {
		if err := validateCacheDirSafe(dirNow, m.homeDir, m.dataDir); err != nil {
			retErr = err
			return nil, retErr
		}
		if err := assertNoProcessUsingDir(ctx, dirNow); err != nil {
			retErr = err
			return nil, retErr
		}
		steps := []safety.TxStep{
			{
				Kind:    "tool_cache_trash",
				Target:  dirNow,
				Summary: fmt.Sprintf("将 %s 缓存目录移入回收站", tool),
				Payload: map[string]string{"tool": tool, "cache_dir": dirNow},
				Apply: func(context.Context) error {
					return safety.MoveToTrash(dirNow, tok)
				},
			},
			{
				Kind:    "tool_cache_recreate",
				Target:  dirNow,
				Summary: fmt.Sprintf("重建空 %s 缓存目录", tool),
				Payload: map[string]string{"tool": tool, "cache_dir": dirNow},
				Apply: func(context.Context) error {
					return os.MkdirAll(dirNow, 0o755)
				},
				Rollback: func(context.Context) error {
					_ = os.Remove(dirNow)
					return nil
				},
			},
		}
		je, jErr := safety.RunJournaledLocked(ctx, m.dataDir, "清理工具缓存", telemetry.TraceIDFromContext(ctx), steps)
		if je != nil && je.OperationID != "" {
			receipt["operation_id"] = je.OperationID
		}
		if jErr != nil {
			receipt["status"] = "failed"
			receipt["error"] = jErr.Error()
			_ = safety.WriteJSONAtomic(filepath.Join(m.dataDir, "state", "receipts", planID+".json"), receipt)
			retErr = jErr
			return receipt, retErr
		}
		_ = safety.WriteJSONAtomic(filepath.Join(m.dataDir, "state", "receipts", planID+".json"), receipt)
		m.tel.Audit(ctx, "清理工具缓存", "apply", tool, "ok", map[string]string{"cache_dir": dirNow, "method": "trash"})
		return receipt, nil
	}

	var args []string
	switch tool {
	case "go":
		args = []string{"clean", "-cache"}
	case "uv":
		args = []string{"cache", "prune"}
	case "pip":
		args = []string{"-m", "pip", "cache", "purge"}
	case "npm":
		args = []string{"cache", "clean", "--force"}
	case "pnpm":
		args = []string{"store", "prune"}
	case "yarn":
		args = []string{"cache", "clean"}
	case "nuget":
		baseExe := strings.TrimSuffix(strings.ToLower(filepath.Base(exeNow)), ".exe")
		if baseExe == "dotnet" {
			args = []string{"nuget", "locals", "http-cache", "--clear"}
		} else {
			args = []string{"locals", "all", "-clear"}
		}
	default:
		retErr = safety.NewInvalidError("不支持的清理工具: " + tool)
		return nil, retErr
	}

	cctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, exeNow, args...)
	hidePlacementWindow(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	runErr := cmd.Run()
	if cctx.Err() == context.DeadlineExceeded {
		receipt["status"] = "uncertain"
		_ = safety.WriteJSONAtomic(filepath.Join(m.dataDir, "state", "receipts", planID+".json"), receipt)
		retErr = safety.NewPartialError(fmt.Sprintf("%s 原生清理超过 120 秒超时，结果未完全确认", tool))
		return receipt, retErr
	}
	if runErr != nil {
		receipt["status"] = "failed"
		receipt["error"] = strings.TrimSpace(stderr.String())
		_ = safety.WriteJSONAtomic(filepath.Join(m.dataDir, "state", "receipts", planID+".json"), receipt)
		retErr = fmt.Errorf("%s 原生清理失败: %w", tool, runErr)
		return receipt, retErr
	}
	_ = safety.WriteJSONAtomic(filepath.Join(m.dataDir, "state", "receipts", planID+".json"), receipt)
	m.tel.Audit(ctx, "清理工具缓存", "apply", tool, "ok", map[string]string{"cache_dir": dirNow})
	return receipt, nil
}

func (m *Manager) resolveEnvVar(name string) string {
	if m.env == nil {
		return ""
	}
	userEnv, _ := m.env.ListUser()
	machEnv, _ := m.env.ListMachine()
	lookup := mergedEnvLookup(userEnv, machEnv)
	val, ok := lookup(name)
	if !ok || strings.TrimSpace(val) == "" {
		return ""
	}
	expanded := expandLocationWithEnv(val, m.homeDir, lookup)
	if unexpandedVarRe.MatchString(expanded) {
		return ""
	}
	return strings.TrimSpace(expanded)
}

func (m *Manager) probeToolCacheDir(ctx context.Context, tool string) (string, string, error) {
	switch tool {
	case "bun":
		exe, _ := exec.LookPath("bun")
		if exe == "" {
			return "", "", safety.NewInvalidError("未找到工具可执行文件: bun")
		}
		dir := m.resolveEnvVar("BUN_INSTALL_CACHE_DIR")
		if dir == "" {
			dir = filepath.Join(m.homeDir, ".bun", "install", "cache")
		}
		dir = filepath.Clean(dir)
		if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
			return exe, "", fmt.Errorf("bun 缓存目录不存在: %s", dir)
		}
		return exe, dir, nil

	case "cargo":
		exe, _ := exec.LookPath("cargo")
		if exe == "" {
			return "", "", safety.NewInvalidError("未找到工具可执行文件: cargo")
		}
		base := m.resolveEnvVar("CARGO_HOME")
		if base == "" {
			base = filepath.Join(m.homeDir, ".cargo")
		}
		dir := filepath.Clean(filepath.Join(base, "registry", "cache"))
		if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
			return exe, "", fmt.Errorf("cargo 缓存目录不存在: %s", dir)
		}
		return exe, dir, nil

	case "gradle":
		base := m.resolveEnvVar("GRADLE_USER_HOME")
		if base == "" {
			base = filepath.Join(m.homeDir, ".gradle")
		}
		dir := filepath.Clean(filepath.Join(base, "caches"))
		if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
			return "", "", fmt.Errorf("gradle 缓存目录不存在: %s", dir)
		}
		exe, _ := exec.LookPath("gradle")
		if exe == "" {
			exe = "gradle"
		}
		return exe, dir, nil

	case "nuget":
		if dotnetExe, _ := exec.LookPath("dotnet"); dotnetExe != "" {
			cctx, cancel := context.WithTimeout(ctx, 8*time.Second)
			defer cancel()
			cmd := exec.CommandContext(cctx, dotnetExe, "nuget", "locals", "http-cache", "--list")
			hidePlacementWindow(cmd)
			out, err := cmd.Output()
			if err != nil {
				return dotnetExe, "", fmt.Errorf("查询 nuget 缓存目录失败: %w", err)
			}
			dir := parseNugetHttpCacheOutput(string(out))
			if dir == "" {
				return dotnetExe, "", fmt.Errorf("nuget 返回了空的缓存目录")
			}
			return dotnetExe, filepath.Clean(dir), nil
		}
		nugetExe, _ := exec.LookPath("nuget")
		if nugetExe == "" {
			return "", "", safety.NewInvalidError("未找到工具可执行文件: nuget")
		}
		dir := m.resolveEnvVar("NUGET_PACKAGES")
		if dir == "" {
			dir = filepath.Join(m.homeDir, ".nuget", "packages")
		}
		dir = filepath.Clean(dir)
		if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
			return nugetExe, "", fmt.Errorf("nuget 缓存目录不存在: %s", dir)
		}
		return nugetExe, dir, nil
	}

	var exe string
	var args []string
	switch tool {
	case "go":
		exe, _ = exec.LookPath("go")
		args = []string{"env", "GOCACHE"}
	case "uv":
		exe, _ = exec.LookPath("uv")
		args = []string{"cache", "dir"}
	case "pip":
		exe, _ = exec.LookPath("python")
		if exe == "" && runtime.GOOS != "windows" {
			exe, _ = exec.LookPath("python3")
		}
		args = []string{"-m", "pip", "cache", "dir"}
	case "npm":
		exe, _ = exec.LookPath("npm")
		args = []string{"config", "get", "cache"}
	case "pnpm":
		exe, _ = exec.LookPath("pnpm")
		args = []string{"store", "path"}
	case "yarn":
		exe, _ = exec.LookPath("yarn")
		args = []string{"cache", "dir"}
	default:
		return "", "", safety.NewInvalidError("不支持的工具缓存清理: " + tool)
	}
	if exe == "" {
		return "", "", safety.NewInvalidError("未找到工具可执行文件: " + tool)
	}
	cctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, exe, args...)
	hidePlacementWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return exe, "", fmt.Errorf("查询 %s 缓存目录失败: %w", tool, err)
	}
	dir := strings.TrimSpace(string(out))
	if dir == "" || dir == "undefined" || dir == "null" {
		return exe, "", fmt.Errorf("%s 返回了空的缓存目录", tool)
	}
	return exe, filepath.Clean(dir), nil
}

func parseNugetHttpCacheOutput(out string) string {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		low := strings.ToLower(line)
		if idx := strings.Index(low, "http-cache:"); idx >= 0 {
			rest := strings.TrimSpace(line[idx+len("http-cache:"):])
			if rest != "" {
				return rest
			}
		}
		if _, rest, ok := strings.Cut(line, ":"); ok {
			rest = strings.TrimSpace(rest)
			if filepath.IsAbs(rest) {
				return rest
			}
		}
	}
	return ""
}

func validateCacheDirSafe(dir, homeDir, dataDir string) error {
	clean := filepath.Clean(strings.TrimSpace(dir))
	if clean == "" || clean == "." || !filepath.IsAbs(clean) {
		return safety.NewInvalidError("缓存目录路径无效: " + dir)
	}
	if filepath.Dir(clean) == clean {
		return safety.NewBlockedError("unsafe_cache_dir", "拒绝清理磁盘根目录: "+clean)
	}
	vol := filepath.VolumeName(clean)
	rel := strings.TrimPrefix(clean, vol)
	rel = strings.Trim(rel, string(os.PathSeparator)+"/")
	parts := strings.Split(rel, string(os.PathSeparator))
	if len(parts) < 2 {
		return safety.NewBlockedError("unsafe_cache_dir", "缓存目录层级过浅，拒绝清理: "+clean)
	}
	if homeDir != "" && normPath(clean) == normPath(homeDir) {
		return safety.NewBlockedError("unsafe_cache_dir", "拒绝清理用户主目录: "+clean)
	}
	if dataDir != "" && (normPath(clean) == normPath(dataDir) || isSubPath(dataDir, clean)) {
		return safety.NewBlockedError("unsafe_cache_dir", "拒绝清理 Berth 数据目录: "+clean)
	}
	info, err := os.Lstat(clean)
	if err != nil {
		return safety.NewInvalidError("缓存目录不存在: " + clean)
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return safety.NewBlockedError("unsafe_cache_dir", "缓存路径不是普通目录: "+clean)
	}
	if _, err := os.Readlink(clean); err == nil {
		return safety.NewBlockedError("unsafe_cache_dir", "拒绝清理符号链接或目录联接: "+clean)
	}
	return nil
}

func toolCleanupContextDigest(tool, exe, cacheDir string) (string, error) {
	var size int64
	var mtime int64
	if filepath.IsAbs(exe) {
		if fi, err := os.Stat(exe); err == nil && !fi.IsDir() {
			size = fi.Size()
			mtime = fi.ModTime().UnixNano()
		}
	}
	return safety.DigestValue(map[string]any{
		"tool":      tool,
		"exe":       normPath(exe),
		"exe_size":  size,
		"exe_mtime": mtime,
		"cache_dir": normPath(cacheDir),
	})
}

func assertNoActiveToolProcess(ctx context.Context, tool string) error {
	procs, err := process.ProcessesWithContext(ctx)
	if err != nil {
		return safety.NewBlockedError("process_unobservable", "无法检查当前活动进程，拒绝执行共享缓存清理")
	}
	selfPID := int32(os.Getpid())
	for _, p := range procs {
		if p.Pid == selfPID {
			continue
		}
		name, _ := p.NameWithContext(ctx)
		if matchesToolProcess(tool, name) {
			return safety.NewBlockedError("tool_busy", fmt.Sprintf("检测到进程 %s(%d) 正在运行，已阻止缓存清理", name, p.Pid))
		}
	}
	return nil
}

func matchesToolProcess(tool, procName string) bool {
	low := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(procName)), ".exe")
	switch tool {
	case "pip":
		return low == "pip" || strings.HasPrefix(low, "pip")
	case "cargo":
		return low == "cargo" || low == "rustc"
	case "nuget":
		return low == "nuget" || low == "dotnet"
	case "go", "uv", "npm", "pnpm", "yarn", "bun", "gradle":
		return low == tool
	default:
		return low == tool
	}
}

func pathsOverlap(a, b string) bool {
	na, nb := normPath(a), normPath(b)
	return na == nb || strings.HasPrefix(na, nb+string(os.PathSeparator)) || strings.HasPrefix(nb, na+string(os.PathSeparator))
}
