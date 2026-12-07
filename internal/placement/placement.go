package placement

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"berth/internal/buildinfo"
	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"

	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/shirou/gopsutil/v4/process"
)

const auditCacheTTL = 24 * time.Hour

type EnvStore interface {
	GetUser(name string) (string, bool, error)
	SetUser(name, value string) error
	DeleteUser(name string) error
	ListUser() (map[string]string, error)
	ListMachine() (map[string]string, error)
	Broadcast()
}

type MediaDetector interface {
	MediaOf(path string) string // ssd | hdd | unknown
	DiskGauges(ctx context.Context, minFreeGB float64) []DiskGauge
}

type DiskGauge struct {
	Mount      string  `json:"mount"`
	Media      string  `json:"media"` // ssd | hdd | unknown
	TotalGB    float64 `json:"total_gb"`
	FreeGB     float64 `json:"free_gb"`
	UsedGB     float64 `json:"used_gb"`
	UsedPct    float64 `json:"used_pct"`
	TotalBytes uint64  `json:"total_bytes,omitempty"`
	FreeBytes  uint64  `json:"free_bytes"`
	MinFreeGB  float64 `json:"min_free_gb,omitempty"`
	LowSpace   bool    `json:"low_space"`
}

type MediaFlowEdge struct {
	ID          string `json:"id"`
	SourceLabel string `json:"source_label"`
	Kind        string `json:"kind"` // env | link | runtime
	TargetDisk  string `json:"target_disk"`
	RealPath    string `json:"real_path"`
	Media       string `json:"media"`
	Problem     bool   `json:"problem"`
	Decision    string `json:"decision,omitempty"`
}

type PlacementItem struct {
	ID             string   `json:"id"`
	Label          string   `json:"label"`
	Kind           string   `json:"kind"` // env | link | path | dup | envdup | advisory
	CurrentPath    string   `json:"current_path,omitempty"`
	RealPath       string   `json:"real_path,omitempty"`
	TargetPath     string   `json:"target_path,omitempty"`
	Media          string   `json:"media"`
	Problem        bool     `json:"problem"`
	PendingRestart bool     `json:"pending_restart,omitempty"`
	Decision       string   `json:"decision,omitempty"` // accepted | declined | ""
	Note           string   `json:"note,omitempty"`
	Details        []string `json:"details,omitempty"`
}

type PlacementAudit struct {
	Status         string          `json:"status"` // ok | ask | remind
	Message        string          `json:"message"`
	HotRoot        string          `json:"hot_root"`
	HotFreeGB      float64         `json:"hot_free_gb"`
	MinFreeGB      float64         `json:"min_free_gb"`
	Ask            []string        `json:"ask"`
	Remind         []string        `json:"remind"`
	PendingRestart []string        `json:"pending_restart"`
	Disks          []DiskGauge     `json:"disks"`
	Flows          []MediaFlowEdge `json:"flows"`
	Items          []PlacementItem `json:"items"`
	CheckedAt      string          `json:"checked_at"`
	Cached         bool            `json:"cached"`
}

type PolicyState struct {
	HostID      string            `json:"host_id"`
	HotRoot     string            `json:"hot_root"`
	MinFreeGB   float64           `json:"min_free_gb"`
	Decisions   map[string]string `json:"decisions"` // accepted | declined
	Environment map[string]string `json:"environment"`
	UpdatedAt   string            `json:"updated_at"`
}

type MemorySample struct {
	SampledAt      string              `json:"sampled_at"`
	TotalGB        float64             `json:"total_gb"`
	AvailableGB    float64             `json:"available_gb"`
	UsedPct        float64             `json:"used_pct"`
	VmmemWSLMB     float64             `json:"vmmem_wsl_mb"`
	WSLCacheGB     float64             `json:"wsl_cache_gb,omitempty"`
	WSLReclaimMode string              `json:"wsl_reclaim_mode"`
	Verdict        string              `json:"verdict"`
	TopProcesses   []ProcMemFootprint  `json:"top_processes"`
	Containers     []ContainerMemUsage `json:"containers,omitempty"`
}

type ContainerMemUsage struct {
	Name  string  `json:"name"`
	MemMB float64 `json:"mem_mb"`
}

type ProcMemFootprint struct {
	PID   int32   `json:"pid"`
	Name  string  `json:"name"`
	MemMB float64 `json:"mem_mb"`
}

type DowntimePreflight struct {
	Blocked      bool                    `json:"blocked"`
	Checks       []PreflightCheck        `json:"checks"`
	SoftwareList []SoftwareStopCandidate `json:"software_list"`
}

type PreflightCheck struct {
	Name   string `json:"name"`
	Level  string `json:"level"` // ok | warn | block
	Detail string `json:"detail"`
}

type SoftwareStopCandidate struct {
	ID      string   `json:"id"`
	Label   string   `json:"label"`
	Action  string   `json:"action"`
	Names   []string `json:"names"`
	Checked bool     `json:"checked"`
}

type Manager struct {
	dataDir string
	homeDir string
	cfg     *config.Store
	tel     *telemetry.Manager
	env     EnvStore
	media   MediaDetector
}

var unexpandedVarRe = regexp.MustCompile(`(%[A-Za-z_][A-Za-z0-9_]*%|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)`)

func NewManager(dataDir string, cfg *config.Store, tel *telemetry.Manager, env EnvStore, media MediaDetector) *Manager {
	home, _ := os.UserHomeDir()
	if env == nil {
		env = NewSystemEnvStore()
	}
	if media == nil {
		media = NewSystemMediaDetector()
	}
	return &Manager{
		dataDir: dataDir,
		homeDir: home,
		cfg:     cfg,
		tel:     tel,
		env:     env,
		media:   media,
	}
}

func (m *Manager) HasEntry(dir string) (bool, error) {
	raw, ok, err := m.env.GetUser(pathVarName())
	if err != nil || !ok {
		return false, err
	}
	target := normPath(dir)
	for _, entry := range strings.Split(raw, string(os.PathListSeparator)) {
		e := strings.TrimSpace(entry)
		if e != "" && normPath(e) == target {
			return true, nil
		}
	}
	return false, nil
}

func (m *Manager) GetRaw() (string, error) {
	raw, _, err := m.env.GetUser(pathVarName())
	return raw, err
}

func (m *Manager) AddEntry(dir string) (string, error) {
	raw, _, err := m.env.GetUser(pathVarName())
	if err != nil {
		return "", err
	}
	has, _ := m.HasEntry(dir)
	if has {
		return raw, nil
	}
	next := dir
	if strings.TrimSpace(raw) != "" {
		next = strings.TrimRight(raw, string(os.PathListSeparator)) + string(os.PathListSeparator) + dir
	}
	if err := m.env.SetUser(pathVarName(), next); err != nil {
		return raw, err
	}
	m.env.Broadcast()
	return raw, nil
}

// RemoveEntry 从用户 PATH 变量中精确移除匹配 dir 的条目（其余条目原样保留），返回修改前的原始值。
func (m *Manager) RemoveEntry(dir string) (string, error) {
	raw, _, err := m.env.GetUser(pathVarName())
	if err != nil {
		return "", err
	}
	target := normPath(dir)
	entries := strings.Split(raw, string(os.PathListSeparator))
	kept := entries[:0]
	changed := false
	for _, entry := range entries {
		e := strings.TrimSpace(entry)
		if e != "" && normPath(e) == target {
			changed = true
			continue
		}
		kept = append(kept, entry)
	}
	if !changed {
		return raw, nil
	}
	next := strings.Join(kept, string(os.PathListSeparator))
	if strings.TrimSpace(next) == "" {
		if err := m.env.DeleteUser(pathVarName()); err != nil {
			return raw, err
		}
	} else if err := m.env.SetUser(pathVarName(), next); err != nil {
		return raw, err
	}
	m.env.Broadcast()
	return raw, nil
}

func (m *Manager) RestoreRaw(raw string) error {
	if raw == "" {
		if err := m.env.DeleteUser(pathVarName()); err != nil {
			return err
		}
	} else {
		if err := m.env.SetUser(pathVarName(), raw); err != nil {
			return err
		}
	}
	m.env.Broadcast()
	return nil
}

func (m *Manager) policyPath() string {
	return filepath.Join(m.dataDir, "state", "placement-policy.json")
}

func (m *Manager) auditCachePath() string {
	return filepath.Join(m.dataDir, "state", "placement-audit.json")
}

func (m *Manager) LoadPolicy() (*PolicyState, error) {
	var ps PolicyState
	err := safety.ReadJSON(m.policyPath(), &ps)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if ps.HostID != "" && ps.HostID != buildinfo.HostID() {
		return nil, safety.NewBlockedError("cross_device_policy", "检测到其他设备的磁盘策略文件，拒绝直接沿用")
	}
	if ps.Decisions == nil {
		ps.Decisions = map[string]string{}
	}
	if ps.Environment == nil {
		ps.Environment = map[string]string{}
	}
	return &ps, nil
}

