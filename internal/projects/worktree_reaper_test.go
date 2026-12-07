package projects

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/safety"
)

func TestDetectWorktreeFileOverlaps(t *testing.T) {
	alerts := DetectWorktreeFileOverlaps(map[string][]string{
		"feature-a": {"frontend/src/page.tsx", "only-a", "frontend/src/page.tsx"},
		"feature-b": {"frontend/src/page.tsx", "./frontend/src/page.tsx", "only-b"},
		"feature-c": {"..\\outside", "/absolute", "unique"},
	})
	if len(alerts) != 1 || alerts[0].Path != "frontend/src/page.tsx" || strings.Join(alerts[0].Worktrees, ",") != "feature-a,feature-b" {
		t.Fatalf("overlap result: %#v", alerts)
	}
}

func TestInspectReapCandidatesBlocksUncommittedAndRequiresIntegration(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	managed := filepath.Join(root, "managed", "branch")
	for _, dir := range []string{repo, managed} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	git := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.invalid", "GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.invalid")
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %s (%v)", args, output, err)
		}
		return strings.TrimSpace(string(output))
	}
	git(repo, "init", "-b", "main")
	git(repo, "config", "user.name", "Test")
	git(repo, "config", "user.email", "test@example.invalid")
	if err := os.WriteFile(filepath.Join(repo, "base"), []byte("base"), 0o600); err != nil {
		t.Fatal(err)
	}
	git(repo, "add", "base")
	git(repo, "commit", "-m", "base")
	git(repo, "worktree", "add", "-b", "branch", managed)
	dirtyPath := filepath.Join(managed, "dirty")
	if err := os.WriteFile(filepath.Join(managed, "branch-only"), []byte("branch-only"), 0o600); err != nil {
		t.Fatal(err)
	}
	git(managed, "add", "branch-only")
	git(managed, "commit", "-m", "independent")
	if err := os.WriteFile(dirtyPath, []byte("dirty"), 0o600); err != nil {
		t.Fatal(err)
	}
	worktrees := []WorktreeInfo{{Path: managed, Slug: "branch", Branch: "branch", Managed: true}}
	plan, err := InspectReapCandidates(context.Background(), repo, worktrees, "main", nil)
	if err != nil {
		t.Fatal(err)
	}
	if plan.Candidates[0].Eligible || !hasReapBlocker(plan.Candidates[0], "dirty") || !hasReapBlocker(plan.Candidates[0], "unmerged") {
		t.Fatalf("unsafe candidate was eligible or missing blockers: %#v", plan.Candidates[0])
	}
	if _, err := ExecuteReapWorktrees(context.Background(), ReapRequest{}, safety.ConfirmToken{}); err == nil {
		t.Fatal("reaping accepted missing confirmation")
	}
	git(repo, "merge", "--ff-only", "branch")
	if err := os.Remove(dirtyPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".git", "info", "exclude"), []byte("ignored-state\nshared\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(managed, "ignored-state"), []byte("restore me"), 0o600); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(repo, "shared")
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := createDirLink(context.Background(), filepath.Join(managed, "shared"), target); err != nil {
		t.Fatal(err)
	}
	managedRoot := filepath.Dir(managed)
	if err := saveWorktreeSlots(managedRoot, map[string]int{"branch": 3}); err != nil {
		t.Fatal(err)
	}
	req := ReapRequest{DataDir: filepath.Join(root, "data"), RepoDir: repo, ManagedRoot: managedRoot, DefaultBranch: "main", WorktreePaths: []string{managed}, SharedDirs: []string{"shared"}}
	t.Setenv("BERTH_DATA_DIR", req.DataDir)
	safety.SetTestTrashSink(filepath.Join(root, "trash"))
	t.Cleanup(func() { safety.SetTestTrashSink("") })
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}
	var scanCount int
	req.ScanProcesses = func(context.Context) ([]ProcSnapshot, error) {
		scanCount++
		if scanCount == 2 {
			return []ProcSnapshot{{PID: 42, CWD: managed}}, nil
		}
		return nil, nil
	}
	result, err := ExecuteReapWorktrees(ctx, req, tok)
	if err == nil || len(result.Blocked) != 1 || !hasReapBlocker(result.Blocked[0], "active_lease") || !isDirLink(filepath.Join(managed, "shared")) {
		t.Fatalf("live lease was not rechecked or link was not restored: %#v %v", result, err)
	}
	req.ScanProcesses = func(context.Context) ([]ProcSnapshot, error) { return nil, nil }
	safety.SetTxStepFailHook(func(kind, _ string) error {
		if kind == "worktree_reap_prune" {
			return os.ErrPermission
		}
		return nil
	})
	t.Cleanup(func() { safety.SetTxStepFailHook(nil) })
	result, err = ExecuteReapWorktrees(ctx, req, tok)
	safety.SetTxStepFailHook(nil)
	if err == nil || len(result.Reaped) != 0 || !isDirLink(filepath.Join(managed, "shared")) || loadWorktreeSlots(managedRoot)["branch"] != 3 {
		t.Fatalf("prune failure did not roll back: %#v %v", result, err)
	}
	saved, _, err := SaveReapPlan(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	planToken := safety.ConfirmToken{Confirmed: true, PlanID: saved.PlanID, PlanDigest: saved.Digest}
	bad := planToken
	bad.PlanDigest = "tampered"
	if _, err := ExecuteReapWorktrees(ctx, req, bad); err == nil {
		t.Fatal("tampered plan accepted")
	}
	result, err = ExecuteReapWorktrees(ctx, req, planToken)
	if err != nil || len(result.Reaped) != 1 {
		t.Fatalf("eligible worktree failed to reap: %#v (%v)", result, err)
	}
	if _, err := os.Lstat(managed); !os.IsNotExist(err) {
		t.Fatalf("worktree remains: %v", err)
	}
	if got := git(repo, "worktree", "list", "--porcelain"); strings.Contains(got, "refs/heads/branch") {
		t.Fatalf("git metadata remains: %s", got)
	}
	if _, err := safety.RollbackJournal(ctx, req.DataDir, result.OperationID, tok); err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(filepath.Join(managed, "ignored-state"))
	if err != nil || string(contents) != "restore me" || !isDirLink(filepath.Join(managed, "shared")) || loadWorktreeSlots(managedRoot)["branch"] != 3 {
		t.Fatalf("restore result: %q %v", contents, err)
	}
	if got := git(managed, "status", "--porcelain"); got != "" {
		t.Fatalf("restored Git state is dirty: %s", got)
	}
	if _, err := ExecuteReapWorktrees(ctx, req, planToken); err == nil {
		t.Fatal("consumed plan accepted after restore")
	}
}

