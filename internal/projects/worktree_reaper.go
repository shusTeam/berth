package projects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type ReapBlocker struct {
	Code   string `json:"code"`
	Reason string `json:"reason"`
	PID    int32  `json:"pid,omitempty"`
}

type ReapCandidate struct {
	Worktree WorktreeInfo  `json:"worktree"`
	Eligible bool          `json:"eligible"`
	Blockers []ReapBlocker `json:"blockers"`
}

type ReapPlanResult struct {
	Candidates []ReapCandidate `json:"candidates"`
	PlanID     string          `json:"plan_id,omitempty"`
	PlanDigest string          `json:"plan_digest,omitempty"`
	ExpiresAt  *time.Time      `json:"expires_at,omitempty"`
}

type ReapExecResult struct {
	OperationID string          `json:"operation_id,omitempty"`
	Reaped      []ReapCandidate `json:"reaped"`
	Blocked     []ReapCandidate `json:"blocked"`
}

// ReapRequest combines selections with the project's trusted root and policy.
// The caller resolves the managed root and provides a complete process scan.
type ReapRequest struct {
	DataDir       string               `json:"-"`
	RepoDir       string               `json:"-"`
	ManagedRoot   string               `json:"-"`
	DefaultBranch string               `json:"default_branch,omitempty"`
	WorktreePaths []string             `json:"worktree_paths,omitempty"`
	SharedDirs    []string             `json:"-"`
	ScanProcesses ProcSnapshotSource   `json:"-"`
	AgentPresets  []AgentPresetPattern `json:"-"`
}

const (
	reapGitTimeout = 10 * time.Second
	reapPlanKind   = "worktree_reap"
)

// SaveReapPlan persists an executable selection and binds confirmation to its
// repository, policy, canonical paths and full Git commit identities.
func SaveReapPlan(ctx context.Context, req ReapRequest) (*safety.StoredPlan, ReapPlanResult, error) {
	if !filepath.IsAbs(req.DataDir) || !filepath.IsAbs(req.RepoDir) || !filepath.IsAbs(req.ManagedRoot) || len(req.WorktreePaths) == 0 || req.ScanProcesses == nil {
		return nil, ReapPlanResult{}, safety.NewInvalidError("收割需要绝对路径、明确的工作树清单和实时进程快照")
	}
	worktrees, err := selectedReapWorktrees(&req)
	if err != nil {
		return nil, ReapPlanResult{}, err
	}
	plan, err := refreshReapPlan(ctx, req, worktrees)
	if err != nil {
		return nil, plan, err
	}
	if len(plan.Candidates) != len(worktrees) {
		return nil, plan, safety.NewBlockedError("worktree_main_protected", "收割目标包含项目主工作区")
	}
	for _, candidate := range plan.Candidates {
		if !candidate.Eligible {
			return nil, plan, safety.NewBlockedError("worktree_reap_blocked", "收割清单含未满足安全条件的工作树")
		}
	}
	digest, targets, err := reapPlanDigest(req, plan)
	if err != nil {
		return nil, plan, err
	}
	saved, err := safety.SavePlan(req.DataDir, reapPlanKind, digest, reapPlanSelection{DefaultBranch: req.DefaultBranch, Targets: targets})
	if saved != nil {
		plan.PlanID, plan.PlanDigest, plan.ExpiresAt = saved.PlanID, saved.Digest, &saved.ExpiresAt
	}
	return saved, plan, err
}

type reapPlanSelection struct {
	DefaultBranch string
	Targets       []reapPlanTarget
}

