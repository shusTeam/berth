package core

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"berth/internal/projects"
	"berth/internal/safety"
	"github.com/jackc/pgx/v5"
)

type WorktreeLeasesView struct {
	Leases    []projects.WorktreeLease    `json:"leases"`
	Overlaps  []projects.FileOverlapAlert `json:"overlaps"`
	SampledAt string                      `json:"sampled_at"`
}

type CleanupOrphanLeaseResult struct {
	Process safety.ProcessIdentity `json:"process"`
}

type WorktreeSpotlightStatus struct {
	Running    bool                      `json:"running"`
	ListenAddr string                    `json:"listen_addr,omitempty"`
	Target     *projects.SpotlightTarget `json:"target,omitempty"`
}

type DestroyWorktreeStateForksResult struct {
	OperationID string `json:"operation_id"`
	Status      string `json:"status"`
}

func (e *Engine) worktreeReapRequest(ctx context.Context, target string, req projects.ReapRequest) (projects.ReapRequest, error) {
	id, dir, global, policy, err := e.resolveProjectForWorktree(target)
	if err != nil {
		return projects.ReapRequest{}, err
	}
	dir, err = filepath.Abs(dir)
	if err != nil {
		return projects.ReapRequest{}, err
	}
	trees, err := projects.ListWorktrees(ctx, dir, false)
	if err != nil {
		return projects.ReapRequest{}, err
	}
	if len(trees) == 0 || !projects.SameWorktreePath(dir, trees[0].Path) {
		return projects.ReapRequest{}, safety.NewInvalidError("收割须从项目主工作区发起")
	}
	branch := strings.TrimSpace(req.DefaultBranch)
	if branch == "" {
		branch, err = projects.WorktreeDefaultBranch(ctx, dir)
		if err != nil {
			return projects.ReapRequest{}, err
		}
	}
	presets := e.worktreeAgentPresets()
	return projects.ReapRequest{
		DataDir: e.DataDir, RepoDir: dir, ManagedRoot: projects.ResolveWorktreeRoot(id, dir, global, policy),
		DefaultBranch: branch, WorktreePaths: req.WorktreePaths, SharedDirs: policy.SharedDirs,
		AgentPresets: presets, ScanProcesses: e.worktreeProcessSource(carbonWorktreeInfos(trees), presets),
	}, nil
}

func (e *Engine) InspectWorktreeReap(ctx context.Context, projectIDOrDir string, req projects.ReapRequest) ([]projects.ReapCandidate, error) {
	req, err := e.worktreeReapRequest(ctx, projectIDOrDir, req)
	if err != nil {
		return nil, err
	}
	result, err := projects.InspectManagedWorktreeReap(ctx, req)
	return result.Candidates, err
}

func (e *Engine) PlanWorktreeReap(ctx context.Context, projectIDOrDir string, req projects.ReapRequest) (projects.ReapPlanResult, error) {
	req, err := e.worktreeReapRequest(ctx, projectIDOrDir, req)
	if err != nil {
		return projects.ReapPlanResult{}, err
	}
	_, plan, err := projects.SaveReapPlan(ctx, req)
	return plan, err
}

func (e *Engine) ExecuteWorktreeReap(ctx context.Context, projectIDOrDir string, planDigest string, confirm safety.ConfirmToken) (projects.ReapExecResult, error) {
	if planDigest != "" {
		if confirm.PlanDigest != "" && confirm.PlanDigest != planDigest {
			return projects.ReapExecResult{}, safety.NewInvalidError("收割计划摘要不一致")
		}
		confirm.PlanDigest = planDigest
	}
	req, confirm, err := projects.LoadReapSelection(e.DataDir, confirm)
	if err != nil && confirm.Confirmed && confirm.PlanID == "" && confirm.PlanDigest == "" && planDigest == "" {
		id, dir, global, policy, resolveErr := e.resolveProjectForWorktree(projectIDOrDir)
		if resolveErr != nil {
			return projects.ReapExecResult{}, resolveErr
		}
		trees, listErr := projects.ListWorktrees(ctx, dir, false)
		if listErr != nil {
			return projects.ReapExecResult{}, listErr
		}
		root := projects.ResolveWorktreeRoot(id, dir, global, policy)
		for _, tree := range trees {
			if !tree.Main && strings.HasPrefix(strings.ToLower(filepath.Clean(tree.Path)), strings.ToLower(filepath.Clean(root)+string(filepath.Separator))) {
				req.WorktreePaths = append(req.WorktreePaths, tree.Path)
			}
		}
		if req.DefaultBranch, err = projects.WorktreeDefaultBranch(ctx, dir); err != nil {
			return projects.ReapExecResult{}, err
		}
		confirm = safety.ConfirmToken{Confirmed: true}
	} else if err != nil {
		return projects.ReapExecResult{}, err
	}
	req, err = e.worktreeReapRequest(ctx, projectIDOrDir, req)
	if err != nil {
		return projects.ReapExecResult{}, err
	}
	result, err := projects.ExecuteReapWorktrees(ctx, req, confirm)
	if result.OperationID != "" {
		e.invalidateWorktrees()
	}
	return result, err
}

