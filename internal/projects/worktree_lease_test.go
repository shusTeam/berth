package projects

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/safety"
)

func TestResolveWorktreeLeasesMapsProcessTreeAndOrphan(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	feature := filepath.Join(repo, ".berth-worktrees", "feature")
	agent := filepath.Join(root, "agent.exe")
	build := filepath.Join(root, "build.exe")
	trees := []WorktreeInfo{
		{Path: repo, Slug: "main", Branch: "main", IsMain: true},
		{Path: feature, Slug: "feature", Branch: "feature", Managed: true},
	}
	presets := []AgentPresetPattern{{ID: "agent-test", Executable: "agent.exe", CommandContains: "--session"}}
	procs := []ProcSnapshot{
		{PID: 10, PPID: 1, CreateTime: 100, Exe: agent, CommandLine: "agent.exe --session abc", CWD: trees[1].Path},
		{PID: 11, PPID: 10, CreateTime: 200, Exe: build},
		{PID: 12, PPID: 1, CreateTime: 300, Exe: build, CWD: trees[1].Path,
			PriorAgent: &AgentProcessAncestor{PresetID: "agent-test", Identity: safety.ProcessIdentity{PID: 16, CreateTime: 90, Exe: agent}}},
		{PID: 13, PPID: 1, CreateTime: 300, Exe: build, CWD: filepath.Join(root, "repo2", "feature")},
	}
	leases := ResolveWorktreeLeases(trees, procs, presets)
	if len(leases) != 3 {
		t.Fatalf("leases: %#v", leases)
	}
	if leases[0].Process.PID != 10 || leases[1].Process.PID != 11 || leases[1].AgentPID != 10 || leases[2].Process.PID != 12 || !leases[2].Orphan {
		t.Fatalf("unexpected lease attribution: %#v", leases)
	}
	if strings.Contains(leases[1].WorktreePath, "repo2") {
		t.Fatal("prefix path incorrectly matched")
	}
	scan := func(context.Context) ([]ProcSnapshot, error) { return procs[:2], nil }
	data := filepath.Join(root, "data")
	t.Setenv("BERTH_DATA_DIR", data)
	if err := CleanupOrphanWorktreeLease(context.Background(), data, leases[2], trees, presets, scan, safety.ConfirmToken{Confirmed: true}); err == nil {
		t.Fatal("stale orphan selection accepted")
	}
	if err := CleanupOrphanWorktreeLease(context.Background(), data, leases[2], trees, presets, scan, safety.ConfirmToken{}); err == nil {
		t.Fatal("orphan cleanup accepted without confirmation")
	}
}
