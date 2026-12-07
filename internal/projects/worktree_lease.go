package projects

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

// AgentPresetPattern 按可执行文件名 glob 和命令行子串匹配，忽略大小写。
type AgentPresetPattern struct {
	ID              string `json:"id" toml:"id"`
	Executable      string `json:"executable" toml:"executable"`
	CommandContains string `json:"command_contains,omitempty" toml:"command_contains"`
}

type ProcSnapshot struct {
	PID         int32
	PPID        int32
	CreateTime  int64
	Exe         string
	CommandLine string
	CWD         string
	// PriorAgent 记录采集器按当前进程身份关联的历史 Agent 祖先。
	PriorAgent *AgentProcessAncestor
}

type AgentProcessAncestor struct {
	Identity safety.ProcessIdentity
	PresetID string
}

type WorktreeLease struct {
	WorktreeID   string                 `json:"worktree_id"`
	WorktreePath string                 `json:"worktree_path"`
	Slug         string                 `json:"slug"`
	Branch       string                 `json:"branch"`
	Process      safety.ProcessIdentity `json:"process"`
	AgentPID     int32                  `json:"agent_pid,omitempty"`
	PresetID     string                 `json:"preset_id,omitempty"`
	Orphan       bool                   `json:"orphan"`
}

type FileOverlapAlert struct {
	Path      string   `json:"path"`
	Worktrees []string `json:"worktrees"`
}

// ProcSnapshotSource 提供实时快照。采集不完整时返回错误。
type ProcSnapshotSource func(context.Context) ([]ProcSnapshot, error)

func WorktreePathKey(path string) (string, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return normalizeKey(path), nil
}

func SameWorktreePath(a, b string) bool {
	return normalizeKey(a) == normalizeKey(b)
}