func (e *Engine) GetWorktreeLeases(ctx context.Context, projectIDOrDir string) (WorktreeLeasesView, error) {
	trees, err := e.carbonWorktrees(ctx, projectIDOrDir)
	if err != nil {
		return WorktreeLeasesView{}, err
	}
	presets := e.worktreeAgentPresets()
	rows, err := e.worktreeProcessSource(trees, presets)(ctx)
	if err != nil {
		return WorktreeLeasesView{}, err
	}
	sampledAt := time.Now().UTC().Format(time.RFC3339Nano)
	overlaps, err := projects.InspectWorktreeFileOverlaps(ctx, trees)
	if err != nil {
		return WorktreeLeasesView{}, err
	}
	return WorktreeLeasesView{Leases: projects.ResolveWorktreeLeases(trees, rows, presets), Overlaps: overlaps, SampledAt: sampledAt}, nil
}

func (e *Engine) CleanupOrphanWorktreeLease(ctx context.Context, projectIDOrDir, worktreePath string, process safety.ProcessIdentity, confirm safety.ConfirmToken) (CleanupOrphanLeaseResult, error) {
	result := CleanupOrphanLeaseResult{}
	if err := safety.RequireConfirmed(confirm, "清理 Worktree 孤儿租约"); err != nil {
		return result, err
	}
	if !filepath.IsAbs(worktreePath) {
		return result, safety.NewInvalidError("请提供工作树的绝对路径")
	}
	if process.PID <= 0 || process.PID == int32(os.Getpid()) || process.CreateTime <= 0 || !filepath.IsAbs(process.Exe) {
		return result, safety.NewInvalidError("请提供可核验的孤儿进程身份（PID、创建时间与可执行路径）")
	}
	trees, err := e.carbonWorktrees(ctx, projectIDOrDir)
	if err != nil {
		return result, err
	}
	presets := e.worktreeAgentPresets()
	scan := e.worktreeProcessSource(trees, presets)
	rows, err := scan(ctx)
	if err != nil {
		return result, err
	}
	var selected *projects.WorktreeLease
	cleanExe := filepath.Clean(process.Exe)
	for _, lease := range projects.ResolveWorktreeLeases(trees, rows, presets) {
		if lease.Orphan && projects.SameWorktreePath(lease.WorktreePath, worktreePath) &&
			lease.Process.PID == process.PID &&
			lease.Process.CreateTime == process.CreateTime &&
			strings.EqualFold(filepath.Clean(lease.Process.Exe), cleanExe) {
			candidate := lease
			selected = &candidate
			break
		}
	}
	if selected == nil {
		return result, safety.NewBlockedError("worktree_orphan_not_found", "所选孤儿进程已退出或身份与归属已变化")
	}
	if err := projects.CleanupOrphanWorktreeLease(ctx, e.DataDir, *selected, trees, presets, scan, confirm); err != nil {
		return result, err
	}
	e.invalidateWorktrees()
	return CleanupOrphanLeaseResult{Process: selected.Process}, nil
}

func (e *Engine) spotlightKey(projectIDOrDir string) (string, error) {
	_, dir, _, _, err := e.resolveProjectForWorktree(projectIDOrDir)
	if err != nil {
		return "", err
	}
	return projects.WorktreePathKey(dir)
}