func (m *Manager) Audit(ctx context.Context, fresh bool) (PlacementAudit, error) {
	ctx, span := m.tel.StartFlow(ctx, "检查磁盘位置")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if !fresh {
		if fi, err := os.Stat(m.auditCachePath()); err == nil && time.Since(fi.ModTime()) < auditCacheTTL {
			var cached PlacementAudit
			if safety.ReadJSON(m.auditCachePath(), &cached) == nil && cached.CheckedAt != "" {
				// 缓存只保留慢项（介质类型、环境变量盘点、条目决策）；剩余空间每次现读，
				// 否则 Berth 之外的删改要等缓存过期（最长 24h）才能反映出来。
				cached.Disks = RefreshDiskFree(ctx, cached.Disks)
				if live, ok := LiveFreeGB(cached.HotRoot); ok {
					cached.HotFreeGB = round1(live)
				} else {
					cached.HotFreeGB = round1(freeGBForPath(cached.HotRoot, cached.Disks))
				}
				cached.Cached = true
				return cached, nil
			}
		}
	}

	snap, _ := m.cfg.Snapshot()
	pol, err := m.LoadPolicy()
	if err != nil {
		retErr = err
		return PlacementAudit{}, err
	}
	hotRoot := expandLocation(snap.Workspace.HotRootDarwin, m.homeDir)
	if runtime.GOOS == "windows" {
		hotRoot = expandLocation(snap.Workspace.HotRootWindows, m.homeDir)
	}
	minFree := snap.Workspace.MinFreeGB
	decisions := map[string]string{}
	if pol != nil {
		if pol.HotRoot != "" {
			hotRoot = pol.HotRoot
		}
		if pol.MinFreeGB > 0 {
			minFree = pol.MinFreeGB
		}
		for k, v := range pol.Decisions {
			decisions[k] = v
		}
	}

	gauges := m.media.DiskGauges(ctx, minFree)
	hotFree := freeGBForPath(hotRoot, gauges)

	userEnv, _ := m.env.ListUser()
	machEnv, _ := m.env.ListMachine()

	var items []PlacementItem
	var flows []MediaFlowEdge
	var askList []string
	var remindList []string
	var pendingRestart []string

	curPlatform := runtime.GOOS
	for _, rule := range snap.CacheItems {
		if !containsPlatform(rule.Platforms, curPlatform) {
			continue
		}
		target := filepath.Clean(filepath.Join(hotRoot, rule.DefaultSubdir))
		var curVal string
		pend := false
		for _, ev := range rule.EnvVars {
			if v, ok := userEnv[ev]; ok && v != "" {
				curVal = v
				procV := os.Getenv(ev)
				if procV != "" && normPath(expandLocation(procV, m.homeDir)) != normPath(expandLocation(v, m.homeDir)) {
					pend = true
				}
				break
			}
			// 用户级未设置时回退到机器级（注入的环境变量表），
			// 而不是进程环境，避免沙箱/测试读到宿主机真实变量。
			if v, ok := machEnv[ev]; ok && v != "" {
				curVal = v
				break
			}
		}
		if curVal == "" {
			curVal = defaultToolFallback(rule.ID, m.homeDir)
		}
		expanded := expandLocationWithEnv(curVal, m.homeDir, mergedEnvLookup(userEnv, machEnv))
		realPath := resolveRealPath(expanded)
		media := m.media.MediaOf(realPath)
		dec := decisions[rule.ID]
		problem := media == "hdd"
		if problem {
			pend = false
		}
		if pend {
			pendingRestart = append(pendingRestart, rule.ID)
		}
		items = append(items, PlacementItem{
			ID:             rule.ID,
			Label:          rule.Label,
			Kind:           "env",
			CurrentPath:    expanded,
			RealPath:       realPath,
			TargetPath:     target,
			Media:          media,
			Problem:        problem,
			PendingRestart: pend,
			Decision:       dec,
			Note:           rule.Note,
		})
		flows = append(flows, MediaFlowEdge{
			ID:          rule.ID,
			SourceLabel: rule.Label,
			Kind:        "env",
			TargetDisk:  volumeRootOf(realPath),
			RealPath:    realPath,
			Media:       media,
			Problem:     problem && dec != "declined",
			Decision:    dec,
		})
	}

	for _, li := range m.scanFirstLevelLinks() {
		li.Decision = decisions[li.ID]
		items = append(items, li)
		flows = append(flows, MediaFlowEdge{
			ID:          li.ID,
			SourceLabel: li.Label,
			Kind:        "link",
			TargetDisk:  volumeRootOf(li.RealPath),
			RealPath:    li.RealPath,
			Media:       li.Media,
			Problem:     li.Problem && li.Decision != "declined",
			Decision:    li.Decision,
		})
	}

	if runtime.GOOS == "windows" {
		_, dupRemoved, missingWarn := analyzePathHygiene(userEnv[pathVarName()], machEnv[pathVarName()])
		if len(dupRemoved) > 0 || len(missingWarn) > 0 {
			var details []string
			for _, d := range dupRemoved {
				details = append(details, "重复项（可清理）: "+d)
			}
			for _, w := range missingWarn {
				details = append(details, "目录不存在（仅提示，不自动删除）: "+w)
			}
			items = append(items, PlacementItem{
				ID:       "path:user",
				Label:    fmt.Sprintf("用户 PATH（%d 条重复，%d 条不存在提示）", len(dupRemoved), len(missingWarn)),
				Kind:     "path",
				Media:    "-",
				Problem:  len(dupRemoved) > 0,
				Decision: decisions["path:user"],
				Details:  details,
			})
		}
		for _, ec := range scanEnvConflicts(userEnv, machEnv) {
			ec.Decision = decisions[ec.ID]
			items = append(items, ec)
		}
		if wslItem := m.scanWSLConfigIssue(); wslItem != nil {
			wslItem.Decision = decisions[wslItem.ID]
			items = append(items, *wslItem)
		}
	}

	combinedPath := userEnv[pathVarName()] + string(os.PathListSeparator) + machEnv[pathVarName()]
	if runtime.GOOS != "windows" && combinedPath == string(os.PathListSeparator) {
		if _, isSys := m.env.(*SystemEnvStore); isSys {
			combinedPath = os.Getenv("PATH")
		}
	}
	for _, dupItem := range scanDuplicateTools(combinedPath) {
		dupItem.Decision = decisions[dupItem.ID]
		items = append(items, dupItem)
	}
	for _, rtItem := range m.scanHDDRuntimeDirs(userEnv, machEnv, hotRoot) {
		rtItem.Decision = decisions[rtItem.ID]
		items = append(items, rtItem)
		flows = append(flows, MediaFlowEdge{
			ID:          rtItem.ID,
			SourceLabel: rtItem.Label,
			Kind:        "runtime",
			TargetDisk:  volumeRootOf(rtItem.RealPath),
			RealPath:    rtItem.RealPath,
			Media:       rtItem.Media,
			Problem:     rtItem.Problem && rtItem.Decision != "declined",
			Decision:    rtItem.Decision,
		})
	}

	decidedBefore := pol != nil && len(pol.Decisions) > 0
	for _, it := range items {
		if !it.Problem || it.PendingRestart {
			continue
		}
		if it.Decision == "declined" {
			continue
		}
		if !decidedBefore && it.Decision == "" {
			askList = append(askList, it.ID)
		} else {
			remindList = append(remindList, it.ID)
		}
	}
	if decidedBefore && hotFree > 0 && hotFree < minFree {
		remindList = append(remindList, "ssd:low-space")
	}

	status := "ok"
	msg := "高频读写全部位于固态盘，环境正常"
	if len(askList) > 0 {
		status = "ask"
		msg = fmt.Sprintf("发现 %d 项高频缓存位于机械盘或待整理，请确认迁移策略", len(askList))
	} else if len(remindList) > 0 {
		status = "remind"
		msg = fmt.Sprintf("检测到 %d 项环境漂移或空间告警", len(remindList))
	}

	res := PlacementAudit{
		Status:         status,
		Message:        msg,
		HotRoot:        hotRoot,
		HotFreeGB:      round1(hotFree),
		MinFreeGB:      minFree,
		Ask:            nonNilSlice(askList),
		Remind:         nonNilSlice(remindList),
		PendingRestart: nonNilSlice(pendingRestart),
		Disks:          gauges,
		Flows:          flows,
		Items:          items,
		CheckedAt:      time.Now().UTC().Format(time.RFC3339),
		Cached:         false,
	}
	_ = safety.WriteJSONAtomic(m.auditCachePath(), &res)
	return res, nil
}

func (m *Manager) Apply(ctx context.Context, acceptIDs, declineIDs []string, customHotRoot string, minFreeGB float64, tok safety.ConfirmToken) (PlacementAudit, error) {
	return m.ApplyWithMode(ctx, acceptIDs, declineIDs, customHotRoot, minFreeGB, "keep", tok)
}