func hasReapBlocker(candidate ReapCandidate, code string) bool {
	for _, blocker := range candidate.Blockers {
		if blocker.Code == code {
			return true
		}
	}
	return false
}

func TestInspectAndSaveReapPlanBlockWhenPruneConflictExists(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	managedRoot := filepath.Join(root, "managed")
	managed := filepath.Join(managedRoot, "clean-wt")
	orphanStale := filepath.Join(root, "other-stale-wt")
	for _, dir := range []string{repo, managedRoot} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	git := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, string(out))
		}
		return strings.TrimSpace(string(out))
	}
	git(repo, "init", "-b", "main")
	git(repo, "config", "user.name", "Berth")
	git(repo, "config", "user.email", "berth@example.com")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("root"), 0o600); err != nil {
		t.Fatal(err)
	}
	git(repo, "add", "README.md")
	git(repo, "commit", "-m", "init")
	git(repo, "worktree", "add", "-b", "clean-branch", managed)
	git(repo, "worktree", "add", "-b", "stale-branch", orphanStale)
	if err := os.RemoveAll(orphanStale); err != nil {
		t.Fatal(err)
	}

	req := ReapRequest{
		DataDir:       filepath.Join(root, "data"),
		RepoDir:       repo,
		ManagedRoot:   managedRoot,
		DefaultBranch: "main",
		ScanProcesses: func(context.Context) ([]ProcSnapshot, error) { return nil, nil },
	}
	t.Setenv("BERTH_DATA_DIR", req.DataDir)

	inspected, err := InspectManagedWorktreeReap(context.Background(), req)
	if err != nil {
		t.Fatalf("InspectManagedWorktreeReap: %v", err)
	}
	if len(inspected.Candidates) != 1 || inspected.Candidates[0].Eligible || !hasReapBlocker(inspected.Candidates[0], "worktree_prune_conflict") {
		t.Fatalf("expected Eligible=false + worktree_prune_conflict blocker, got %+v", inspected.Candidates)
	}

	req.WorktreePaths = []string{managed}
	if _, plan, err := SaveReapPlan(context.Background(), req); safety.ExitCodeOf(err) != safety.ExitBlocked || len(plan.Candidates) != 1 || plan.Candidates[0].Eligible {
		t.Fatalf("SaveReapPlan must reject blocked prune conflict candidate, err=%v candidates=%+v", err, plan.Candidates)
	}
}
