package core

import (
	"context"
	"path/filepath"

	"berth/internal/projects"
)

type worktreeProcessKey struct {
	pid       int32
	createdAt int64
	exe       string
}

func carbonWorktreeInfos(trees []projects.Worktree) []projects.WorktreeInfo {
	out := make([]projects.WorktreeInfo, 0, len(trees))
	for _, tree := range trees {
		slug := filepath.Base(tree.Path)
		if tree.Main {
			slug = "main"
		}
		out = append(out, projects.WorktreeInfo{ID: tree.ID, Path: tree.Path, Slug: slug, Branch: tree.Branch, IsMain: tree.Main, Prunable: tree.Prunable})
	}
	return out
}

func (e *Engine) carbonWorktrees(ctx context.Context, projectIDOrDir string) ([]projects.WorktreeInfo, error) {
	_, dir, _, _, err := e.resolveProjectForWorktree(projectIDOrDir)
	if err != nil {
		return nil, err
	}
	trees, err := projects.ListWorktrees(ctx, dir, false)
	if err != nil {
		return nil, err
	}
	return carbonWorktreeInfos(trees), nil
}

func (e *Engine) worktreeAgentPresets() []projects.AgentPresetPattern {
	snap, _ := e.Config.Snapshot()
	if snap == nil {
		return nil
	}
	var patterns []projects.AgentPresetPattern
	for _, preset := range snap.AgentPresets {
		if preset.Executable != "" || (len(preset.Bins) == 0 && preset.CommandContains != "") {
			patterns = append(patterns, projects.AgentPresetPattern{ID: preset.ID, Executable: preset.Executable, CommandContains: preset.CommandContains})
			continue
		}
		for _, bin := range preset.Bins {
			patterns = append(patterns, projects.AgentPresetPattern{ID: preset.ID, Executable: bin, CommandContains: preset.CommandContains})
		}
	}
	return patterns
}

func (e *Engine) worktreeProcessSource(trees []projects.WorktreeInfo, presets []projects.AgentPresetPattern) projects.ProcSnapshotSource {
	return func(ctx context.Context) ([]projects.ProcSnapshot, error) {
		e.leaseMu.Lock()
		defer e.leaseMu.Unlock()
		procs, err := e.listProcesses(ctx)
		if err != nil {
			return nil, err
		}
		rows := make([]projects.ProcSnapshot, 0, len(procs))
		for _, proc := range procs {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if proc == nil || proc.Pid <= 0 {
				continue
			}
			row := projects.ProcSnapshot{PID: proc.Pid}
			// Protected or exited processes may expose only their PID. They cannot
			// establish a historical identity without the creation time and image path.
			row.PPID, _ = proc.PpidWithContext(ctx)
			row.CreateTime, _ = proc.CreateTimeWithContext(ctx)
			row.Exe, _ = proc.ExeWithContext(ctx)
			row.CommandLine, _ = proc.CmdlineWithContext(ctx)
			row.CWD, _ = proc.CwdWithContext(ctx)
			if prior, ok := e.leaseHistory[procKey(row)]; ok {
				row.PriorAgent = &prior
			}
			rows = append(rows, row)
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		e.recordWorktreeLeaseHistory(rows, trees, presets)
		return rows, nil
	}
}

func procKey(row projects.ProcSnapshot) worktreeProcessKey {
	return worktreeProcessKey{pid: row.PID, createdAt: row.CreateTime, exe: row.Exe}
}

func (e *Engine) recordWorktreeLeaseHistory(rows []projects.ProcSnapshot, trees []projects.WorktreeInfo, presets []projects.AgentPresetPattern) {
	byPID := make(map[int32]projects.ProcSnapshot, len(rows))
	next := make(map[worktreeProcessKey]projects.AgentProcessAncestor)
	for _, row := range rows {
		byPID[row.PID] = row
		if row.PriorAgent != nil {
			next[procKey(row)] = *row.PriorAgent
		}
	}
	for _, lease := range projects.ResolveWorktreeLeases(trees, rows, presets) {
		row := byPID[lease.Process.PID]
		parent := byPID[lease.AgentPID]
		if !lease.Orphan && parent.PID != 0 && parent.PID != row.PID && parent.CreateTime > 0 &&
			row.CreateTime >= parent.CreateTime && filepath.IsAbs(row.Exe) && filepath.IsAbs(parent.Exe) {
			identity := lease.Process
			identity.PID, identity.CreateTime, identity.Exe = parent.PID, parent.CreateTime, parent.Exe
			next[procKey(row)] = projects.AgentProcessAncestor{Identity: identity, PresetID: lease.PresetID}
		}
	}
	e.leaseHistory = next
}