func (m *Manager) ApplyWithMode(ctx context.Context, acceptIDs, declineIDs []string, customHotRoot string, minFreeGB float64, oldCacheMode string, tok safety.ConfirmToken) (PlacementAudit, error) {
	ctx, span := m.tel.StartFlow(ctx, "修改环境变量")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "应用磁盘缓存位置策略"); err != nil {
		retErr = err
		return PlacementAudit{}, err
	}

	mode := strings.TrimSpace(strings.ToLower(oldCacheMode))
	if mode == "" {
		mode = "keep"
	}
	switch mode {
	case "keep", "migrate", "trash":
	default:
		retErr = safety.NewInvalidError("不支持的旧缓存处置模式: " + oldCacheMode)
		return PlacementAudit{}, retErr
	}

	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		retErr = err
		return PlacementAudit{}, err
	}
	lockReleased := false
	releaseLock := func() {
		if !lockReleased {
			lockReleased = true
			_ = lock.Release()
		}
	}
	defer releaseLock()

	snap, _ := m.cfg.Snapshot()
	pol, err := m.LoadPolicy()
	if err != nil {
		retErr = err
		return PlacementAudit{}, err
	}
	if pol == nil {
		pol = &PolicyState{
			HostID:      buildinfo.HostID(),
			Decisions:   map[string]string{},
			Environment: map[string]string{},
		}
	}
	hotRoot := pol.HotRoot
	if customHotRoot != "" {
		hotRoot = expandLocation(customHotRoot, m.homeDir)
	}
	if hotRoot == "" {
		if runtime.GOOS == "windows" {
			hotRoot = expandLocation(snap.Workspace.HotRootWindows, m.homeDir)
		} else {
			hotRoot = expandLocation(snap.Workspace.HotRootDarwin, m.homeDir)
		}
	}
	if m.media.MediaOf(hotRoot) == "hdd" {
		retErr = safety.NewBlockedError("hot_root_on_hdd", "拒绝将高频缓存根目录设置在机械硬盘上: "+hotRoot)
		return PlacementAudit{}, retErr
	}
	if minFreeGB <= 0 {
		if pol.MinFreeGB > 0 {
			minFreeGB = pol.MinFreeGB
		} else {
			minFreeGB = snap.Workspace.MinFreeGB
		}
	}

	gauges := m.media.DiskGauges(ctx, minFreeGB)
	hotFree := freeGBForPath(hotRoot, gauges)
	if len(acceptIDs) > 0 && hotFree > 0 && hotFree < minFreeGB {
		retErr = safety.NewBlockedError("insufficient_ssd_space", fmt.Sprintf("固态盘可用空间 %.1f GB 低于设定下限 %.1f GB，已停止修改", hotFree, minFreeGB))
		return PlacementAudit{}, retErr
	}

	ruleByID := map[string]config.CacheItemRule{}
	for _, r := range snap.CacheItems {
		ruleByID[r.ID] = r
	}

	userEnv, _ := m.env.ListUser()
	machEnv, _ := m.env.ListMachine()
	envLookup := mergedEnvLookup(userEnv, machEnv)
	handledPrevDirs := map[string]bool{}

	var steps []safety.TxStep
	for _, id := range acceptIDs {
		pol.Decisions[id] = "accepted"
		rule, isCache := ruleByID[id]
		if !isCache {
			continue
		}
		if id == "gradle" && hasGradleUserConfig(m.homeDir) {
			continue
		}
		target := filepath.Clean(filepath.Join(hotRoot, rule.DefaultSubdir))

		var prevDir string
		hasPrevDir := false
		if mode == "migrate" || mode == "trash" {
			var resolveErr error
			prevDir, hasPrevDir, resolveErr = m.resolveEligiblePrevCacheDir(ctx, rule, target, hotRoot, userEnv, machEnv, envLookup, handledPrevDirs)
			if resolveErr != nil {
				retErr = resolveErr
				return PlacementAudit{}, retErr
			}
		}

		if mode == "migrate" && hasPrevDir {
			srcDir := prevDir
			dstDir := target
			ruleID := rule.ID
			ruleLabel := rule.Label
			_, tErr := os.Lstat(dstDir)
			targetExisted := tErr == nil
			steps = append(steps, safety.TxStep{
				Kind:               "cache_migrate_copy",
				Target:             dstDir,
				Summary:            fmt.Sprintf("复制 %s 旧缓存到 %s", ruleLabel, dstDir),
				Payload:            map[string]any{"id": ruleID, "src": srcDir, "dst": dstDir, "target_existed": targetExisted},
				RollbackOnApplyErr: true,
				Apply: func(context.Context) error {
					return copyDirectoryTree(srcDir, dstDir)
				},
				Rollback: func(context.Context) error {
					if !targetExisted {
						return os.RemoveAll(dstDir)
					}
					return nil
				},
			})
		}

		for _, ev := range rule.EnvVars {
			envName := ev
			prevVal, existed, _ := m.env.GetUser(envName)
			pol.Environment[envName] = target
			steps = append(steps, safety.TxStep{
				Kind:    "user_env_set",
				Target:  envName,
				Summary: fmt.Sprintf("设置用户环境变量 %s = %s", envName, target),
				Payload: envStepPayload{Name: envName, Existed: existed, PrevValue: prevVal, NextValue: target},
				Apply: func(context.Context) error {
					return m.env.SetUser(envName, target)
				},
				Rollback: func(context.Context) error {
					if !existed {
						return m.env.DeleteUser(envName)
					}
					return m.env.SetUser(envName, prevVal)
				},
			})
		}
		if rule.PnpmRCKey != "" {
			rcPath := pnpmGlobalRCPath(m.homeDir)
			prevRC, rcExisted := readOptionalFile(rcPath)
			nextRC := upsertKeyValueRC(string(prevRC), rule.PnpmRCKey, target)
			steps = append(steps, safety.TxStep{
				Kind:    "pnpm_rc_write",
				Target:  rcPath,
				Summary: "更新 pnpm 全局 store-dir 配置",
				Payload: fileBackupPayload{Path: rcPath, Existed: rcExisted, Before: string(prevRC)},
				Apply: func(context.Context) error {
					return safety.WriteFileAtomic(rcPath, []byte(nextRC), 0o600)
				},
				Rollback: func(context.Context) error {
					if !rcExisted {
						_ = os.Remove(rcPath)
						return nil
					}
					return safety.WriteFileAtomic(rcPath, prevRC, 0o600)
				},
			})
		}

		if (mode == "migrate" || mode == "trash") && hasPrevDir {
			srcDir := prevDir
			dstDir := target
			ruleID := rule.ID
			ruleLabel := rule.Label
			steps = append(steps, safety.TxStep{
				Kind:    "cache_trash_old",
				Target:  srcDir,
				Summary: fmt.Sprintf("将 %s 旧缓存移入回收站 (%s)", ruleLabel, srcDir),
				Payload: map[string]string{"id": ruleID, "prev_dir": srcDir, "target": dstDir, "mode": mode},
				Apply: func(context.Context) error {
					return safety.MoveToTrash(srcDir, tok)
				},
				Rollback: func(context.Context) error {
					if mode == "migrate" {
						if _, err := os.Lstat(srcDir); os.IsNotExist(err) {
							if _, tErr := os.Stat(dstDir); tErr == nil {
								return copyDirectoryTree(dstDir, srcDir)
							}
						}
					}
					return nil
				},
			})
		}
	}
	for _, id := range declineIDs {
		pol.Decisions[id] = "declined"
	}
	pol.HotRoot = hotRoot
	pol.MinFreeGB = minFreeGB
	pol.HostID = buildinfo.HostID()
	pol.UpdatedAt = time.Now().UTC().Format(time.RFC3339)

	prevPolRaw, polExisted := readOptionalFile(m.policyPath())
	nextPolRaw, _ := json.MarshalIndent(pol, "", "  ")
	steps = append(steps, safety.TxStep{
		Kind:    "placement_policy_save",
		Target:  m.policyPath(),
		Summary: "保存本机磁盘位置决策",
		Payload: fileBackupPayload{Path: m.policyPath(), Existed: polExisted, Before: string(prevPolRaw)},
		Apply: func(context.Context) error {
			return safety.WriteFileAtomic(m.policyPath(), append(nextPolRaw, '\n'), 0o600)
		},
		Rollback: func(context.Context) error {
			if !polExisted {
				_ = os.Remove(m.policyPath())
				return nil
			}
			return safety.WriteFileAtomic(m.policyPath(), prevPolRaw, 0o600)
		},
	})

	if _, err := safety.RunJournaledLocked(ctx, m.dataDir, "修改环境变量", telemetry.TraceIDFromContext(ctx), steps); err != nil {
		retErr = err
		return PlacementAudit{}, err
	}
	releaseLock()
	m.env.Broadcast()
	_ = os.Remove(m.auditCachePath())
	m.tel.Audit(ctx, "修改环境变量", "apply_placement", hotRoot, "ok", map[string]string{
		"accepted":       strings.Join(acceptIDs, ","),
		"declined":       strings.Join(declineIDs, ","),
		"old_cache_mode": mode,
	})
	return m.Audit(ctx, true)
}

func (m *Manager) resolveEligiblePrevCacheDir(
	ctx context.Context,
	rule config.CacheItemRule,
	target, hotRoot string,
	userEnv, machEnv map[string]string,
	envLookup func(string) (string, bool),
	handled map[string]bool,
) (string, bool, error) {
	var curVal string
	for _, ev := range rule.EnvVars {
		if v, ok := userEnv[ev]; ok && v != "" {
			curVal = v
			break
		}
		if v, ok := machEnv[ev]; ok && v != "" {
			curVal = v
			break
		}
	}
	if curVal == "" {
		curVal = defaultToolFallback(rule.ID, m.homeDir)
	}
	expanded := expandLocationWithEnv(curVal, m.homeDir, envLookup)
	if unexpandedVarRe.MatchString(expanded) || !filepath.IsAbs(expanded) {
		return "", false, nil
	}
	prevDir := filepath.Clean(expanded)
	if normPath(prevDir) == normPath(target) {
		return "", false, nil
	}
	if isSubPath(prevDir, target) || isSubPath(target, prevDir) {
		return "", false, safety.NewBlockedError("cache_path_overlap", fmt.Sprintf("旧缓存目录 %s 与目标目录 %s 互相包含，拒绝迁移/回收", prevDir, target))
	}
	if filepath.Dir(prevDir) == prevDir ||
		(m.homeDir != "" && normPath(prevDir) == normPath(m.homeDir)) ||
		(m.dataDir != "" && (normPath(prevDir) == normPath(m.dataDir) || isSubPath(m.dataDir, prevDir))) ||
		(hotRoot != "" && isSubPath(hotRoot, prevDir)) {
		return "", false, nil
	}
	info, err := os.Lstat(prevDir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", false, nil
	}
	if _, err := os.Readlink(prevDir); err == nil {
		return "", false, nil
	}
	key := normPath(prevDir)
	if handled[key] {
		return "", false, nil
	}
	if err := m.AssertPathUnclaimed(prevDir); err != nil {
		return "", false, err
	}
	if err := assertNoProcessUsingDir(ctx, prevDir); err != nil {
		return "", false, err
	}
	if rule.CleanTool != "" {
		if err := assertNoActiveToolProcess(ctx, rule.CleanTool); err != nil {
			return "", false, err
		}
	}
	handled[key] = true
	return prevDir, true, nil
}