func spotlightStatus(router *projects.SpotlightRouter) WorktreeSpotlightStatus {
	if router == nil {
		return WorktreeSpotlightStatus{}
	}
	return WorktreeSpotlightStatus{Running: true, ListenAddr: router.Addr(), Target: router.Current()}
}

func (e *Engine) GetWorktreeSpotlight(projectIDOrDir string) (WorktreeSpotlightStatus, error) {
	key, err := e.spotlightKey(projectIDOrDir)
	if err != nil {
		return WorktreeSpotlightStatus{}, err
	}
	e.worktreeMu.Lock()
	defer e.worktreeMu.Unlock()
	return spotlightStatus(e.spotlights[key]), nil
}

func (e *Engine) StartWorktreeSpotlight(ctx context.Context, projectIDOrDir, listenAddr string, target projects.SpotlightTarget) (WorktreeSpotlightStatus, error) {
	host, port, err := net.SplitHostPort(listenAddr)
	if err != nil || (host != "127.0.0.1" && !strings.EqualFold(host, "localhost")) {
		return WorktreeSpotlightStatus{}, safety.NewInvalidError("预览监听地址必须为 127.0.0.1 或 localhost，且包含端口")
	}
	number, err := strconv.Atoi(port)
	if err != nil || number < 0 || number > 65535 {
		return WorktreeSpotlightStatus{}, safety.NewInvalidError("预览监听端口无效")
	}
	key, err := e.spotlightKey(projectIDOrDir)
	if err != nil {
		return WorktreeSpotlightStatus{}, err
	}
	e.worktreeMu.Lock()
	defer e.worktreeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return WorktreeSpotlightStatus{}, err
	}
	if e.spotlightsClosed {
		return WorktreeSpotlightStatus{}, net.ErrClosed
	}
	if e.spotlights[key] != nil {
		return WorktreeSpotlightStatus{}, safety.NewBlockedError("spotlight_already_running", "项目预览入口已启动，请切换当前目标")
	}
	router, err := projects.NewSpotlightRouter(number)
	if err != nil {
		return WorktreeSpotlightStatus{}, err
	}
	if target != (projects.SpotlightTarget{}) {
		if err := router.Switch(target); err != nil {
			return WorktreeSpotlightStatus{}, errors.Join(err, router.Close())
		}
	}
	if e.spotlights == nil {
		e.spotlights = make(map[string]*projects.SpotlightRouter)
	}
	e.spotlights[key] = router
	e.invalidateWorktrees()
	return spotlightStatus(router), nil
}

func (e *Engine) SwitchWorktreeSpotlight(ctx context.Context, projectIDOrDir string, target projects.SpotlightTarget) (WorktreeSpotlightStatus, error) {
	key, err := e.spotlightKey(projectIDOrDir)
	if err != nil {
		return WorktreeSpotlightStatus{}, err
	}
	e.worktreeMu.Lock()
	defer e.worktreeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return WorktreeSpotlightStatus{}, err
	}
	router := e.spotlights[key]
	if router == nil {
		return WorktreeSpotlightStatus{}, safety.NewBlockedError("spotlight_not_running", "请先启动项目预览入口")
	}
	if err := router.Switch(target); err != nil {
		return WorktreeSpotlightStatus{}, err
	}
	e.invalidateWorktrees()
	return spotlightStatus(router), nil
}

func (e *Engine) StopWorktreeSpotlight(projectIDOrDir string) error {
	key, err := e.spotlightKey(projectIDOrDir)
	if err != nil {
		return err
	}
	e.worktreeMu.Lock()
	defer e.worktreeMu.Unlock()
	if router := e.spotlights[key]; router != nil {
		delete(e.spotlights, key)
		err = router.Close()
		e.invalidateWorktrees()
	}
	return err
}

func (e *Engine) closeWorktreeSpotlights() error {
	e.worktreeMu.Lock()
	defer e.worktreeMu.Unlock()
	e.spotlightsClosed = true
	var err error
	for key, router := range e.spotlights {
		err = errors.Join(err, router.Close())
		delete(e.spotlights, key)
	}
	return err
}

type pgxForkExecutor struct {
	dsn      string
	endpoint string
}