// LoadReapSelection resolves the locally saved target list. The executor still
// verifies and consumes the plan under its write lock.
func LoadReapSelection(dataDir string, tok safety.ConfirmToken) (ReapRequest, safety.ConfirmToken, error) {
	var req ReapRequest
	if !tok.Confirmed && tok.PlanDigest == "" {
		return req, tok, safety.RequireConfirmed(tok, "收割受管 Worktree")
	}
	dir := filepath.Join(dataDir, "state", "plans")
	var ids []string
	if tok.PlanID != "" {
		if err := safety.ValidatePlanID(tok.PlanID); err != nil {
			return req, tok, err
		}
		ids = append(ids, tok.PlanID)
	} else if tok.PlanDigest != "" {
		files, err := os.ReadDir(dir)
		if err != nil && !os.IsNotExist(err) {
			return req, tok, err
		}
		for _, file := range files {
			id, ok := strings.CutSuffix(file.Name(), ".json")
			if ok && !file.IsDir() && safety.ValidatePlanID(id) == nil {
				ids = append(ids, id)
			}
		}
	}
	for _, id := range ids {
		var stored struct {
			PlanID  string            `json:"plan_id"`
			Kind    string            `json:"kind"`
			Digest  string            `json:"digest"`
			Payload reapPlanSelection `json:"payload"`
		}
		if err := safety.ReadJSON(filepath.Join(dir, id+".json"), &stored); err != nil {
			continue
		}
		if stored.PlanID != id || stored.Kind != reapPlanKind || (tok.PlanDigest != "" && tok.PlanDigest != stored.Digest) {
			continue
		}
		req.DefaultBranch = stored.Payload.DefaultBranch
		for _, target := range stored.Payload.Targets {
			req.WorktreePaths = append(req.WorktreePaths, target.Path)
		}
		tok.PlanID, tok.PlanDigest, tok.Confirmed = id, stored.Digest, true
		return req, tok, nil
	}
	return req, tok, safety.NewBlockedError("unknown_plan", "未找到与确认凭证匹配的本机收割计划")
}