func (m *Manager) CleanUserPath(ctx context.Context, tok safety.ConfirmToken) (map[string]any, error) {
	ctx, span := m.tel.StartFlow(ctx, "修改环境变量")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "去重整理用户 PATH"); err != nil {
		retErr = err
		return nil, err
	}
	userMap, err := m.env.ListUser()
	if err != nil {
		retErr = err
		return nil, err
	}
	machMap, _ := m.env.ListMachine()
	prevPath := userMap[pathVarName()]
	cleaned, removedDups, missingAdvisory := analyzePathHygiene(prevPath, machMap[pathVarName()])
	if len(removedDups) == 0 {
		return map[string]any{
			"changed":          false,
			"removed":          []string{},
			"missing_advisory": missingAdvisory,
		}, nil
	}

	steps := []safety.TxStep{
		{
			Kind:    "user_env_set",
			Target:  pathVarName(),
			Summary: fmt.Sprintf("清理用户 PATH 中 %d 条重复项（保留全部未展开变量与不存在目录）", len(removedDups)),
			Payload: envStepPayload{Name: pathVarName(), Existed: true, PrevValue: prevPath, NextValue: cleaned},
			Apply: func(context.Context) error {
				return m.env.SetUser(pathVarName(), cleaned)
			},
			Rollback: func(context.Context) error {
				return m.env.SetUser(pathVarName(), prevPath)
			},
		},
	}
	if _, err := safety.RunJournaled(ctx, m.dataDir, "修改环境变量", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
		retErr = err
		return nil, err
	}
	m.env.Broadcast()
	_ = os.Remove(m.auditCachePath())
	return map[string]any{
		"changed":          true,
		"removed":          removedDups,
		"missing_advisory": missingAdvisory,
	}, nil
}

func analyzePathHygiene(userPath, machinePath string) (cleaned string, removedDuplicates []string, missingAdvisory []string) {
	sep := string(os.PathListSeparator)
	machSet := map[string]bool{}
	for _, entry := range strings.Split(machinePath, sep) {
		raw := strings.TrimSpace(entry)
		if raw == "" || unexpandedVarRe.MatchString(raw) {
			continue
		}
		machSet[normPath(raw)] = true
	}

	seen := map[string]bool{}
	var kept []string
	for _, entry := range strings.Split(userPath, sep) {
		raw := strings.TrimSpace(entry)
		if raw == "" {
			continue
		}
		expanded := expandWindowsPercent(raw)
		if unexpandedVarRe.MatchString(expanded) {
			// ADR 0006：展开不了的变量保留不删
			key := strings.ToLower(raw)
			if !seen[key] {
				seen[key] = true
				kept = append(kept, raw)
			}
			continue
		}
		key := normPath(expanded)
		if seen[key] || machSet[key] {
			removedDuplicates = append(removedDuplicates, raw)
			continue
		}
		seen[key] = true
		kept = append(kept, raw)
		if st, err := os.Stat(expanded); err != nil || !st.IsDir() {
			// ADR 0006：目录不存在只提示，绝不自动删除
			missingAdvisory = append(missingAdvisory, raw)
		}
	}
	return strings.Join(kept, sep), nonNilSlice(removedDuplicates), nonNilSlice(missingAdvisory)
}

type dirSnapshot struct {
	fileCount int
	totalSize int64
	maxMtime  int64
}

func snapshotDirState(root string) (dirSnapshot, error) {
	var snap dirSnapshot
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path != root && d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		snap.fileCount++
		if !fi.IsDir() {
			snap.totalSize += fi.Size()
		}
		if mt := fi.ModTime().UnixNano(); mt > snap.maxMtime {
			snap.maxMtime = mt
		}
		return nil
	})
	return snap, err
}

func (m *Manager) RelocateDirectory(ctx context.Context, srcDir, dstDir string, tok safety.ConfirmToken) (*safety.JournalEntry, error) {
	ctx, span := m.tel.StartFlow(ctx, "迁移目录")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "迁移目录到固态盘"); err != nil {
		retErr = err
		return nil, err
	}
	srcAbs, err := filepath.Abs(srcDir)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return nil, retErr
	}
	dstAbs, err := filepath.Abs(dstDir)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return nil, retErr
	}
	if isSubPath(srcAbs, dstAbs) || isSubPath(dstAbs, srcAbs) || strings.EqualFold(srcAbs+".berth-old", dstAbs) {
		retErr = safety.NewInvalidError("源与目标目录必须互相独立")
		return nil, retErr
	}
	if _, err := os.Lstat(srcAbs + ".berth-old"); !os.IsNotExist(err) {
		retErr = safety.NewBlockedError("existing_backup", "源目录已有迁移备份")
		return nil, retErr
	}
	if selfExe, err := os.Executable(); err == nil && isSubPath(selfExe, srcAbs) {
		retErr = safety.NewBlockedError("self_in_source", "当前运行的 Berth 位于待搬迁目录内，拒绝自搬迁")
		return nil, retErr
	}
	if m.media.MediaOf(dstAbs) == "hdd" {
		retErr = safety.NewBlockedError("dst_on_hdd", "迁移目标不能位于机械硬盘: "+dstAbs)
		return nil, retErr
	}
	if err := assertNoProcessUsingDir(ctx, srcAbs); err != nil {
		retErr = err
		return nil, err
	}

	beforeSnap, err := snapshotDirState(srcAbs)
	if err != nil {
		retErr = err
		return nil, err
	}
	if srcInfo, err := os.Lstat(srcAbs); err != nil || !srcInfo.IsDir() || srcInfo.Mode()&os.ModeSymlink != 0 {
		retErr = safety.NewInvalidError("源目录必须是实际存在的普通目录")
		return nil, retErr
	}
	if _, err := os.Readlink(srcAbs); err == nil {
		retErr = safety.NewInvalidError("源目录已是符号链接或目录联接")
		return nil, retErr
	}
	if _, err := os.Lstat(dstAbs); !os.IsNotExist(err) {
		retErr = safety.NewBlockedError("dst_exists", "目标目录已存在，拒绝覆盖: "+dstAbs)
		return nil, retErr
	}
	parent := filepath.Dir(dstAbs)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return nil, err
	}
	scratch, err := os.MkdirTemp(parent, ".berth-relocate-")
	if err != nil {
		return nil, err
	}
	staged := filepath.Join(scratch, "copy")
	defer os.RemoveAll(scratch)
	if err := copyDirectoryTree(srcAbs, staged); err != nil {
		retErr = err
		return nil, err
	}
	afterSnap, err := snapshotDirState(srcAbs)
	if err != nil || beforeSnap != afterSnap {
		retErr = safety.NewBlockedError("concurrent_write_during_copy", "复制期间检测到源目录发生变更")
		return nil, retErr
	}
	copiedSnap, err := snapshotDirState(staged)
	if err != nil || copiedSnap.fileCount != beforeSnap.fileCount || copiedSnap.totalSize != beforeSnap.totalSize {
		retErr = fmt.Errorf("复制后文件数量或字节校验不一致")
		return nil, retErr
	}

	oldBackup := srcAbs + ".berth-old"
	var steps []safety.TxStep
	steps = append(steps,
		safety.TxStep{
			Kind: "relocate_publish_copy", Target: dstAbs, Summary: "发布已校验的迁移副本",
			Payload: map[string]string{"dst": dstAbs},
			Apply: func(context.Context) error {
				if _, err := os.Lstat(dstAbs); !os.IsNotExist(err) {
					return safety.NewBlockedError("dst_exists", "迁移目标已被占用")
				}
				current, err := snapshotDirState(srcAbs)
				if err != nil || current != beforeSnap {
					return safety.NewBlockedError("source_changed", "源目录在执行前发生变更")
				}
				return os.Rename(staged, dstAbs)
			},
			Rollback: func(context.Context) error { return os.Rename(dstAbs, staged) },
		},
		safety.TxStep{
			Kind:    "relocate_rename_old",
			Target:  srcAbs,
			Summary: fmt.Sprintf("将原目录改名为备份 %s", filepath.Base(oldBackup)),
			Payload: map[string]string{"src": srcAbs, "old": oldBackup},
			Apply: func(context.Context) error {
				return os.Rename(srcAbs, oldBackup)
			},
			Rollback: func(context.Context) error {
				return os.Rename(oldBackup, srcAbs)
			},
		},
		safety.TxStep{
			Kind:    "relocate_create_junction",
			Target:  srcAbs,
			Summary: fmt.Sprintf("建立目录联接 %s -> %s", srcAbs, dstAbs),
			Payload: map[string]string{"link": srcAbs, "dst": dstAbs},
			Apply: func(context.Context) error {
				return createJunctionOrSymlink(srcAbs, dstAbs)
			},
			Rollback: func(context.Context) error {
				return removeJunctionOrSymlink(srcAbs)
			},
		},
	)

	userVars, _ := m.env.ListUser()
	for k, v := range userVars {
		nextV, changed := replacePathPrefix(v, srcAbs, dstAbs)
		if !changed {
			continue
		}
		envName, prevV, targetV := k, v, nextV
		steps = append(steps, safety.TxStep{
			Kind:    "user_env_set",
			Target:  envName,
			Summary: "更新环境变量路径引用 " + envName,
			Payload: envStepPayload{Name: envName, Existed: true, PrevValue: prevV, NextValue: targetV},
			Apply: func(context.Context) error {
				return m.env.SetUser(envName, targetV)
			},
			Rollback: func(context.Context) error {
				return m.env.SetUser(envName, prevV)
			},
		})
	}

	for _, repair := range findHardcodedPathFiles(staged, srcAbs, dstAbs) {
		rel, err := filepath.Rel(staged, repair.Path)
		if err != nil {
			return nil, err
		}
		rp := repair
		rp.Path = filepath.Join(dstAbs, rel)
		steps = append(steps, safety.TxStep{
			Kind:    "repair_file_paths",
			Target:  rp.Path,
			Summary: "修正运行配置内旧路径 " + filepath.Base(rp.Path),
			Payload: fileBackupPayload{Path: rp.Path, Existed: true, Before: rp.Before},
			Apply: func(context.Context) error {
				return safety.WriteFileAtomic(rp.Path, []byte(rp.After), 0o644)
			},
			Rollback: func(context.Context) error {
				return safety.WriteFileAtomic(rp.Path, []byte(rp.Before), 0o644)
			},
		})
	}

	je, err := safety.RunJournaled(ctx, m.dataDir, "迁移目录", telemetry.TraceIDFromContext(ctx), tok, steps)
	if err != nil {
		retErr = err
		return je, err
	}
	m.env.Broadcast()
	_ = os.Remove(m.auditCachePath())
	m.tel.Audit(ctx, "迁移目录", "relocate", srcAbs, "ok", map[string]string{"dst": dstAbs})
	return je, nil
}