func InspectWorktreeFileOverlaps(ctx context.Context, trees []WorktreeInfo) ([]FileOverlapAlert, error) {
	statuses := make(map[string][]string)
	for _, tree := range trees {
		if tree.Prunable {
			continue
		}
		raw, err := runGitOut(ctx, tree.Path, 10*time.Second, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none")
		if err != nil {
			return nil, err
		}
		fields := strings.Split(raw, "\x00")
		for i := 0; i < len(fields); i++ {
			if len(fields[i]) < 4 {
				continue
			}
			statuses[tree.Path] = append(statuses[tree.Path], fields[i][3:])
			if strings.ContainsAny(fields[i][:2], "RC") && i+1 < len(fields) {
				i++
				statuses[tree.Path] = append(statuses[tree.Path], fields[i])
			}
		}
	}
	return DetectWorktreeFileOverlaps(statuses), nil
}

func ResolveWorktreeLeases(worktrees []WorktreeInfo, procs []ProcSnapshot, presets []AgentPresetPattern) []WorktreeLease {
	byPID := make(map[int32]ProcSnapshot, len(procs))
	directTrees := make(map[int32]int, len(procs))
	agents := make(map[int32]string)
	presetIDs := make(map[string]bool, len(presets))
	for _, preset := range presets {
		presetIDs[preset.ID] = preset.ID != ""
	}
	for _, proc := range procs {
		if proc.PID <= 0 {
			continue
		}
		byPID[proc.PID] = proc
		if index := cwdWorktree(worktrees, proc.CWD); index >= 0 {
			directTrees[proc.PID] = index
		}
		for _, preset := range presets {
			if matchesAgentPreset(proc, preset) {
				agents[proc.PID] = preset.ID
				break
			}
		}
	}
	leases := make([]WorktreeLease, 0)
	for _, proc := range byPID {
		treeIndex, mapped := directTrees[proc.PID]
		direct := mapped
		agentPID, presetID := int32(0), ""
		visited := make(map[int32]bool)
		for current := proc; current.PID > 0 && !visited[current.PID]; {
			visited[current.PID] = true
			if index, ok := directTrees[current.PID]; ok {
				if mapped && index != treeIndex {
					break
				}
				treeIndex, mapped = index, true
			}
			if agentPID == 0 && agents[current.PID] != "" {
				agentPID, presetID = current.PID, agents[current.PID]
			}
			parent := byPID[current.PPID]
			if parent.CreateTime > 0 && current.CreateTime > 0 && parent.CreateTime > current.CreateTime {
				break
			}
			current = parent
		}
		if !mapped {
			continue
		}
		orphan := false
		if prior := proc.PriorAgent; direct && agentPID == 0 && prior != nil && presetIDs[prior.PresetID] &&
			prior.Identity.PID > 0 && prior.Identity.PID != proc.PID && prior.Identity.CreateTime > 0 &&
			prior.Identity.Exe != "" && proc.CreateTime >= prior.Identity.CreateTime {
			live := byPID[prior.Identity.PID]
			orphan = live.PID == 0 || (live.CreateTime > 0 && live.CreateTime != prior.Identity.CreateTime)
			if orphan {
				agentPID, presetID = prior.Identity.PID, prior.PresetID
			}
		}
		tree := worktrees[treeIndex]
		leases = append(leases, WorktreeLease{
			WorktreeID: worktreeIDForPath(tree.Path), WorktreePath: tree.Path, Slug: tree.Slug, Branch: tree.Branch,
			Process:  safety.ProcessIdentity{PID: proc.PID, CreateTime: proc.CreateTime, Exe: proc.Exe},
			AgentPID: agentPID, PresetID: presetID, Orphan: orphan,
		})
	}
	slices.SortFunc(leases, func(a, b WorktreeLease) int { return int(a.Process.PID) - int(b.Process.PID) })
	return leases
}

func cwdWorktree(worktrees []WorktreeInfo, cwd string) int {
	if !filepath.IsAbs(cwd) {
		return -1
	}
	index, longest := -1, 0
	for i, tree := range worktrees {
		if tree.Prunable || !filepath.IsAbs(tree.Path) {
			continue
		}
		path := normalizeKey(tree.Path)
		if len(path) > longest && (normalizeKey(cwd) == path || isPathUnder(cwd, tree.Path)) {
			index, longest = i, len(path)
		}
	}
	return index
}

func matchesAgentPreset(proc ProcSnapshot, preset AgentPresetPattern) bool {
	if preset.ID == "" || (preset.Executable == "" && preset.CommandContains == "") {
		return false
	}
	if preset.Executable != "" {
		base := filepath.Base(strings.ReplaceAll(proc.Exe, "\\", "/"))
		matches, err := filepath.Match(strings.ToLower(preset.Executable), strings.ToLower(base))
		if err != nil || !matches || proc.Exe == "" {
			return false
		}
	}
	return strings.Contains(strings.ToLower(proc.CommandLine), strings.ToLower(preset.CommandContains))
}

// DetectWorktreeFileOverlaps 比较各 worktree slug 或分支对应的相对路径。
func DetectWorktreeFileOverlaps(statuses map[string][]string) []FileOverlapAlert {
	byPath := make(map[string][]string)
	for worktree, paths := range statuses {
		if strings.TrimSpace(worktree) == "" {
			continue
		}
		seen := make(map[string]bool)
		for _, path := range paths {
			rel := filepath.FromSlash(path)
			if !filepath.IsLocal(rel) || filepath.Clean(rel) == "." {
				continue
			}
			key := filepath.ToSlash(filepath.Clean(rel))
			if !seen[key] {
				byPath[key] = append(byPath[key], worktree)
				seen[key] = true
			}
		}
	}
	alerts := make([]FileOverlapAlert, 0)
	for key, trees := range byPath {
		if len(trees) >= 2 {
			slices.Sort(trees)
			alerts = append(alerts, FileOverlapAlert{Path: key, Worktrees: trees})
		}
	}
	slices.SortFunc(alerts, func(a, b FileOverlapAlert) int { return strings.Compare(a.Path, b.Path) })
	return alerts
}

// CleanupOrphanWorktreeLease 预写日志并重新核验归属，然后按身份停止单个进程。
func CleanupOrphanWorktreeLease(ctx context.Context, dataDir string, selected WorktreeLease, worktrees []WorktreeInfo, presets []AgentPresetPattern, scan ProcSnapshotSource, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "停止孤儿进程"); err != nil {
		return err
	}
	id := selected.Process
	if !filepath.IsAbs(dataDir) || scan == nil || !selected.Orphan || id.PID <= 0 || id.PID == int32(os.Getpid()) || id.CreateTime <= 0 || !filepath.IsAbs(id.Exe) {
		return safety.NewInvalidError("缺少数据目录或可核验的孤儿进程身份")
	}
	unlock := lockWorktreeDataDir(dataDir)
	defer unlock()
	_, err := safety.RunJournaled(ctx, dataDir, "停止 Worktree 孤儿进程", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind: "worktree_orphan_stop", Target: fmt.Sprint(id.PID), Summary: "核验并停止所选孤儿进程", Payload: selected,
		Apply: func(ctx context.Context) error {
			return stopOrphanWorktreeLease(ctx, selected, worktrees, presets, scan, tok)
		},
	}})
	return err
}

func stopOrphanWorktreeLease(ctx context.Context, selected WorktreeLease, worktrees []WorktreeInfo, presets []AgentPresetPattern, scan ProcSnapshotSource, tok safety.ConfirmToken) error {
	id := selected.Process
	procs, err := scan(ctx)
	if err != nil {
		return fmt.Errorf("刷新工作树租约: %w", err)
	}
	for _, current := range ResolveWorktreeLeases(worktrees, procs, presets) {
		if current.Orphan && current.Process.PID == id.PID && current.Process.CreateTime == id.CreateTime &&
			normalizeKey(current.Process.Exe) == normalizeKey(id.Exe) && current.WorktreeID == selected.WorktreeID &&
			current.AgentPID == selected.AgentPID && current.PresetID == selected.PresetID {
			if err := ctx.Err(); err != nil {
				return err
			}
			actual, err := safety.CaptureProcessIdentity(ctx, id.PID)
			if errors.Is(err, safety.ErrProcessExited) {
				return nil
			}
			if err != nil || actual.CreateTime != id.CreateTime || normalizeKey(actual.Exe) != normalizeKey(id.Exe) || actual.Exe == "" {
				break
			}
			return safety.StopVerifiedProcess(ctx, actual, 0, tok)
		}
	}
	return safety.NewBlockedError("worktree_lease_changed", "孤儿进程身份、工作目录或归属已变化")
}