func WorktreeDefaultBranch(ctx context.Context, repoDir string) (string, error) {
	if ref, err := runGitOut(ctx, repoDir, reapGitTimeout, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"); err == nil {
		return strings.TrimSpace(ref), nil
	}
	for _, branch := range []string{"main", "master"} {
		if _, err := runGitOut(ctx, repoDir, reapGitTimeout, "show-ref", "--verify", "--quiet", "refs/heads/"+branch); err == nil {
			return branch, nil
		}
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return "", safety.NewInvalidError("无法识别默认分支，请指定用于判断合并状态的分支")
}

func InspectManagedWorktreeReap(ctx context.Context, req ReapRequest) (ReapPlanResult, error) {
	if len(req.WorktreePaths) > 0 {
		trees, err := selectedReapWorktrees(&req)
		if err != nil {
			return ReapPlanResult{}, err
		}
		return refreshReapPlan(ctx, req, trees)
	}
	registered, err := ListWorktrees(ctx, req.RepoDir, false)
	if err != nil {
		return ReapPlanResult{}, err
	}
	trees := make([]WorktreeInfo, 0, len(registered))
	slots := loadWorktreeSlots(req.ManagedRoot)
	for _, tree := range registered {
		if !tree.Main && isPathUnder(tree.Path, req.ManagedRoot) {
			slug := filepath.Base(tree.Path)
			trees = append(trees, WorktreeInfo{ID: tree.ID, Path: tree.Path, Slug: slug, Slot: slots[slug], Managed: true, Prunable: tree.Prunable})
		}
	}
	if len(trees) == 0 {
		return ReapPlanResult{Candidates: []ReapCandidate{}}, nil
	}
	plan, err := InspectReapCandidates(ctx, req.RepoDir, trees, req.DefaultBranch, nil)
	if err != nil {
		return plan, err
	}
	scope := make([]WorktreeInfo, 0, len(registered))
	for _, tree := range registered {
		scope = append(scope, WorktreeInfo{Path: tree.Path, Prunable: tree.Prunable})
	}
	procs, err := req.ScanProcesses(ctx)
	if err != nil {
		return ReapPlanResult{}, fmt.Errorf("刷新收割进程快照: %w", err)
	}
	leases := ResolveWorktreeLeases(scope, procs, req.AgentPresets)
	for i := range plan.Candidates {
		addReapLeaseBlockers(&plan.Candidates[i], leases)
	}
	if pruneErr := verifyReapPruneScope(ctx, req.RepoDir, ""); pruneErr != nil {
		for i := range plan.Candidates {
			plan.Candidates[i].block("worktree_prune_conflict", pruneErr.Error())
		}
	}
	return plan, ctx.Err()
}

type reapPlanTarget struct {
	Path   string
	Head   string
	Branch string
	Slot   int
}

func reapPlanDigest(req ReapRequest, plan ReapPlanResult) (string, []reapPlanTarget, error) {
	slots, err := readReapSlots(req.ManagedRoot)
	if err != nil {
		return "", nil, err
	}
	targets := make([]reapPlanTarget, 0, len(plan.Candidates))
	for _, candidate := range plan.Candidates {
		tree := candidate.Worktree
		targets = append(targets, reapPlanTarget{Path: tree.Path, Head: tree.Head, Branch: tree.Branch, Slot: slots[tree.Slug]})
	}
	digest, err := safety.DigestValue([]any{normalizeKey(req.RepoDir), normalizeKey(req.ManagedRoot), req.DefaultBranch, req.SharedDirs, req.AgentPresets, targets})
	return digest, targets, err
}

func InspectReapCandidates(ctx context.Context, repoDir string, worktrees []WorktreeInfo, defaultBranch string, activeLeases []WorktreeLease) (ReapPlanResult, error) {
	plan := ReapPlanResult{Candidates: make([]ReapCandidate, 0)}
	gitTrees, err := ListWorktrees(ctx, repoDir, false)
	if err != nil {
		return plan, fmt.Errorf("读取 Git 工作树清单: %w", err)
	}
	if len(gitTrees) == 0 {
		return plan, safety.NewInvalidError("Git 工作树清单为空")
	}
	branchRef := defaultBranch
	if !strings.HasPrefix(branchRef, "refs/") {
		branchRef = "refs/heads/" + branchRef
	}
	if !strings.HasPrefix(branchRef, "refs/heads/") && !strings.HasPrefix(branchRef, "refs/remotes/") {
		return plan, safety.NewInvalidError("默认分支须为本地或远端跟踪分支")
	}
	if _, err := runGitOut(ctx, repoDir, reapGitTimeout, "check-ref-format", branchRef); err != nil {
		return plan, safety.NewInvalidError("默认分支引用无效")
	}
	defaultHead, err := runGitOut(ctx, repoDir, reapGitTimeout, "rev-parse", "--verify", "--end-of-options", branchRef+"^{commit}")
	if err != nil {
		return plan, fmt.Errorf("无法读取默认分支 %q: %w", defaultBranch, err)
	}
	defaultHead = strings.TrimSpace(defaultHead)
	registered := make(map[string]Worktree, len(gitTrees))
	for _, tree := range gitTrees {
		registered[normalizeKey(tree.Path)] = tree
	}
	for _, tree := range worktrees {
		key := normalizeKey(tree.Path)
		gitTree, exists := registered[key]
		if !tree.Managed || tree.IsMain || gitTree.Main || normalizeKey(tree.Path) == normalizeKey(repoDir) {
			continue
		}
		candidate := ReapCandidate{Worktree: tree, Blockers: make([]ReapBlocker, 0)}
		if !filepath.IsAbs(tree.Path) || isDirLink(tree.Path) || !exists || gitTree.Prunable {
			candidate.block("invalid_worktree", "Worktree 未登记或目录已失效")
		} else {
			candidate.Worktree.Branch, candidate.Worktree.Head = gitTree.Branch, gitTree.Head
			candidate.Worktree.Locked, candidate.Worktree.Prunable = gitTree.Locked, gitTree.Prunable
			if gitTree.Locked {
				candidate.block("locked", "Worktree 已锁定")
			}
			for _, other := range gitTrees {
				if isPathUnder(other.Path, tree.Path) {
					candidate.block("nested_worktree", "收割目标包含另一棵 Git 工作树")
					break
				}
			}
			inspectReapGit(ctx, repoDir, defaultHead, &candidate)
		}
		addReapLeaseBlockers(&candidate, activeLeases)
		plan.Candidates = append(plan.Candidates, candidate)
	}
	return plan, ctx.Err()
}

func addReapLeaseBlockers(candidate *ReapCandidate, leases []WorktreeLease) {
	path := candidate.Worktree.Path
	id, key := worktreeIDForPath(path), normalizeKey(path)
	for _, lease := range leases {
		if lease.WorktreeID == id || (lease.WorktreePath != "" && normalizeKey(lease.WorktreePath) == key) {
			candidate.Blockers = append(candidate.Blockers, ReapBlocker{Code: "active_lease", Reason: fmt.Sprintf("仍有驻留进程 (PID %d)", lease.Process.PID), PID: lease.Process.PID})
		}
	}
	candidate.Eligible = len(candidate.Blockers) == 0
}

func (candidate *ReapCandidate) block(code, reason string) {
	candidate.Blockers = append(candidate.Blockers, ReapBlocker{Code: code, Reason: reason})
	candidate.Eligible = false
}

func inspectReapGit(ctx context.Context, repoDir, defaultHead string, candidate *ReapCandidate) {
	tree := candidate.Worktree
	head, err := runGitOut(ctx, tree.Path, reapGitTimeout, "rev-parse", "--show-toplevel", "--verify", "HEAD")
	root, head, ok := strings.Cut(strings.TrimRight(head, "\r\n"), "\n")
	if err != nil || !ok || normalizeKey(strings.TrimSuffix(root, "\r")) != normalizeKey(tree.Path) || strings.TrimSpace(head) != tree.Head {
		candidate.block("status_unknown", "无法核验工作树目录和当前提交")
		return
	}
	_, err = runGitOut(ctx, repoDir, reapGitTimeout, "merge-base", "--is-ancestor", tree.Head, defaultHead)
	merged := err == nil
	if !merged {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 1 {
			candidate.block("unmerged", "分支尚未合入默认分支")
		} else {
			candidate.block("merge_unknown", "无法判断分支是否已合入默认分支")
		}
	}
	status, err := runGitOut(ctx, tree.Path, reapGitTimeout, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none")
	if err != nil {
		candidate.block("status_unknown", "无法检查未提交改动")
	} else if status != "" {
		candidate.block("dirty", "存在未提交改动")
	}
	var upstream string
	if tree.Branch != "" {
		ref := "refs/heads/" + tree.Branch
		// The exact ref check excludes branches with the same prefix.
		listing, err := runGitOut(ctx, tree.Path, reapGitTimeout, "for-each-ref", "--format=%(refname)%00%(upstream)", ref)
		if err != nil {
			candidate.block("upstream_unknown", "无法检查分支上游")
			return
		}
		for _, line := range strings.Split(listing, "\n") {
			if name, tracking, found := strings.Cut(strings.TrimSuffix(line, "\r"), "\x00"); found && name == ref {
				upstream = tracking
				break
			}
		}
	}
	if upstream == "" {
		if !merged {
			candidate.block("unpushed", "存在未推送提交或无法证明无独立提交")
		}
		return
	}
	ahead, err := runGitOut(ctx, tree.Path, reapGitTimeout, "rev-list", "--count", upstream+".."+tree.Head, "--")
	if err != nil {
		candidate.block("upstream_unknown", "无法确认上游分支或未推送提交")
	} else if strings.TrimSpace(ahead) != "0" {
		candidate.block("unpushed", "存在未推送提交")
	}
}

type reapLinkPayload struct {
	Path   string `json:"path"`
	Target string `json:"target"`
}

type reapBackupPayload struct {
	Original string `json:"original"`
	Backup   string `json:"backup"`
}

// ExecuteReapWorktrees executes the selected batch as one confirmed transaction.
// The process source runs under the transaction lock and again before each trash move.
func ExecuteReapWorktrees(ctx context.Context, req ReapRequest, tok safety.ConfirmToken) (ReapExecResult, error) {
	const operation = "收割受管 Worktree"
	result := ReapExecResult{Reaped: []ReapCandidate{}, Blocked: []ReapCandidate{}}
	if err := safety.RequireConfirmed(tok, operation); err != nil {
		return result, err
	}
	if !filepath.IsAbs(req.DataDir) || !filepath.IsAbs(req.RepoDir) || !filepath.IsAbs(req.ManagedRoot) || len(req.WorktreePaths) == 0 || req.ScanProcesses == nil {
		return result, safety.NewInvalidError("收割需要绝对路径、明确的工作树清单和实时进程快照")
	}
	unlock := lockWorktreeDataDir(req.DataDir)
	defer unlock()
	lock, err := safety.AcquireLock(req.DataDir)
	if err != nil {
		return result, err
	}
	defer lock.Release()
	worktrees, err := selectedReapWorktrees(&req)
	if err != nil {
		return result, err
	}
	plan, err := refreshReapPlan(ctx, req, worktrees)
	if err != nil {
		return result, err
	}
	if len(plan.Candidates) != len(worktrees) {
		return result, safety.NewBlockedError("worktree_main_protected", "收割目标包含项目主工作区")
	}
	for _, candidate := range plan.Candidates {
		if !candidate.Eligible {
			result.Blocked = append(result.Blocked, candidate)
		}
	}
	if len(result.Blocked) > 0 {
		return result, safety.NewBlockedError("worktree_reap_blocked", "收割清单含未满足安全条件的工作树")
	}
	// An immediate Git prune can also prune unrelated stale entries. Refuse
	// such a batch instead of mutating metadata outside the selected list.
	if err := verifyReapPruneScope(ctx, req.RepoDir, ""); err != nil {
		return result, err
	}
	var steps []safety.TxStep
	for _, candidate := range plan.Candidates {
		treeSteps, err := reapWorktreeSteps(ctx, req, candidate, tok, &result)
		if err != nil {
			return result, err
		}
		steps = append(steps, treeSteps...)
	}
	if tok.PlanID != "" || tok.PlanDigest != "" {
		if tok.PlanID == "" || tok.PlanDigest == "" {
			return result, safety.NewInvalidError("执行收割计划须同时提供计划 ID 和摘要")
		}
		digest, _, err := reapPlanDigest(req, plan)
		if err != nil {
			return result, err
		}
		if err := safety.VerifyAndConsumePlan(req.DataDir, reapPlanKind, digest, tok, nil); err != nil {
			return result, err
		}
	}
	journal, err := safety.RunJournaledLocked(ctx, req.DataDir, operation, telemetry.TraceIDFromContext(ctx), steps)
	if journal != nil {
		result.OperationID = journal.OperationID
	}
	if err == nil {
		result.Reaped = plan.Candidates
	}
	return result, err
}

func selectedReapWorktrees(req *ReapRequest) ([]WorktreeInfo, error) {
	managedRoot, err := filepath.EvalSymlinks(req.ManagedRoot)
	if err != nil {
		return nil, err
	}
	req.ManagedRoot = managedRoot
	var worktrees []WorktreeInfo
	for _, path := range req.WorktreePaths {
		if !filepath.IsAbs(path) || !isPathUnder(path, managedRoot) || isDirLink(path) {
			return nil, safety.NewInvalidError("收割目标须为受管目录中的真实工作树")
		}
		path, err := filepath.EvalSymlinks(path)
		if err != nil {
			return nil, err
		}
		if isPathUnder(req.DataDir, path) || normalizeKey(req.DataDir) == normalizeKey(path) {
			return nil, safety.NewBlockedError("worktree_data_dir_conflict", "Berth 数据目录位于待收割工作树内")
		}
		for _, other := range worktrees {
			if isPathUnder(path, other.Path) || isPathUnder(other.Path, path) {
				return nil, safety.NewInvalidError("不能在同一批次收割互相嵌套的工作树")
			}
			if strings.EqualFold(filepath.Base(path), other.Slug) {
				return nil, safety.NewInvalidError("同一批次的受管工作树槽位名称重复")
			}
		}
		worktrees = append(worktrees, WorktreeInfo{Path: path, Slug: filepath.Base(path), ID: worktreeIDForPath(path), Managed: true})
	}
	return worktrees, nil
}

func verifyReapPruneScope(ctx context.Context, repoDir, expected string) error {
	out, err := runGitOut(ctx, repoDir, reapGitTimeout, "worktree", "list", "--porcelain", "-z", "--expire=now")
	if err != nil {
		return err
	}
	var path, prunable string
	for _, field := range strings.Split(out, "\x00") {
		key, value, _ := strings.Cut(field, " ")
		switch key {
		case "worktree":
			path = value
		case "prunable":
			if expected == "" || prunable != "" || normalizeKey(path) != normalizeKey(expected) {
				return safety.NewBlockedError("worktree_prune_conflict", "Git 存在收割清单外的可修剪记录")
			}
			prunable = path
		}
	}
	if expected != "" && prunable == "" {
		return safety.NewBlockedError("worktree_prune_conflict", "Git 未标记所选工作树为可修剪")
	}
	return nil
}

func refreshReapPlan(ctx context.Context, req ReapRequest, worktrees []WorktreeInfo) (ReapPlanResult, error) {
	plan, err := InspectReapCandidates(ctx, req.RepoDir, worktrees, req.DefaultBranch, nil)
	if err != nil {
		return plan, err
	}
	// Include other registered trees when resolving parent/child CWD attribution.
	registered, err := ListWorktrees(ctx, req.RepoDir, false)
	if err != nil {
		return ReapPlanResult{}, err
	}
	scope := make([]WorktreeInfo, 0, len(registered))
	for _, t := range registered {
		scope = append(scope, WorktreeInfo{Path: t.Path, Prunable: t.Prunable})
	}
	procs, err := req.ScanProcesses(ctx)
	if err != nil {
		return ReapPlanResult{}, fmt.Errorf("刷新收割进程快照: %w", err)
	}
	leases := ResolveWorktreeLeases(scope, procs, req.AgentPresets)
	for i := range plan.Candidates {
		addReapLeaseBlockers(&plan.Candidates[i], leases)
	}
	if pruneErr := verifyReapPruneScope(ctx, req.RepoDir, ""); pruneErr != nil {
		for i := range plan.Candidates {
			plan.Candidates[i].block("worktree_prune_conflict", pruneErr.Error())
		}
	}
	return plan, ctx.Err()
}

func reapWorktreeSteps(ctx context.Context, req ReapRequest, candidate ReapCandidate, tok safety.ConfirmToken, result *ReapExecResult) ([]safety.TxStep, error) {
	tree := candidate.Worktree
	commonDir, err := runGitOut(ctx, req.RepoDir, reapGitTimeout, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return nil, err
	}
	adminDir, err := runGitOut(ctx, tree.Path, reapGitTimeout, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return nil, err
	}
	adminDir = filepath.Clean(strings.TrimRight(adminDir, "\r\n"))
	if normalizeKey(filepath.Dir(adminDir)) != normalizeKey(filepath.Join(strings.TrimRight(commonDir, "\r\n"), "worktrees")) {
		return nil, safety.NewBlockedError("worktree_git_dir", "工作树 Git 元数据目录与仓库不匹配")
	}
	nonce, err := safety.RandomHex(12)
	if err != nil {
		return nil, err
	}
	recovery := filepath.Join(req.ManagedRoot, ".berth-reap-"+nonce)
	content := reapBackupPayload{Original: tree.Path, Backup: filepath.Join(recovery, "tree")}
	// Git's common directory can be on a different volume from the managed
	// root. Keep its backup beside the metadata for an atomic restore.
	adminRecovery := filepath.Join(filepath.Dir(filepath.Dir(adminDir)), "berth-reap-"+nonce)
	metadata := reapBackupPayload{Original: adminDir, Backup: filepath.Join(adminRecovery, "git")}
	steps := make([]safety.TxStep, 0, len(req.SharedDirs)+3)
	seenLinks := make(map[string]bool)
	for _, rel := range req.SharedDirs {
		cleaned := filepath.Clean(filepath.FromSlash(rel))
		if !filepath.IsLocal(cleaned) || cleaned == "." || strings.ContainsRune(cleaned, ':') || strings.EqualFold(cleaned, ".git") {
			return nil, safety.NewInvalidError("共享目录路径无效")
		}
		parent := filepath.Dir(cleaned)
		if parent != "." {
			if _, err := secureForkDestination(tree.Path, parent); err != nil {
				return nil, err
			}
		}
		path := filepath.Join(tree.Path, cleaned)
		if !isPathUnder(filepath.Dir(path), tree.Path) && normalizeKey(filepath.Dir(path)) != normalizeKey(tree.Path) {
			return nil, safety.NewInvalidError("共享目录超出工作树")
		}
		if !isDirLink(path) || seenLinks[path] {
			continue
		}
		seenLinks[path] = true
		targetInfo, err := os.Stat(path)
		if err != nil || !targetInfo.IsDir() {
			return nil, safety.NewInvalidError("共享目录联接须指向目录")
		}
		target, err := os.Readlink(path)
		if err != nil {
			return nil, err
		}
		link := reapLinkPayload{Path: path, Target: target}
		steps = append(steps, safety.TxStep{
			Kind: "worktree_reap_detach", Target: path, Summary: "解绑共享目录", Payload: link,
			Apply: func(context.Context) error {
				actual, err := os.Readlink(path)
				if err != nil || actual != target {
					return safety.NewBlockedError("worktree_link_changed", "共享目录联接在收割期间发生变化")
				}
				return removeDirLink(path)
			},
			Rollback: func(ctx context.Context) error { return restoreReapLink(ctx, link) },
		})
	}
	slots, err := readReapSlots(req.ManagedRoot)
	if err != nil {
		return nil, err
	}
	if slot := slots[tree.Slug]; slot > 0 {
		payload := worktreeSlotReleasePayload{ManagedRoot: req.ManagedRoot, Slug: tree.Slug, Slot: slot}
		raw, err := json.Marshal(payload)
		if err != nil {
			return nil, err
		}
		steps = append(steps, safety.TxStep{
			Kind: "worktree_slot_release", Target: slotStorePath(req.ManagedRoot), Summary: "释放受管工作树槽位", Payload: payload,
			Apply: func(context.Context) error {
				current, err := readReapSlots(req.ManagedRoot)
				if err != nil {
					return err
				}
				if current[tree.Slug] != slot {
					return safety.NewBlockedError("worktree_slot_conflict", "工作树槽位已变化")
				}
				delete(current, tree.Slug)
				return saveWorktreeSlots(req.ManagedRoot, current)
			},
			Rollback: func(ctx context.Context) error { return replayWorktreeSlotRelease(ctx, raw) },
		})
	}
	var recoveryOwned, trashAttempted, adminRecoveryOwned, pruning bool
	steps = append(steps, safety.TxStep{
		Kind: "worktree_reap_trash", Target: tree.Path, Summary: "备份并移入系统回收站", Payload: content, RollbackOnApplyErr: true,
		Apply: func(ctx context.Context) error {
			if err := os.Mkdir(recovery, 0o700); err != nil {
				return err
			}
			recoveryOwned = true
			if err := backupReapTree(ctx, tree.Path, content.Backup); err != nil {
				return fmt.Errorf("备份工作树: %w", err)
			}
			fresh, err := refreshReapPlan(ctx, req, []WorktreeInfo{tree})
			if err != nil {
				return err
			}
			if len(fresh.Candidates) != 1 {
				return safety.NewBlockedError("worktree_reap_changed", "所选工作树已变化")
			}
			current := fresh.Candidates[0]
			if !current.Eligible || current.Worktree.Head != tree.Head || current.Worktree.Branch != tree.Branch {
				if current.Eligible {
					current.Eligible = false
					current.block("head_changed", "工作树分支或提交在收割期间发生变化")
				}
				result.Blocked = append(result.Blocked, current)
				return safety.NewBlockedError("worktree_reap_changed", "所选工作树在收割期间已变化")
			}
			trashAttempted = true
			return safety.MoveToTrash(tree.Path, tok)
		},
		Rollback: func(context.Context) error {
			if !recoveryOwned {
				return nil
			}
			if trashAttempted {
				if _, err := os.Lstat(tree.Path); os.IsNotExist(err) {
					return restoreReapBackup(content)
				} else if err != nil {
					return err
				}
			}
			return os.RemoveAll(recovery)
		},
	}, safety.TxStep{
		Kind: "worktree_reap_prune", Target: adminDir, Summary: "修剪 Git Worktree 元数据", Payload: metadata, RollbackOnApplyErr: true,
		Apply: func(ctx context.Context) error {
			if err := os.Mkdir(adminRecovery, 0o700); err != nil {
				return err
			}
			adminRecoveryOwned = true
			if err := backupReapTree(ctx, adminDir, metadata.Backup); err != nil {
				return err
			}
			if err := verifyReapPruneScope(ctx, req.RepoDir, tree.Path); err != nil {
				return err
			}
			pruning = true
			if _, err := runGitOut(ctx, req.RepoDir, reapGitTimeout, "worktree", "prune", "--expire=now"); err != nil {
				return err
			}
			if _, err := os.Lstat(adminDir); !os.IsNotExist(err) {
				return safety.NewBlockedError("worktree_prune_failed", "Git 工作树元数据仍然存在或无法核验")
			}
			return nil
		},
		Rollback: func(context.Context) error {
			if !adminRecoveryOwned {
				return nil
			}
			if pruning {
				if _, err := os.Lstat(adminDir); os.IsNotExist(err) {
					return restoreReapBackup(metadata)
				} else if err != nil {
					return err
				}
			}
			return os.RemoveAll(adminRecovery)
		},
	})
	return steps, nil
}

// Back up a worktree without traversing Git symlinks or ignored junctions.
func backupReapTree(ctx context.Context, source, backup string) error {
	var directories []struct {
		path string
		mode fs.FileMode
	}
	err := filepath.WalkDir(source, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		rel, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		dest := filepath.Join(backup, rel)
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if isDirLink(path) {
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			if err := os.Symlink(target, dest); err != nil {
				return err
			}
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.IsDir() {
			directories = append(directories, struct {
				path string
				mode fs.FileMode
			}{dest, info.Mode().Perm()})
			return os.Mkdir(dest, 0o700)
		}
		_, err = copyForkFile(ctx, path, dest)
		return err
	})
	if err != nil {
		return err
	}
	for i := len(directories) - 1; i >= 0; i-- {
		if err := os.Chmod(directories[i].path, directories[i].mode); err != nil {
			return err
		}
	}
	return nil
}

func readReapSlots(root string) (map[string]int, error) {
	var store worktreeSlotStore
	if err := safety.ReadJSON(slotStorePath(root), &store); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	if store.Slots == nil {
		store.Slots = make(map[string]int)
	}
	return store.Slots, nil
}

func restoreReapLink(ctx context.Context, p reapLinkPayload) error {
	if actual, err := os.Readlink(p.Path); err == nil && actual == p.Target {
		return nil
	}
	if _, err := os.Lstat(p.Path); !os.IsNotExist(err) {
		return safety.NewBlockedError("worktree_link_conflict", "共享目录恢复目标已被占用")
	}
	if !filepath.IsAbs(p.Target) {
		return os.Symlink(p.Target, p.Path)
	}
	return createDirLink(ctx, p.Path, p.Target)
}

func restoreReapBackup(p reapBackupPayload) error {
	if _, err := os.Lstat(p.Original); !os.IsNotExist(err) {
		return safety.NewBlockedError("worktree_restore_conflict", "还原路径已存在或无法访问: "+p.Original)
	}
	if err := os.MkdirAll(filepath.Dir(p.Original), 0o700); err != nil {
		return err
	}
	if err := os.Rename(p.Backup, p.Original); err != nil {
		return err
	}
	_ = os.Remove(filepath.Dir(p.Backup))
	return nil
}

func init() {
	safety.RegisterReplayer("worktree_reap_detach", func(ctx context.Context, raw json.RawMessage) error {
		var p reapLinkPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		return restoreReapLink(ctx, p)
	})
	for _, kind := range []string{"worktree_reap_trash", "worktree_reap_prune"} {
		safety.RegisterReplayer(kind, func(_ context.Context, raw json.RawMessage) error {
			var p reapBackupPayload
			if err := json.Unmarshal(raw, &p); err != nil {
				return err
			}
			return restoreReapBackup(p)
		})
	}
}