func (m *Manager) PreflightDowntimeMigration(ctx context.Context) (DowntimePreflight, error) {
	ctx, span := m.tel.StartFlow(ctx, "停机迁移")
	defer telemetry.EndSpan(span, nil)

	snap, _ := m.cfg.Snapshot()
	var checks []PreflightCheck
	hotRoot := expandLocation(snap.Workspace.HotRootDarwin, m.homeDir)
	if runtime.GOOS == "windows" {
		hotRoot = expandLocation(snap.Workspace.HotRootWindows, m.homeDir)
	}
	gauges := m.media.DiskGauges(ctx, snap.Workspace.MinFreeGB)
	free := freeGBForPath(hotRoot, gauges)
	if free > 0 && free < snap.Workspace.MinFreeGB {
		checks = append(checks, PreflightCheck{Name: "目标固态盘空间", Level: "block", Detail: fmt.Sprintf("可用 %.1f GB，低于下限 %.0f GB", free, snap.Workspace.MinFreeGB)})
	} else {
		checks = append(checks, PreflightCheck{Name: "目标固态盘空间", Level: "ok", Detail: fmt.Sprintf("%s 可用 %.1f GB", volumeRootOf(hotRoot), free)})
	}
	if _, err := safety.ListJournals(m.dataDir, 5); err != nil {
		checks = append(checks, PreflightCheck{Name: "回滚日志完整性", Level: "block", Detail: err.Error()})
	} else {
		checks = append(checks, PreflightCheck{Name: "回滚日志完整性", Level: "ok", Detail: "预写式 journal 校验通过"})
	}

	var sw []SoftwareStopCandidate
	for _, s := range snap.Software {
		if !containsPlatform(s.Platforms, runtime.GOOS) {
			continue
		}
		// ADR 0006：停机名单里的软件一律默认不勾选
		sw = append(sw, SoftwareStopCandidate{
			ID:      s.ID,
			Label:   s.Label,
			Action:  s.Action,
			Names:   s.Names,
			Checked: false,
		})
	}
	blocked := false
	for _, c := range checks {
		if c.Level == "block" {
			blocked = true
		}
	}
	return DowntimePreflight{Blocked: blocked, Checks: checks, SoftwareList: sw}, nil
}

func (m *Manager) SampleMemory(ctx context.Context) (MemorySample, error) {
	vm, err := mem.VirtualMemoryWithContext(ctx)
	if err != nil {
		return MemorySample{}, err
	}
	var wslMB float64
	var wslCacheGB float64
	if runtime.GOOS == "windows" {
		wslMB = queryWindowsVmmemMB(ctx)
		wslCacheGB = queryRunningDockerDesktopCacheGB(ctx)
	}
	containers := queryRunningContainerMem(ctx)
	reclaim := readWSLReclaimMode(m.homeDir)
	verdict := "内存余量充足"
	availGB := float64(vm.Available) / (1024 * 1024 * 1024)
	if availGB < 4.0 && wslMB > 4096 && reclaim != "dropcache" {
		verdict = "VmmemWSL 占用偏高且未启用 dropCache，建议在 .wslconfig [experimental] 配置 autoMemoryReclaim=dropCache"
	} else if wslCacheGB > 2.5 && reclaim != "dropcache" {
		verdict = fmt.Sprintf("docker-desktop 内核文件缓存占 %.1f GB，可在 .wslconfig 设置 autoMemoryReclaim=dropCache 自动归还", wslCacheGB)
	} else if availGB < 3.0 {
		verdict = "系统可用内存低于 3 GB，建议关闭闲置容器或服务"
	}
	return MemorySample{
		SampledAt:      time.Now().UTC().Format(time.RFC3339),
		TotalGB:        round1(float64(vm.Total) / (1024 * 1024 * 1024)),
		AvailableGB:    round1(availGB),
		UsedPct:        round1(vm.UsedPercent),
		VmmemWSLMB:     round1(wslMB),
		WSLCacheGB:     round1(wslCacheGB),
		WSLReclaimMode: reclaim,
		Verdict:        verdict,
		TopProcesses:   []ProcMemFootprint{},
		Containers:     containers,
	}, nil
}

func queryWindowsVmmemMB(ctx context.Context) float64 {
	cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	ps := `$s = (Get-Process vmmemWSL,vmmem -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum; if ($s) { [math]::Round($s / 1MB, 1) } else { 0 }`
	cmd := exec.CommandContext(cctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps)
	hidePlacementWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return 0
	}
	var mb float64
	_, _ = fmt.Sscanf(strings.TrimSpace(string(out)), "%f", &mb)
	return mb
}

func queryRunningDockerDesktopCacheGB(ctx context.Context) float64 {
	cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "wsl.exe", "--list", "--running", "--quiet")
	hidePlacementWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return 0
	}
	cleaned := strings.ReplaceAll(string(out), "\x00", "")
	if !strings.Contains(strings.ToLower(cleaned), "docker-desktop") {
		return 0
	}
	fctx, fcancel := context.WithTimeout(ctx, 4*time.Second)
	defer fcancel()
	fcmd := exec.CommandContext(fctx, "wsl.exe", "-d", "docker-desktop", "--", "free", "-b")
	hidePlacementWindow(fcmd)
	fout, err := fcmd.Output()
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(fout), "\n") {
		if strings.HasPrefix(line, "Mem:") {
			fields := strings.Fields(line)
			if len(fields) >= 6 {
				var cacheBytes float64
				_, _ = fmt.Sscanf(fields[5], "%f", &cacheBytes)
				return cacheBytes / (1024 * 1024 * 1024)
			}
		}
	}
	return 0
}

func queryRunningContainerMem(ctx context.Context) []ContainerMemUsage {
	exe, err := exec.LookPath("docker")
	if err != nil || exe == "" {
		return nil
	}
	cctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, exe, "stats", "--no-stream", "--format", "{{json .}}")
	hidePlacementWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	var list []ContainerMemUsage
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var row struct {
			Name     string `json:"Name"`
			MemUsage string `json:"MemUsage"`
		}
		if json.Unmarshal([]byte(line), &row) == nil && row.Name != "" {
			usedPart := strings.TrimSpace(strings.Split(row.MemUsage, "/")[0])
			mb := parseMemUnitMB(usedPart)
			if mb >= 1 {
				list = append(list, ContainerMemUsage{Name: row.Name, MemMB: round1(mb)})
			}
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].MemMB > list[j].MemMB })
	if len(list) > 8 {
		list = list[:8]
	}
	return list
}

func parseMemUnitMB(s string) float64 {
	s = strings.TrimSpace(strings.ToUpper(s))
	units := []struct {
		suf string
		mul float64
	}{
		{"GIB", 1024}, {"GB", 1000},
		{"MIB", 1}, {"MB", 1},
		{"KIB", 1.0 / 1024.0}, {"KB", 1.0 / 1000.0},
	}
	for _, u := range units {
		if strings.HasSuffix(s, u.suf) {
			var v float64
			_, _ = fmt.Sscanf(strings.TrimSpace(strings.TrimSuffix(s, u.suf)), "%f", &v)
			return v * u.mul
		}
	}
	return 0
}