func (p pgxForkExecutor) Exec(ctx context.Context, statement string) error {
	conn, err := pgx.Connect(ctx, p.dsn)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	_, err = conn.Exec(ctx, statement)
	return err
}

func (p pgxForkExecutor) Endpoint() string {
	return p.endpoint
}

func newPGForkExecutor(rawURL string) (projects.PGExecutor, error) {
	ep, err := projects.NormalizePGEndpoint(rawURL)
	if err != nil {
		return nil, err
	}
	return pgxForkExecutor{dsn: strings.TrimSpace(rawURL), endpoint: ep}, nil
}

func (e *Engine) ApplyWorktreeStateForks(ctx context.Context, req projects.StateForkRequest, confirm safety.ConfirmToken) (projects.StateForkResult, error) {
	if err := safety.RequireConfirmed(confirm, "Worktree 数据分叉"); err != nil {
		return projects.StateForkResult{}, err
	}
	if !filepath.IsAbs(req.WorktreeDir) {
		return projects.StateForkResult{}, safety.NewInvalidError("请提供工作树的绝对路径")
	}
	trees, err := projects.ListWorktrees(ctx, req.WorktreeDir, false)
	if err != nil {
		return projects.StateForkResult{}, err
	}
	if len(trees) < 2 {
		return projects.StateForkResult{}, safety.NewInvalidError("数据分叉须指定受管的非主工作树")
	}
	id, dir, global, policy, err := e.resolveProjectForWorktree(trees[0].Path)
	if err != nil {
		return projects.StateForkResult{}, err
	}
	tree, err := projects.ResolveManagedStateForkTree(trees, req.WorktreeDir, projects.ResolveWorktreeRoot(id, dir, global, policy))
	if err != nil {
		return projects.StateForkResult{}, err
	}
	req.DataDir = e.DataDir
	req.WorktreeDir = tree.Path
	if len(req.Specs) == 0 {
		req.Specs = make([]projects.StateForkSpec, 0, len(policy.StateForks))
		for _, spec := range policy.StateForks {
			req.Specs = append(req.Specs, projects.StateForkSpec{
				Kind: spec.Kind, SourcePath: spec.SourcePath, DestRelPath: spec.DestRelPath,
				BaseDB: spec.BaseDB, TargetDB: spec.TargetDB, EnvVarName: spec.EnvVarName,
			})
		}
	}
	if len(req.Specs) == 0 {
		return projects.StateForkResult{}, safety.NewInvalidError("未配置任何数据分叉规格，请在项目配置或分叉表单中添加")
	}
	req.SourceRoot = dir
	if req.PG == nil {
		for _, spec := range req.Specs {
			if spec.Kind == "postgres_template" {
				pg, pgErr := newPGForkExecutor(req.PostgresURL)
				if pgErr != nil {
					return projects.StateForkResult{}, pgErr
				}
				req.PG = pg
				break
			}
		}
	}
	result, err := projects.ApplyWorktreeStateForks(ctx, req, confirm)
	if result.OperationID != "" {
		e.invalidateWorktrees()
	}
	return result, err
}

func (e *Engine) DestroyWorktreeStateForks(ctx context.Context, operationID, postgresURL string, confirm safety.ConfirmToken) (DestroyWorktreeStateForksResult, error) {
	if err := safety.RequireConfirmed(confirm, "销毁 Worktree 分叉数据"); err != nil {
		return DestroyWorktreeStateForksResult{}, err
	}
	var pg projects.PGExecutor
	if strings.TrimSpace(postgresURL) != "" {
		var err error
		pg, err = newPGForkExecutor(postgresURL)
		if err != nil {
			return DestroyWorktreeStateForksResult{}, err
		}
	}
	entry, err := projects.DestroyWorktreeStateForks(ctx, e.DataDir, operationID, pg, confirm)
	if entry == nil {
		return DestroyWorktreeStateForksResult{}, err
	}
	e.invalidateWorktrees()
	return DestroyWorktreeStateForksResult{OperationID: entry.OperationID, Status: entry.Status}, err
}

func (e *Engine) invalidateWorktrees() {
	if e.Sampler != nil {
		e.Sampler.Invalidate("fleet", "runtime")
	}
}