func (m *Manager) ImportLegacyDevEnvironment(ctx context.Context, legacyDir string, tok safety.ConfirmToken) (map[string]any, error) {
	ctx, span := m.tel.StartFlow(ctx, "迁移目录")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "导入 dev-environment 旧本机状态"); err != nil {
		retErr = err
		return nil, err
	}
	if legacyDir == "" {
		if runtime.GOOS == "windows" {
			legacyDir = filepath.Join(os.Getenv("LOCALAPPDATA"), "dev-environment")
		} else {
			legacyDir = filepath.Join(m.homeDir, "Library", "Application Support", "dev-environment")
		}
	}
	polFile := filepath.Join(legacyDir, "policy.json")
	var legacy struct {
		Policy struct {
			Environment map[string]string `json:"environment"`
			Placement   struct {
				HotRoot   string         `json:"hot_root"`
				MinFreeGB float64        `json:"min_free_gb"`
				Items     map[string]any `json:"items"`
			} `json:"placement"`
		} `json:"policy"`
	}
	if err := safety.ReadJSON(polFile, &legacy); err != nil {
		retErr = safety.NewInvalidError("读取旧版 policy.json 失败: " + err.Error())
		return nil, retErr
	}

	decisions := map[string]string{}
	for k, v := range legacy.Policy.Placement.Items {
		switch tv := v.(type) {
		case string:
			if tv == "accepted" || tv == "declined" {
				decisions[k] = tv
			}
		case map[string]any:
			if ds, ok := tv["decision"].(string); ok && (ds == "accepted" || ds == "declined") {
				decisions[k] = ds
			}
		}
	}
	ps := PolicyState{
		HostID:      buildinfo.HostID(),
		HotRoot:     legacy.Policy.Placement.HotRoot,
		MinFreeGB:   legacy.Policy.Placement.MinFreeGB,
		Decisions:   decisions,
		Environment: legacy.Policy.Environment,
		UpdatedAt:   time.Now().UTC().Format(time.RFC3339),
	}
	if ps.Environment == nil {
		ps.Environment = map[string]string{}
	}

	prevRaw, existed := readOptionalFile(m.policyPath())
	nextRaw, _ := json.MarshalIndent(ps, "", "  ")
	steps := []safety.TxStep{
		{
			Kind:    "placement_policy_save",
			Target:  m.policyPath(),
			Summary: fmt.Sprintf("导入 dev-environment 策略（%d 条决策）", len(decisions)),
			Payload: fileBackupPayload{Path: m.policyPath(), Existed: existed, Before: string(prevRaw)},
			Apply: func(context.Context) error {
				return safety.WriteFileAtomic(m.policyPath(), append(nextRaw, '\n'), 0o600)
			},
			Rollback: func(context.Context) error {
				if !existed {
					_ = os.Remove(m.policyPath())
					return nil
				}
				return safety.WriteFileAtomic(m.policyPath(), prevRaw, 0o600)
			},
		},
	}

	importedJournals := 0
	legacyJDir := filepath.Join(legacyDir, "migrate-journal")
	if entries, err := os.ReadDir(legacyJDir); err == nil {
		dstArchive := filepath.Join(m.dataDir, "state", "legacy-journals")
		_ = os.MkdirAll(dstArchive, 0o700)
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
				continue
			}
			if raw, rErr := os.ReadFile(filepath.Join(legacyJDir, e.Name())); rErr == nil {
				_ = safety.WriteFileAtomic(filepath.Join(dstArchive, e.Name()), raw, 0o600)
				importedJournals++
			}
		}
	}

	if _, err := safety.RunJournaled(ctx, m.dataDir, "导入旧环境策略", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
		retErr = err
		return nil, err
	}
	_ = os.Remove(m.auditCachePath())
	return map[string]any{
		"hot_root":          ps.HotRoot,
		"min_free_gb":       ps.MinFreeGB,
		"imported_items":    len(decisions),
		"imported_journals": importedJournals,
	}, nil
}

type envStepPayload struct {
	Name      string `json:"name"`
	Existed   bool   `json:"existed"`
	PrevValue string `json:"prev_value"`
	NextValue string `json:"next_value"`
}

type fileBackupPayload struct {
	Path    string `json:"path"`
	Existed bool   `json:"existed"`
	Before  string `json:"before"`
}

var replayEnvStoreState struct {
	sync.RWMutex
	store EnvStore
}

func SetReplayEnvStore(store EnvStore) {
	replayEnvStoreState.Lock()
	defer replayEnvStoreState.Unlock()
	replayEnvStoreState.store = store
}

func envStoreForReplay() EnvStore {
	replayEnvStoreState.RLock()
	store := replayEnvStoreState.store
	replayEnvStoreState.RUnlock()
	if store != nil {
		return store
	}
	return NewSystemEnvStore()
}

func init() {
	safety.RegisterReplayer("user_env_set", func(_ context.Context, raw json.RawMessage) error {
		var p envStepPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		st := envStoreForReplay()
		if !p.Existed {
			return st.DeleteUser(p.Name)
		}
		return st.SetUser(p.Name, p.PrevValue)
	})
	safety.RegisterReplayer("skill_path_add", func(_ context.Context, raw json.RawMessage) error {
		var p struct {
			PrevRaw string `json:"prev_raw"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		st := envStoreForReplay()
		if p.PrevRaw == "" {
			if err := st.DeleteUser(pathVarName()); err != nil {
				return err
			}
		} else if err := st.SetUser(pathVarName(), p.PrevRaw); err != nil {
			return err
		}
		st.Broadcast()
		return nil
	})
	safety.RegisterReplayer("pnpm_rc_write", replayFileBackup)
	safety.RegisterReplayer("placement_policy_save", replayFileBackup)
	safety.RegisterReplayer("repair_file_paths", replayFileBackup)
	safety.RegisterReplayer("relocate_create_junction", func(_ context.Context, raw json.RawMessage) error {
		var p map[string]string
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		return removeJunctionOrSymlink(p["link"])
	})
	// Keep a published copy after a manual rollback. It may contain newer files.
	safety.RegisterReplayer("relocate_publish_copy", func(context.Context, json.RawMessage) error { return nil })
	safety.RegisterReplayer("relocate_rename_old", func(_ context.Context, raw json.RawMessage) error {
		var p map[string]string
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		return os.Rename(p["old"], p["src"])
	})
}

func replayFileBackup(_ context.Context, raw json.RawMessage) error {
	var p fileBackupPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return err
	}
	if !p.Existed {
		if err := os.Remove(p.Path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	return safety.WriteFileAtomic(p.Path, []byte(p.Before), 0o600)
}

type SystemMediaDetector struct {
	winDriveMedia map[string]string
}

func NewSystemMediaDetector() *SystemMediaDetector {
	d := &SystemMediaDetector{winDriveMedia: map[string]string{}}
	if runtime.GOOS == "windows" {
		d.winDriveMedia = queryWindowsDriveMedia()
	}
	return d
}

func (d *SystemMediaDetector) MediaOf(path string) string {
	if path == "" {
		return "unknown"
	}
	if runtime.GOOS == "windows" {
		vol := strings.ToUpper(strings.TrimSuffix(filepath.VolumeName(path), ":"))
		if m, ok := d.winDriveMedia[vol]; ok {
			return m
		}
		return "unknown"
	}
	out, err := exec.Command("diskutil", "info", existingAncestor(path)).Output()
	if err != nil {
		return "unknown"
	}
	low := strings.ToLower(string(out))
	if strings.Contains(low, "solid state:               yes") || strings.Contains(low, "solid state: yes") {
		return "ssd"
	}
	if strings.Contains(low, "solid state:               no") || strings.Contains(low, "solid state: no") {
		return "hdd"
	}
	return "unknown"
}

func (m *Manager) VolumeOverview(ctx context.Context) []DiskGauge {
	snap, _ := m.cfg.Snapshot()
	minFree := snap.Workspace.MinFreeGB
	if policy, err := m.LoadPolicy(); err == nil && policy != nil && policy.MinFreeGB > 0 {
		minFree = policy.MinFreeGB
	}
	if detector, ok := m.media.(*SystemMediaDetector); ok {
		return detector.diskGauges(ctx, minFree, runtime.GOOS == "windows")
	}
	return m.media.DiskGauges(ctx, minFree)
}

func (d *SystemMediaDetector) DiskGauges(ctx context.Context, minFreeGB float64) []DiskGauge {
	return d.diskGauges(ctx, minFreeGB, true)
}

func (d *SystemMediaDetector) diskGauges(ctx context.Context, minFreeGB float64, resolveMedia bool) []DiskGauge {
	parts, err := disk.PartitionsWithContext(ctx, false)
	if err != nil {
		return []DiskGauge{}
	}
	var out []DiskGauge
	seen := map[string]bool{}
	for _, p := range parts {
		if shouldSkipPartition(p.Mountpoint, p.Fstype, p.Opts) {
			continue
		}
		if seen[p.Mountpoint] {
			continue
		}
		seen[p.Mountpoint] = true
		u, err := disk.UsageWithContext(ctx, p.Mountpoint)
		if err != nil || u.Total == 0 {
			continue
		}
		media := "unknown"
		if resolveMedia {
			media = d.MediaOf(p.Mountpoint)
		}
		freeGB := float64(u.Free) / (1024 * 1024 * 1024)
		totalGB := float64(u.Total) / (1024 * 1024 * 1024)
		usedGB := float64(u.Used) / (1024 * 1024 * 1024)
		low := media == "ssd" && effectiveMinFreeGB(minFreeGB, totalGB) > 0 && freeGB < effectiveMinFreeGB(minFreeGB, totalGB)
		out = append(out, DiskGauge{
			Mount:      p.Mountpoint,
			Media:      media,
			TotalGB:    round1(totalGB),
			TotalBytes: u.Total,
			FreeBytes:  u.Free,
			FreeGB:     round1(freeGB),
			UsedGB:     round1(usedGB),
			UsedPct:    round1(u.UsedPercent),
			MinFreeGB:  minFreeGB,
			LowSpace:   low,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Mount < out[j].Mount })
	return out
}

func queryWindowsDriveMedia() map[string]string {
	out := map[string]string{}
	ps := `$d=@{}; Get-PhysicalDisk | ForEach-Object { $d[[string]$_.DeviceId]=@([string]$_.MediaType,[string]$_.BusType) }
Get-Partition | Where-Object { $_.DriveLetter } | ForEach-Object {
  $m = $d[[string]$_.DiskNumber]
  if ($m) { [pscustomobject]@{ d=[string]$_.DriveLetter; m=$m[0]; b=$m[1] } }
} | ConvertTo-Json -Compress`
	cctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps)
	hidePlacementWindow(cmd)
	raw, err := cmd.Output()
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return out
	}
	var rows []struct {
		D string `json:"d"`
		M string `json:"m"`
		B string `json:"b"`
	}
	if json.Unmarshal(raw, &rows) != nil {
		var single struct {
			D string `json:"d"`
			M string `json:"m"`
			B string `json:"b"`
		}
		if json.Unmarshal(raw, &single) == nil && single.D != "" {
			rows = append(rows, single)
		}
	}
	for _, r := range rows {
		mLow := strings.ToLower(r.M)
		bLow := strings.ToLower(r.B)
		if mLow == "ssd" || bLow == "nvme" {
			out[strings.ToUpper(r.D)] = "ssd"
		} else if mLow == "hdd" {
			out[strings.ToUpper(r.D)] = "hdd"
		} else {
			out[strings.ToUpper(r.D)] = "unknown"
		}
	}
	return out
}

func (m *Manager) scanFirstLevelLinks() []PlacementItem {
	var roots []string
	if runtime.GOOS == "windows" {
		roots = []string{
			m.homeDir,
			filepath.Join(m.homeDir, "AppData", "Local"),
			filepath.Join(m.homeDir, "AppData", "Roaming"),
		}
	} else {
		roots = []string{
			m.homeDir,
			filepath.Join(m.homeDir, "Library", "Caches"),
			filepath.Join(m.homeDir, "Library", "Application Support"),
		}
	}
	hotNames := map[string]bool{
		".cache": true, ".gradle": true, ".cargo": true, ".android": true,
		"npm-cache": true, "pnpm-store": true, "uv": true, "pip": true,
		"code": true, "cursor": true, "windsurf": true, "kiro": true, "jetbrains": true,
	}
	winCompatSkip := map[string]bool{
		"application data": true, "cookies": true, "local settings": true,
		"my documents": true, "nethood": true, "printhood": true,
		"recent": true, "sendto": true, "start menu": true, "templates": true,
		"history": true, "temporary internet files": true, "「开始」菜单": true,
	}
	tccProtected := map[string]bool{
		"desktop": true, "documents": true, "downloads": true,
		"pictures": true, "movies": true, "music": true,
		".trash": true, "containers": true, "group containers": true,
		"addressbook": true, "calendars": true, "reminders": true,
		"mail": true, "messages": true, "safari": true,
	}
	var out []PlacementItem
	for _, r := range roots {
		entries, err := os.ReadDir(r)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if runtime.GOOS == "windows" && winCompatSkip[strings.ToLower(e.Name())] {
				continue
			}
			if runtime.GOOS == "darwin" && tccProtected[strings.ToLower(e.Name())] {
				continue
			}
			if e.Type()&os.ModeSymlink == 0 {
				continue
			}
			full := filepath.Join(r, e.Name())
			linkTarget, err := os.Readlink(full)
			if err != nil {
				continue
			}
			linkTarget = strings.TrimPrefix(strings.TrimPrefix(linkTarget, `\\?\`), `\??\`)
			if !filepath.IsAbs(linkTarget) {
				linkTarget = filepath.Join(filepath.Dir(full), linkTarget)
			}
			realP := filepath.Clean(linkTarget)
			if normPath(realP) == normPath(full) {
				continue
			}
			media := m.media.MediaOf(realP)
			isHot := hotNames[strings.ToLower(e.Name())]
			out = append(out, PlacementItem{
				ID:          "link:" + full,
				Label:       "目录联接 " + e.Name(),
				Kind:        "link",
				CurrentPath: full,
				RealPath:    realP,
				TargetPath:  full,
				Media:       media,
				Problem:     media == "hdd" && isHot,
			})
		}
	}
	return out
}

func scanEnvConflicts(userEnv, machEnv map[string]string) []PlacementItem {
	skip := map[string]bool{"PATH": true, "TEMP": true, "TMP": true, "PATHEXT": true, "PSMODULEPATH": true}
	machUpper := map[string]string{}
	for k, v := range machEnv {
		machUpper[strings.ToUpper(k)] = v
	}
	var out []PlacementItem
	for k, uv := range userEnv {
		up := strings.ToUpper(k)
		if skip[up] {
			continue
		}
		mv, exists := machUpper[up]
		if !exists {
			continue
		}
		same := normPath(expandWindowsPercent(uv)) == normPath(expandWindowsPercent(mv))
		if same {
			out = append(out, PlacementItem{
				ID:      "env:" + k,
				Label:   k + " 在用户级与机器级重复设置（值相同）",
				Kind:    "envdup",
				Media:   "-",
				Problem: true,
			})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

type pathRepair struct {
	Path   string
	Before string
	After  string
}

func findHardcodedPathFiles(dstRoot, oldPrefix, newPrefix string) []pathRepair {
	var out []pathRepair
	_ = filepath.WalkDir(dstRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return nil
		}
		low := strings.ToLower(d.Name())
		if low != "pyvenv.cfg" && low != "settings.txt" && !strings.HasSuffix(low, ".pth") && !strings.HasSuffix(low, ".shim") {
			return nil
		}
		raw, rErr := os.ReadFile(path)
		if rErr != nil || len(raw) > 512*1024 {
			return nil
		}
		before := string(raw)
		after, changed := replacePathPrefix(before, oldPrefix, newPrefix)
		if changed {
			out = append(out, pathRepair{Path: path, Before: before, After: after})
		}
		return nil
	})
	return out
}

func replacePathPrefix(text, oldPrefix, newPrefix string) (string, bool) {
	if runtime.GOOS == "windows" {
		re := regexp.MustCompile(`(?i)` + regexp.QuoteMeta(oldPrefix))
		if !re.MatchString(text) {
			return text, false
		}
		return re.ReplaceAllString(text, newPrefix), true
	}
	if !strings.Contains(text, oldPrefix) {
		return text, false
	}
	return strings.ReplaceAll(text, oldPrefix, newPrefix), true
}

func copyDirectoryTree(src, dst string) error {
	return filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		fi, err := d.Info()
		if err != nil {
			return err
		}
		if d.Type()&os.ModeSymlink != 0 {
			linkTarget, lErr := os.Readlink(path)
			if lErr == nil {
				return os.Symlink(linkTarget, target)
			}
			return nil
		}
		if d.IsDir() {
			if err := os.MkdirAll(target, fi.Mode().Perm()|0o700); err != nil {
				return err
			}
			return os.Chtimes(target, fi.ModTime(), fi.ModTime())
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, fi.Mode().Perm())
		if err != nil {
			in.Close()
			return err
		}
		_, cpErr := io.Copy(out, in)
		_ = in.Close()
		closeErr := out.Close()
		if cpErr != nil {
			return cpErr
		}
		if closeErr != nil {
			return closeErr
		}
		return os.Chtimes(target, fi.ModTime(), fi.ModTime())
	})
}

func assertNoProcessUsingDir(ctx context.Context, dir string) error {
	procs, err := process.ProcessesWithContext(ctx)
	if err != nil {
		return nil
	}
	for _, p := range procs {
		exe, _ := p.ExeWithContext(ctx)
		if exe != "" && isSubPath(exe, dir) {
			name, _ := p.NameWithContext(ctx)
			return safety.NewBlockedError("dir_in_use", fmt.Sprintf("进程 %s(%d) 正在使用待搬迁目录，请先停止后再迁移", name, p.Pid))
		}
	}
	return nil
}

func createJunctionOrSymlink(linkPath, targetDir string) error {
	if strings.ContainsAny(linkPath, "\r\n\x00") || strings.ContainsAny(targetDir, "\r\n\x00") {
		return safety.NewInvalidError("联接路径包含非法控制字符")
	}
	if runtime.GOOS == "windows" {
		cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
			"New-Item -ItemType Junction -Path $env:BERTH_LINK_PATH -Target $env:BERTH_LINK_TARGET -ErrorAction Stop | Out-Null")
		cmd.Env = append(os.Environ(), "BERTH_LINK_PATH="+linkPath, "BERTH_LINK_TARGET="+targetDir)
		hidePlacementWindow(cmd)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("建立联接失败: %w (%s)", err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	return os.Symlink(targetDir, linkPath)
}

func removeJunctionOrSymlink(linkPath string) error {
	if strings.ContainsAny(linkPath, "\r\n\x00") {
		return safety.NewInvalidError("联接路径包含非法控制字符")
	}
	if _, err := os.Lstat(linkPath); os.IsNotExist(err) {
		return nil
	}
	if runtime.GOOS == "windows" {
		if err := os.Remove(linkPath); err == nil {
			return nil
		}
		cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
			"[System.IO.Directory]::Delete($env:BERTH_LINK_PATH, $false)")
		cmd.Env = append(os.Environ(), "BERTH_LINK_PATH="+linkPath)
		hidePlacementWindow(cmd)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("移除联接失败: %w (%s)", err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	return os.Remove(linkPath)
}

func defaultToolFallback(id, home string) string {
	if runtime.GOOS == "windows" {
		local := os.Getenv("LOCALAPPDATA")
		if local == "" {
			local = filepath.Join(home, "AppData", "Local")
		}
		switch id {
		case "temp":
			return filepath.Join(local, "Temp")
		case "go-build":
			return filepath.Join(local, "go-build")
		case "go-mod":
			return filepath.Join(home, "go", "pkg", "mod")
		case "npm":
			return filepath.Join(local, "npm-cache")
		default:
			return filepath.Join(local, id)
		}
	}
	if runtime.GOOS == "darwin" {
		switch id {
		case "temp":
			return os.TempDir()
		case "go-build":
			return filepath.Join(home, "Library", "Caches", "go-build")
		case "go-mod":
			return filepath.Join(home, "go", "pkg", "mod")
		case "npm":
			return filepath.Join(home, ".npm")
		case "uv":
			return filepath.Join(home, ".cache", "uv")
		case "pip":
			return filepath.Join(home, "Library", "Caches", "pip")
		case "pnpm":
			return filepath.Join(home, "Library", "pnpm", "store")
		case "yarn":
			return filepath.Join(home, "Library", "Caches", "Yarn")
		case "bun":
			return filepath.Join(home, ".bun", "install", "cache")
		case "nuget":
			return filepath.Join(home, ".nuget", "packages")
		case "gradle":
			return filepath.Join(home, ".gradle")
		case "cargo":
			return filepath.Join(home, ".cargo")
		default:
			return filepath.Join(home, "Library", "Caches", id)
		}
	}
	switch id {
	case "temp":
		return os.TempDir()
	case "go-mod":
		return filepath.Join(home, "go", "pkg", "mod")
	case "npm":
		return filepath.Join(home, ".npm")
	default:
		return filepath.Join(home, ".cache", id)
	}
}

func pnpmGlobalRCPath(home string) string {
	if runtime.GOOS == "windows" {
		local := os.Getenv("LOCALAPPDATA")
		if local == "" {
			local = filepath.Join(home, "AppData", "Local")
		}
		return filepath.Join(local, "pnpm", "config", "rc")
	}
	return filepath.Join(home, "Library", "Preferences", "pnpm", "rc")
}

func upsertKeyValueRC(content, key, value string) string {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	var out []string
	replaced := false
	prefix := key + "="
	for _, l := range lines {
		if strings.HasPrefix(strings.TrimSpace(l), prefix) {
			out = append(out, prefix+value)
			replaced = true
		} else if l != "" {
			out = append(out, l)
		}
	}
	if !replaced {
		out = append(out, prefix+value)
	}
	return strings.Join(out, "\n") + "\n"
}

func hasGradleUserConfig(home string) bool {
	gDir := filepath.Join(home, ".gradle")
	for _, name := range []string{"gradle.properties", "init.gradle", "init.gradle.kts"} {
		if _, err := os.Stat(filepath.Join(gDir, name)); err == nil {
			return true
		}
	}
	return false
}

func readWSLReclaimMode(home string) string {
	raw, err := os.ReadFile(filepath.Join(home, ".wslconfig"))
	if err != nil {
		return "unset"
	}
	for _, l := range strings.Split(string(raw), "\n") {
		t := strings.TrimSpace(l)
		if strings.HasPrefix(strings.ToLower(t), "automemoryreclaim") {
			parts := strings.SplitN(t, "=", 2)
			if len(parts) == 2 {
				return strings.ToLower(strings.TrimSpace(parts[1]))
			}
		}
	}
	return "unset"
}

// RefreshDiskFree 用一次系统调用现读每块盘的总量与剩余量，保留介质类型等慢项。
// 读失败的盘沿用旧值。返回新切片，不改动入参。
func RefreshDiskFree(ctx context.Context, gauges []DiskGauge) []DiskGauge {
	out := make([]DiskGauge, len(gauges))
	copy(out, gauges)
	for i := range out {
		u, err := disk.UsageWithContext(ctx, out[i].Mount)
		if err != nil || u.Total == 0 {
			continue
		}
		freeGB := float64(u.Free) / (1024 * 1024 * 1024)
		out[i].TotalBytes = u.Total
		out[i].FreeBytes = u.Free
		out[i].TotalGB = round1(float64(u.Total) / (1024 * 1024 * 1024))
		out[i].FreeGB = round1(freeGB)
		out[i].UsedGB = round1(float64(u.Used) / (1024 * 1024 * 1024))
		out[i].UsedPct = round1(u.UsedPercent)
		out[i].LowSpace = out[i].Media == "ssd" && effectiveMinFreeGB(out[i].MinFreeGB, out[i].TotalGB) > 0 && freeGB < effectiveMinFreeGB(out[i].MinFreeGB, out[i].TotalGB)
	}
	return out
}

// LiveFreeGB 现读 path 所在卷的剩余空间（GB），path 不存在时向上找已存在的祖先目录。
func LiveFreeGB(path string) (float64, bool) {
	if strings.TrimSpace(path) == "" {
		return 0, false
	}
	u, err := disk.Usage(existingAncestor(path))
	if err != nil || u.Total == 0 {
		return 0, false
	}
	return float64(u.Free) / (1024 * 1024 * 1024), true
}

func freeGBForPath(path string, gauges []DiskGauge) float64 {
	if runtime.GOOS == "windows" {
		vol := strings.ToUpper(volumeRootOf(path))
		bestLen := -1
		bestFree := 0.0
		for _, g := range gauges {
			m := strings.ToUpper(g.Mount)
			if strings.HasPrefix(vol, m) && len(m) > bestLen {
				bestLen = len(m)
				bestFree = g.FreeGB
			}
		}
		if bestLen >= 0 {
			return bestFree
		}
	} else {
		clean := filepath.Clean(path)
		bestLen := -1
		bestFree := 0.0
		for _, g := range gauges {
			m := filepath.Clean(g.Mount)
			if m == "/" || clean == m || strings.HasPrefix(clean, m+"/") {
				if len(m) > bestLen {
					bestLen = len(m)
					bestFree = g.FreeGB
				}
			}
		}
		if bestLen >= 0 {
			return bestFree
		}
	}
	if u, err := disk.Usage(existingAncestor(path)); err == nil {
		return float64(u.Free) / (1024 * 1024 * 1024)
	}
	return 0
}

func volumeRootOf(path string) string {
	if runtime.GOOS == "windows" {
		v := filepath.VolumeName(path)
		if v != "" {
			return strings.ToUpper(v) + `\`
		}
		return "/"
	}
	clean := filepath.Clean(path)
	if runtime.GOOS == "darwin" && strings.HasPrefix(clean, "/Volumes/") {
		rest := strings.TrimPrefix(clean, "/Volumes/")
		if idx := strings.IndexByte(rest, '/'); idx > 0 {
			return "/Volumes/" + rest[:idx]
		}
		if rest != "" {
			return "/Volumes/" + rest
		}
	}
	return "/"
}

func effectiveMinFreeGB(minFree, totalGB float64) float64 {
	if minFree <= 0 {
		return 0
	}
	if totalGB > 0 && minFree > totalGB*0.35 {
		capped := totalGB * 0.20
		if capped < 20 {
			capped = 20
		}
		if capped < minFree {
			return capped
		}
	}
	return minFree
}

func shouldSkipPartition(mountpoint, fstype string, opts []string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	m := filepath.Clean(mountpoint)
	if strings.HasPrefix(m, "/System/Volumes/") ||
		m == "/dev" ||
		strings.HasPrefix(m, "/private/var/vm") ||
		strings.HasPrefix(m, "/Library/Developer/CoreSimulator/") {
		return true
	}
	switch strings.ToLower(fstype) {
	case "devfs", "autofs", "nullfs":
		return true
	}
	if strings.HasPrefix(m, "/Volumes/") {
		for _, o := range opts {
			if o == "ro" || strings.EqualFold(o, "rdonly") {
				return true
			}
		}
	}
	return false
}

func existingAncestor(path string) string {
	cur := filepath.Clean(path)
	for {
		if _, err := os.Stat(cur); err == nil {
			return cur
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return cur
		}
		cur = parent
	}
}

func resolveRealPath(path string) string {
	if realP, err := filepath.EvalSymlinks(path); err == nil {
		return realP
	}
	return path
}

func expandLocation(raw, home string) string {
	if strings.HasPrefix(raw, "~/") || raw == "~" {
		raw = filepath.Join(home, strings.TrimPrefix(raw, "~"))
	}
	return filepath.Clean(os.ExpandEnv(expandWindowsPercentToDollar(raw)))
}

// expandLocationWithEnv 与 expandLocation 相同，但变量展开使用注入的环境变量表，
// 而不是进程环境；沙箱与测试借此完全脱离宿主机真实环境变量。
func expandLocationWithEnv(raw, home string, lookup func(string) (string, bool)) string {
	if strings.HasPrefix(raw, "~/") || raw == "~" {
		raw = filepath.Join(home, strings.TrimPrefix(raw, "~"))
	}
	return filepath.Clean(os.Expand(expandWindowsPercentToDollar(raw), func(name string) string {
		if v, ok := lookup(name); ok {
			return v
		}
		// 未定义的变量保留未展开形态，调用方据此跳过而不是误当成空串拼出错误路径。
		return "${" + name + "}"
	}))
}

// mergedEnvLookup 合并机器级与用户级变量（用户级优先），键大小写不敏感（Windows 语义）。
func mergedEnvLookup(userEnv, machEnv map[string]string) func(string) (string, bool) {
	merged := map[string]string{}
	for k, v := range machEnv {
		merged[strings.ToUpper(k)] = v
	}
	for k, v := range userEnv {
		merged[strings.ToUpper(k)] = v
	}
	return func(name string) (string, bool) {
		v, ok := merged[strings.ToUpper(name)]
		return v, ok
	}
}

func expandWindowsPercent(raw string) string {
	re := regexp.MustCompile(`%([A-Za-z_][A-Za-z0-9_]*)%`)
	return re.ReplaceAllStringFunc(raw, func(m string) string {
		name := m[1 : len(m)-1]
		if v, ok := os.LookupEnv(name); ok && v != "" {
			return v
		}
		return m
	})
}

func expandWindowsPercentToDollar(s string) string {
	re := regexp.MustCompile(`%([A-Za-z_][A-Za-z0-9_]*)%`)
	return re.ReplaceAllString(s, `${$1}`)
}

func pathVarName() string {
	if runtime.GOOS == "windows" {
		return "Path"
	}
	return "PATH"
}

func normPath(p string) string {
	c := filepath.Clean(p)
	if runtime.GOOS == "windows" {
		return strings.ToLower(c)
	}
	return c
}

func isSubPath(child, parent string) bool {
	nc, np := normPath(child), normPath(parent)
	return nc == np || strings.HasPrefix(nc, np+string(os.PathSeparator))
}

func containsPlatform(list []string, plat string) bool {
	if len(list) == 0 {
		return true
	}
	for _, p := range list {
		if p == plat {
			return true
		}
	}
	return false
}

func readOptionalFile(path string) ([]byte, bool) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	return b, true
}

func nonNilSlice(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func round1(v float64) float64 {
	return float64(int(v*10+0.5)) / 10.0
}
