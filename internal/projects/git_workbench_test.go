package projects

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func setupGitWorkbenchRepo(t *testing.T) (*Manager, string, string) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	trashDir := filepath.Join(t.TempDir(), "trash")
	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tel.Shutdown(context.Background()) })
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cfg.Close() })

	mgr := NewManager(dataDir, cfg, tel)
	repoDir := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) {
		t.Helper()
		if _, err := runGitOut(ctx, repoDir, 10*time.Second, args...); err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
	}
	run("init", "-b", "main")
	run("config", "user.name", "Berth Test")
	run("config", "user.email", "test@berth.local")
	run("config", "core.autocrlf", "false")
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", "app.txt")
	run("commit", "-m", "init")
	return mgr, dataDir, repoDir
}

func TestDiscardGitFilesBranchDeleteAndStashDropAreReversibleViaJournal(t *testing.T) {
	ctx := context.Background()
	mgr, dataDir, repoDir := setupGitWorkbenchRepo(t)
	tok := safety.ConfirmToken{Confirmed: true}

	// 1. DiscardGitFiles on unstaged modified + staged added + untracked files -> then rollback
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("modified-worktree\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "staged-new.txt"), []byte("staged-new\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.StageGitFiles(ctx, repoDir, []string{"staged-new.txt"}, tok); err != nil {
		t.Fatalf("StageGitFiles: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "untracked.txt"), []byte("temp-untracked\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"app.txt", "staged-new.txt", "untracked.txt"}, tok); err != nil {
		t.Fatalf("DiscardGitFiles: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(repoDir, "app.txt")); string(raw) != "v1\n" {
		t.Fatalf("expected app.txt reverted to v1, got %q", string(raw))
	}
	if _, err := os.Stat(filepath.Join(repoDir, "staged-new.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected staged-new.txt removed on discard, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(repoDir, "untracked.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected untracked.txt trashed on discard, err=%v", err)
	}

	journals, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 || len(journals[0].Steps) != 3 || journals[0].Steps[0].Kind != "git_discard_file" {
		t.Fatalf("expected 3 git_discard_file steps in journal, got %+v err=%v", journals, err)
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("RollbackJournal git_discard_files failed: %v", err)
	}
	if raw, err := os.ReadFile(filepath.Join(repoDir, "app.txt")); err != nil || string(raw) != "modified-worktree\n" {
		t.Fatalf("expected app.txt restored after rollback, got %q err=%v", string(raw), err)
	}
	if raw, err := os.ReadFile(filepath.Join(repoDir, "staged-new.txt")); err != nil || string(raw) != "staged-new\n" {
		t.Fatalf("expected staged-new.txt restored after rollback, got %q err=%v", string(raw), err)
	}
	if idxOut, _ := runGitOut(ctx, repoDir, 5*time.Second, "status", "--porcelain=v1"); !strings.Contains(idxOut, "A  staged-new.txt") {
		t.Fatalf("expected staged-new.txt re-staged in index after rollback, got status:\n%s", idxOut)
	}
	if raw, err := os.ReadFile(filepath.Join(repoDir, "untracked.txt")); err != nil || string(raw) != "temp-untracked\n" {
		t.Fatalf("expected untracked.txt restored after rollback, got %q err=%v", string(raw), err)
	}

	// Clean working tree before testing branch delete and stash drop
	if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"app.txt", "staged-new.txt", "untracked.txt"}, tok); err != nil {
		t.Fatalf("cleanup discard: %v", err)
	}

	// 2. DeleteGitBranch -> RollbackJournal restores exact commit SHA
	if err := mgr.CheckoutGitBranch(ctx, repoDir, "feat/demo", true, "", tok); err != nil {
		t.Fatalf("CheckoutGitBranch create: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("feat-v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.StageGitFiles(ctx, repoDir, []string{"app.txt"}, tok); err != nil {
		t.Fatal(err)
	}
	featSHA, err := mgr.CommitStaged(ctx, repoDir, "feat commit", false, tok)
	if err != nil {
		t.Fatalf("CommitStaged: %v", err)
	}
	if err := mgr.CheckoutGitBranch(ctx, repoDir, "main", false, "", tok); err != nil {
		t.Fatal(err)
	}
	if err := mgr.DeleteGitBranch(ctx, repoDir, "feat/demo", true, tok); err != nil {
		t.Fatalf("DeleteGitBranch: %v", err)
	}
	journals, _ = safety.ListJournals(dataDir, 10)
	if journals[0].Steps[0].Kind != "git_branch_delete" {
		t.Fatalf("expected git_branch_delete journal, got %+v", journals[0])
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("RollbackJournal git_branch_delete: %v", err)
	}
	restoredSHA, err := runGitOut(ctx, repoDir, 5*time.Second, "rev-parse", "--verify", "refs/heads/feat/demo")
	if err != nil || strings.TrimSpace(restoredSHA) != featSHA {
		t.Fatalf("expected feat/demo restored at %s, got %q err=%v", featSHA, restoredSHA, err)
	}

	// 3. ApplyGitStash(drop) -> RollbackJournal restores exact stash entry
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("stashed-change\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.StashGitChanges(ctx, repoDir, "wip backup", false, tok); err != nil {
		t.Fatalf("StashGitChanges: %v", err)
	}
	stashes, err := mgr.ListGitStashes(ctx, repoDir)
	if err != nil || len(stashes) != 1 {
		t.Fatalf("expected 1 stash before drop, got %+v err=%v", stashes, err)
	}
	if err := mgr.ApplyGitStash(ctx, repoDir, "stash@{0}", "drop", tok); err != nil {
		t.Fatalf("ApplyGitStash drop: %v", err)
	}
	afterDrop, _ := mgr.ListGitStashes(ctx, repoDir)
	if len(afterDrop) != 0 {
		t.Fatalf("expected 0 stashes after drop, got %+v", afterDrop)
	}
	journals, _ = safety.ListJournals(dataDir, 10)
	if journals[0].Steps[0].Kind != "git_stash_drop" {
		t.Fatalf("expected git_stash_drop journal, got %+v", journals[0])
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("RollbackJournal git_stash_drop: %v", err)
	}
	afterRB, _ := mgr.ListGitStashes(ctx, repoDir)
	if len(afterRB) != 1 {
		t.Fatalf("expected dropped stash restored after journal rollback, got %+v", afterRB)
	}
}

func TestDiscardGitFilesMultiStepRollbackAndIndexCompensation(t *testing.T) {
	ctx := context.Background()
	mgr, _, repoDir := setupGitWorkbenchRepo(t)
	tok := safety.ConfirmToken{Confirmed: true}

	// Step 1: modified tracked file app.txt. Step 2: staged added file staged-step2.txt.
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("step1-dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "staged-step2.txt"), []byte("step2-staged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.StageGitFiles(ctx, repoDir, []string{"staged-step2.txt"}, tok); err != nil {
		t.Fatalf("StageGitFiles: %v", err)
	}

	// Force MoveToTrash in step 2 to fail (trash sink points to a regular file).
	badTrashFile := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(badTrashFile, []byte("blocker"), 0o600); err != nil {
		t.Fatal(err)
	}
	safety.SetTestTrashSink(badTrashFile)

	err := mgr.DiscardGitFiles(ctx, repoDir, []string{"app.txt", "staged-step2.txt"}, tok)
	if err == nil {
		t.Fatalf("expected DiscardGitFiles to fail when step 2 MoveToTrash fails")
	}

	// Step 1 must have rolled back to its dirty worktree bytes.
	if raw, rErr := os.ReadFile(filepath.Join(repoDir, "app.txt")); rErr != nil || string(raw) != "step1-dirty\n" {
		t.Fatalf("expected step 1 app.txt rolled back to step1-dirty, got %q err=%v", string(raw), rErr)
	}
	// Step 2 must have compensated its index rm --cached and preserved the file on disk.
	if raw, rErr := os.ReadFile(filepath.Join(repoDir, "staged-step2.txt")); rErr != nil || string(raw) != "step2-staged\n" {
		t.Fatalf("expected step 2 staged-step2.txt preserved on disk, got %q err=%v", string(raw), rErr)
	}
	statusOut, err := runGitOut(ctx, repoDir, 5*time.Second, "status", "--porcelain=v1")
	if err != nil || !strings.Contains(statusOut, "A  staged-step2.txt") {
		t.Fatalf("expected step 2 index entry compensated back to 'A  staged-step2.txt', got status:\n%s (err=%v)", statusOut, err)
	}

	// Also verify TxStepFailHook failing on step 2 rolls back step 1 (including staged-added index restoration).
	safety.SetTestTrashSink(filepath.Join(t.TempDir(), "trash-ok"))
	if err := os.WriteFile(filepath.Join(repoDir, "staged-step1.txt"), []byte("step1-staged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.StageGitFiles(ctx, repoDir, []string{"staged-step1.txt"}, tok); err != nil {
		t.Fatal(err)
	}
	safety.SetTxStepFailHook(func(kind, target string) error {
		if kind == "git_discard_file" && target == "staged-step2.txt" {
			return safety.NewInvalidError("injected step 2 failure")
		}
		return nil
	})
	t.Cleanup(func() { safety.SetTxStepFailHook(nil) })

	if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"staged-step1.txt", "staged-step2.txt"}, tok); err == nil {
		t.Fatalf("expected DiscardGitFiles to fail on injected step 2 error")
	}
	safety.SetTxStepFailHook(nil)

	if raw, rErr := os.ReadFile(filepath.Join(repoDir, "staged-step1.txt")); rErr != nil || string(raw) != "step1-staged\n" {
		t.Fatalf("expected step 1 staged-step1.txt restored, got %q err=%v", string(raw), rErr)
	}
	statusOut, _ = runGitOut(ctx, repoDir, 5*time.Second, "status", "--porcelain=v1")
	if !strings.Contains(statusOut, "A  staged-step1.txt") || !strings.Contains(statusOut, "A  staged-step2.txt") {
		t.Fatalf("expected both staged files intact after step 2 failure rollback, got status:\n%s", statusOut)
	}
}

func TestDiscardGitFilesPostDiscardDivergenceBlocksRollback(t *testing.T) {
	ctx := context.Background()
	mgr, dataDir, repoDir := setupGitWorkbenchRepo(t)
	tok := safety.ConfirmToken{Confirmed: true}

	// 1. Discard tracked modification, then edit the tracked file after discard -> rollback must block and preserve edits.
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("discarded-v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"app.txt"}, tok); err != nil {
		t.Fatalf("DiscardGitFiles(app.txt): %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("new-user-work\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	journals, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 {
		t.Fatalf("ListJournals: %v", err)
	}
	if _, rbErr := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); rbErr == nil || !strings.Contains(rbErr.Error(), "已拦截回滚") {
		t.Fatalf("expected git_discard_diverged error on modified post-discard file, got %v", rbErr)
	}
	if raw, _ := os.ReadFile(filepath.Join(repoDir, "app.txt")); string(raw) != "new-user-work\n" {
		t.Fatalf("expected post-discard user edits preserved, got %q", string(raw))
	}

	// 2. Discard untracked file, then recreate it with new content -> rollback must block and preserve recreated file.
	if err := os.WriteFile(filepath.Join(repoDir, "fresh.txt"), []byte("old-untracked\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"fresh.txt"}, tok); err != nil {
		t.Fatalf("DiscardGitFiles(fresh.txt): %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "fresh.txt"), []byte("recreated-user-file\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	journals, _ = safety.ListJournals(dataDir, 10)
	if _, rbErr := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); rbErr == nil || !strings.Contains(rbErr.Error(), "已拦截回滚") {
		t.Fatalf("expected git_discard_diverged error on recreated post-discard file, got %v", rbErr)
	}
	if raw, _ := os.ReadFile(filepath.Join(repoDir, "fresh.txt")); string(raw) != "recreated-user-file\n" {
		t.Fatalf("expected recreated user file preserved, got %q", string(raw))
	}

	// 3. Multi-file payload in restoreDiscardedGitFiles: if file #2 diverged, file #1 must NOT be modified either.
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, repoDir, 5*time.Second, "checkout", "--", "app.txt"); err != nil {
		t.Fatal(err)
	}
	_, postSHA, postIdxSHA, postIdxMode, err := computeHeadDiscardExpectation(ctx, repoDir, "app.txt")
	if err != nil || postSHA == "" {
		t.Fatalf("computeHeadDiscardExpectation: err=%v sha=%q", err, postSHA)
	}
	payload := gitDiscardPayload{
		Dir: repoDir,
		Files: []gitDiscardRecord{
			{
				Path:            "app.txt",
				WorktreeExisted: true,
				WorktreeBase64:  "b3ZlcndyaXR0ZW4K",
				PostExists:      true,
				PostSHA256:      postSHA,
				PostIndexSHA:    postIdxSHA,
				PostIndexMode:   postIdxMode,
			},
			{
				Path:            "fresh.txt",
				WorktreeExisted: true,
				WorktreeBase64:  "b3ZlcndyaXR0ZW4K",
				PostExists:      false,
				PostIndexSHA:    "",
			},
		},
	}
	rbErr := restoreDiscardedGitFiles(ctx, payload)
	if safety.ExitCodeOf(rbErr) != safety.ExitBlocked {
		t.Fatalf("expected ExitBlocked (git_discard_diverged), got %v", rbErr)
	}
	if raw, _ := os.ReadFile(filepath.Join(repoDir, "app.txt")); string(raw) != "v1\n" {
		t.Fatalf("expected file #1 app.txt untouched when file #2 diverged, got %q", string(raw))
	}
}

func TestApplyGitStashDropRequiresMatchingSHAWhenProvided(t *testing.T) {
	ctx := context.Background()
	mgr, _, repoDir := setupGitWorkbenchRepo(t)
	tok := safety.ConfirmToken{Confirmed: true}

	// Create 2 stashes: stash@{1} = first, stash@{0} = second.
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("stash-one\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.StashGitChanges(ctx, repoDir, "stash-1", false, tok); err != nil {
		t.Fatalf("StashGitChanges 1: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("stash-two\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.StashGitChanges(ctx, repoDir, "stash-2", false, tok); err != nil {
		t.Fatalf("StashGitChanges 2: %v", err)
	}

	// UI reads stash@{1} SHA before a concurrent push shifts indices.
	oldSHAOut, err := runGitOut(ctx, repoDir, 5*time.Second, "rev-parse", "--verify", "stash@{1}")
	if err != nil {
		t.Fatalf("rev-parse stash@{1}: %v", err)
	}
	oldSHA := strings.TrimSpace(oldSHAOut)

	// Concurrent stash push shifts stash@{1} -> stash@{2}.
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("stash-three\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.StashGitChanges(ctx, repoDir, "stash-3", false, tok); err != nil {
		t.Fatalf("StashGitChanges 3: %v", err)
	}

	// Dropping stash@{1}@<oldSHA> must block with stash_changed and leave all 3 stashes intact.
	dropErr := mgr.ApplyGitStash(ctx, repoDir, "stash@{1}@"+oldSHA, "drop", tok)
	if safety.ExitCodeOf(dropErr) != safety.ExitBlocked || !strings.Contains(dropErr.Error(), "已变化") {
		t.Fatalf("expected ExitBlocked stash_changed, got %v", dropErr)
	}
	stashes, err := mgr.ListGitStashes(ctx, repoDir)
	if err != nil || len(stashes) != 3 {
		t.Fatalf("expected all 3 stashes preserved after blocked drop, got %+v err=%v", stashes, err)
	}

	// Dropping with the shifted index stash@{2}@<oldSHA> must succeed.
	if err := mgr.ApplyGitStash(ctx, repoDir, "stash@{2}@"+oldSHA, "drop", tok); err != nil {
		t.Fatalf("expected drop with matching SHA at stash@{2} to succeed, got %v", err)
	}
	stashes, _ = mgr.ListGitStashes(ctx, repoDir)
	if len(stashes) != 2 || stashes[0].Message != "stash-3" || stashes[1].Message != "stash-2" {
		t.Fatalf("unexpected remaining stashes: %+v", stashes)
	}
}

func TestDiscardGitFilesCRLFAndGitAttributesRollback(t *testing.T) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}

	t.Run("core.autocrlf=true", func(t *testing.T) {
		mgr, dataDir, repoDir := setupGitWorkbenchRepo(t)
		if _, err := runGitOut(ctx, repoDir, 5*time.Second, "config", "core.autocrlf", "true"); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("line1\r\nline2-dirty\r\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"app.txt"}, tok); err != nil {
			t.Fatalf("DiscardGitFiles(autocrlf=true): %v", err)
		}
		journals, err := safety.ListJournals(dataDir, 10)
		if err != nil || len(journals) == 0 {
			t.Fatalf("ListJournals: %v", err)
		}
		if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
			t.Fatalf("RollbackJournal after autocrlf discard failed: %v", err)
		}
		got, err := os.ReadFile(filepath.Join(repoDir, "app.txt"))
		if err != nil || string(got) != "line1\r\nline2-dirty\r\n" {
			t.Fatalf("expected CRLF dirty bytes restored, got %q err=%v", string(got), err)
		}
	})

	t.Run(".gitattributes eol=crlf", func(t *testing.T) {
		mgr, dataDir, repoDir := setupGitWorkbenchRepo(t)
		if err := os.WriteFile(filepath.Join(repoDir, ".gitattributes"), []byte("* text=auto eol=crlf\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(repoDir, "crlf.txt"), []byte("alpha\nbeta\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := runGitOut(ctx, repoDir, 5*time.Second, "add", ".gitattributes", "crlf.txt"); err != nil {
			t.Fatal(err)
		}
		if _, err := runGitOut(ctx, repoDir, 5*time.Second, "commit", "-m", "add gitattributes"); err != nil {
			t.Fatal(err)
		}

		// Modify tracked crlf.txt with worktree changes.
		if err := os.WriteFile(filepath.Join(repoDir, "crlf.txt"), []byte("alpha\r\nbeta\r\ngamma\r\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"crlf.txt"}, tok); err != nil {
			t.Fatalf("DiscardGitFiles(gitattributes): %v", err)
		}
		postDiscard, err := os.ReadFile(filepath.Join(repoDir, "crlf.txt"))
		if err != nil || string(postDiscard) != "alpha\r\nbeta\r\n" {
			t.Fatalf("expected checkout to materialize CRLF on disk, got %q err=%v", string(postDiscard), err)
		}
		journals, err := safety.ListJournals(dataDir, 10)
		if err != nil || len(journals) == 0 {
			t.Fatalf("ListJournals: %v", err)
		}
		if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
			t.Fatalf("RollbackJournal after .gitattributes eol=crlf discard failed: %v", err)
		}
		restored, err := os.ReadFile(filepath.Join(repoDir, "crlf.txt"))
		if err != nil || string(restored) != "alpha\r\nbeta\r\ngamma\r\n" {
			t.Fatalf("expected crlf.txt restored to dirty bytes, got %q err=%v", string(restored), err)
		}
	})
}

func TestDiscardGitFilesRejectsUnmergedConflictBeforeJournal(t *testing.T) {
	ctx := context.Background()
	mgr, dataDir, repoDir := setupGitWorkbenchRepo(t)
	tok := safety.ConfirmToken{Confirmed: true}

	if err := os.WriteFile(filepath.Join(repoDir, "conflict.txt"), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, repoDir, 5*time.Second, "add", "conflict.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, repoDir, 5*time.Second, "commit", "-m", "base conflict"); err != nil {
		t.Fatal(err)
	}

	if err := mgr.CheckoutGitBranch(ctx, repoDir, "side", true, "", tok); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "conflict.txt"), []byte("side-version\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, repoDir, 5*time.Second, "add", "conflict.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, repoDir, 5*time.Second, "commit", "-m", "side edit"); err != nil {
		t.Fatal(err)
	}

	if err := mgr.CheckoutGitBranch(ctx, repoDir, "main", false, "", tok); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "conflict.txt"), []byte("main-version\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, repoDir, 5*time.Second, "add", "conflict.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, repoDir, 5*time.Second, "commit", "-m", "main edit"); err != nil {
		t.Fatal(err)
	}

	// Trigger merge conflict (UU).
	if _, err := runGitOut(ctx, repoDir, 5*time.Second, "merge", "side"); err == nil {
		t.Fatal("expected merge conflict")
	}
	// Also modify app.txt so we verify multi-file DiscardGitFiles aborts before touching any file.
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("other-dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	conflictDiskBefore, _ := os.ReadFile(filepath.Join(repoDir, "conflict.txt"))
	lsBefore, err := runGitOut(ctx, repoDir, 5*time.Second, "ls-files", "-s", "--", "conflict.txt", "app.txt")
	if err != nil {
		t.Fatal(err)
	}
	journalsBefore, err := safety.ListJournals(dataDir, 20)
	if err != nil {
		t.Fatal(err)
	}

	discardErr := mgr.DiscardGitFiles(ctx, repoDir, []string{"app.txt", "conflict.txt"}, tok)
	if safety.ExitCodeOf(discardErr) != safety.ExitBlocked || !strings.Contains(discardErr.Error(), "冲突") {
		t.Fatalf("expected ExitBlocked git_conflict_unresolved, got %v", discardErr)
	}

	journalsAfter, err := safety.ListJournals(dataDir, 20)
	if err != nil || len(journalsAfter) != len(journalsBefore) {
		t.Fatalf("expected NO journal created when conflict rejected: before=%d after=%d err=%v", len(journalsBefore), len(journalsAfter), err)
	}
	lsAfter, _ := runGitOut(ctx, repoDir, 5*time.Second, "ls-files", "-s", "--", "conflict.txt", "app.txt")
	if lsAfter != lsBefore {
		t.Fatalf("expected index untouched after conflict rejection:\nbefore:\n%s\nafter:\n%s", lsBefore, lsAfter)
	}
	if raw, _ := os.ReadFile(filepath.Join(repoDir, "conflict.txt")); string(raw) != string(conflictDiskBefore) {
		t.Fatalf("expected conflict.txt untouched on disk")
	}
	if raw, _ := os.ReadFile(filepath.Join(repoDir, "app.txt")); string(raw) != "other-dirty\n" {
		t.Fatalf("expected app.txt untouched on disk, got %q", string(raw))
	}
}

func TestDiscardGitFilesRejectsTargetSymlinkAndCompensatesPostApplyFailure(t *testing.T) {
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}

	// 1. HEAD entry is a symlink (mode 120000); user replaces it with a staged regular file and calls DiscardGitFiles.
	// Must reject BEFORE checkout HEAD touches disk or index.
	mgr1, dataDir1, repoDir1 := setupGitWorkbenchRepo(t)
	blobSHAOut, err := runGitOut(ctx, repoDir1, 5*time.Second, "hash-object", "-w", "--stdin")
	_ = blobSHAOut
	// Write symlink target bytes into object database via temp file.
	symTargetFile := filepath.Join(t.TempDir(), "linktarget.txt")
	if err := os.WriteFile(symTargetFile, []byte("target.txt"), 0o644); err != nil {
		t.Fatal(err)
	}
	symSHAOut, err := runGitOut(ctx, repoDir1, 5*time.Second, "hash-object", "-w", symTargetFile)
	if err != nil {
		t.Fatalf("hash-object: %v", err)
	}
	symSHA := strings.TrimSpace(symSHAOut)
	if _, err := runGitOut(ctx, repoDir1, 5*time.Second, "update-index", "--add", "--cacheinfo", "120000,"+symSHA+",sym.link"); err != nil {
		t.Fatalf("update-index 120000: %v", err)
	}
	if _, err := runGitOut(ctx, repoDir1, 5*time.Second, "commit", "-m", "commit symlink entry in HEAD"); err != nil {
		t.Fatalf("commit symlink: %v", err)
	}

	// Simulate user replacing sym.link with a regular file and staging it.
	if err := os.Remove(filepath.Join(repoDir1, "sym.link")); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	const stagedRegularContent = "user-staged-regular-content\n"
	if err := os.WriteFile(filepath.Join(repoDir1, "sym.link"), []byte(stagedRegularContent), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, repoDir1, 5*time.Second, "add", "sym.link"); err != nil {
		t.Fatalf("git add sym.link: %v", err)
	}
	lsBefore, _ := runGitOut(ctx, repoDir1, 5*time.Second, "ls-files", "-s", "--", "sym.link")
	journalsBefore, _ := safety.ListJournals(dataDir1, 20)

	discardErr := mgr1.DiscardGitFiles(ctx, repoDir1, []string{"sym.link"}, tok)
	if discardErr == nil {
		t.Fatal("expected DiscardGitFiles to reject staged regular file whose HEAD target is a symlink")
	}
	if got, rErr := os.ReadFile(filepath.Join(repoDir1, "sym.link")); rErr != nil || string(got) != stagedRegularContent {
		t.Fatalf("expected regular file preserved untouched, got %q err=%v", string(got), rErr)
	}
	lsAfter, _ := runGitOut(ctx, repoDir1, 5*time.Second, "ls-files", "-s", "--", "sym.link")
	if lsAfter != lsBefore {
		t.Fatalf("expected index untouched after symlink target rejection:\nbefore:\n%s\nafter:\n%s", lsBefore, lsAfter)
	}
	journalsAfter, _ := safety.ListJournals(dataDir1, 20)
	if len(journalsAfter) != len(journalsBefore) {
		t.Fatalf("expected NO journal recorded on preflight symlink target rejection")
	}

	// 2. Post-switch failure during Apply triggers RollbackOnApplyErr and compensates both disk and index.
	mgr2, dataDir2, repoDir2 := setupGitWorkbenchRepo(t)
	if err := os.WriteFile(filepath.Join(repoDir2, "app.txt"), []byte("staged-user-work\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr2.StageGitFiles(ctx, repoDir2, []string{"app.txt"}, tok); err != nil {
		t.Fatal(err)
	}
	lsBeforeComp, _ := runGitOut(ctx, repoDir2, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	testGitDiscardAfterApplyHook = func(relPath string) error {
		if relPath == "app.txt" {
			return safety.NewInvalidError("injected post-switch read failure")
		}
		return nil
	}
	t.Cleanup(func() { testGitDiscardAfterApplyHook = nil })

	if err := mgr2.DiscardGitFiles(ctx, repoDir2, []string{"app.txt"}, tok); err == nil {
		t.Fatal("expected DiscardGitFiles to fail on injected post-switch hook")
	}
	if got, _ := os.ReadFile(filepath.Join(repoDir2, "app.txt")); string(got) != "staged-user-work\n" {
		t.Fatalf("expected compensation to restore staged-user-work on disk, got %q", string(got))
	}
	lsAfterComp, _ := runGitOut(ctx, repoDir2, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if lsAfterComp != lsBeforeComp {
		t.Fatalf("expected compensation to restore git index:\nbefore:\n%s\nafter:\n%s", lsBeforeComp, lsAfterComp)
	}
	j2, _ := safety.ListJournals(dataDir2, 10)
	if len(j2) == 0 || j2[0].Status != "rolled_back" {
		t.Fatalf("expected journal status rolled_back after compensation, got %+v", j2)
	}
}

func TestDiscardGitFilesRollbackResumesAfterIndexLockCleared(t *testing.T) {
	ctx := context.Background()
	mgr, dataDir, repoDir := setupGitWorkbenchRepo(t)
	tok := safety.ConfirmToken{Confirmed: true}

	// Stage a change on app.txt so discarding touches both worktree and index.
	const dirtyContent = "precious-staged-work\n"
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte(dirtyContent), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.StageGitFiles(ctx, repoDir, []string{"app.txt"}, tok); err != nil {
		t.Fatalf("StageGitFiles: %v", err)
	}
	expectedIdxBefore, err := runGitOut(ctx, repoDir, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if err != nil {
		t.Fatal(err)
	}

	if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"app.txt"}, tok); err != nil {
		t.Fatalf("DiscardGitFiles: %v", err)
	}
	journals, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 {
		t.Fatalf("ListJournals: %v", err)
	}
	opID := journals[0].OperationID

	// Simulate index.lock blocking the first rollback attempt AND even simulate disk already restored from an interrupted attempt.
	indexLockPath := filepath.Join(repoDir, ".git", "index.lock")
	if err := os.WriteFile(indexLockPath, []byte("locked"), 0o600); err != nil {
		t.Fatal(err)
	}
	jeFirst, firstErr := safety.RollbackJournal(ctx, dataDir, opID, tok)
	if firstErr == nil || jeFirst == nil || jeFirst.Status != "rollback_failed" {
		t.Fatalf("expected first rollback with index.lock to record rollback_failed, got entry=%+v err=%v", jeFirst, firstErr)
	}

	// Also verify resuming when disk was already restored to dirtyContent while index remained at HEAD!
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte(dirtyContent), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(indexLockPath); err != nil {
		t.Fatal(err)
	}

	jeRetry, retryErr := safety.RollbackJournal(ctx, dataDir, opID, tok)
	if retryErr != nil || jeRetry.Status != "rolled_back" || jeRetry.Undoable {
		t.Fatalf("expected retry rollback after removing index.lock to succeed, got entry=%+v err=%v", jeRetry, retryErr)
	}
	if got, _ := os.ReadFile(filepath.Join(repoDir, "app.txt")); string(got) != dirtyContent {
		t.Fatalf("expected disk restored to %q, got %q", dirtyContent, string(got))
	}
	actualIdxAfter, err := runGitOut(ctx, repoDir, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if err != nil || actualIdxAfter != expectedIdxBefore {
		t.Fatalf("expected index restored after retry:\nwant:\n%s\ngot:\n%s err=%v", expectedIdxBefore, actualIdxAfter, err)
	}
}

func TestDiscardGitFilesTimeoutCompensationAndFailedStepRetry(t *testing.T) {
	tok := safety.ConfirmToken{Confirmed: true}

	// 1. Caller ctx cancels/expires right after checkout mutates worktree+index -> Rollback must use detached 30s context to restore both.
	mgr1, dataDir1, repoDir1 := setupGitWorkbenchRepo(t)
	reqCtx, cancelReq := context.WithCancel(context.Background())
	if err := os.WriteFile(filepath.Join(repoDir1, "app.txt"), []byte("user-timeout-staged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr1.StageGitFiles(context.Background(), repoDir1, []string{"app.txt"}, tok); err != nil {
		t.Fatal(err)
	}
	wantIdx1, err := runGitOut(context.Background(), repoDir1, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if err != nil {
		t.Fatal(err)
	}
	testGitDiscardAfterApplyHook = func(relPath string) error {
		if relPath == "app.txt" {
			cancelReq()
			return context.DeadlineExceeded
		}
		return nil
	}
	t.Cleanup(func() { testGitDiscardAfterApplyHook = nil })

	if err := mgr1.DiscardGitFiles(reqCtx, repoDir1, []string{"app.txt"}, tok); err == nil {
		t.Fatal("expected DiscardGitFiles to fail when caller context expires")
	}
	testGitDiscardAfterApplyHook = nil

	if got, _ := os.ReadFile(filepath.Join(repoDir1, "app.txt")); string(got) != "user-timeout-staged\n" {
		t.Fatalf("expected detached compensation to restore disk after caller cancel, got %q", string(got))
	}
	gotIdx1, _ := runGitOut(context.Background(), repoDir1, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if gotIdx1 != wantIdx1 {
		t.Fatalf("expected detached compensation to restore index:\nwant:\n%s\ngot:\n%s", wantIdx1, gotIdx1)
	}
	j1, _ := safety.ListJournals(dataDir1, 10)
	if len(j1) == 0 || j1[0].Status != "rolled_back" || j1[0].Undoable {
		t.Fatalf("expected journal status rolled_back and Undoable=false, got %+v", j1)
	}

	// 2. Post-checkout failure while index.lock blocks compensation leaves status=rollback_failed AND Undoable=true;
	//    removing index.lock lets RollbackJournal retry the failed step and recover both index and worktree!
	mgr2, dataDir2, repoDir2 := setupGitWorkbenchRepo(t)
	if err := os.WriteFile(filepath.Join(repoDir2, "app.txt"), []byte("user-lock-staged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr2.StageGitFiles(context.Background(), repoDir2, []string{"app.txt"}, tok); err != nil {
		t.Fatal(err)
	}
	wantIdx2, err := runGitOut(context.Background(), repoDir2, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if err != nil {
		t.Fatal(err)
	}
	lockPath2 := filepath.Join(repoDir2, ".git", "index.lock")
	testGitDiscardAfterApplyHook = func(relPath string) error {
		if relPath == "app.txt" {
			_ = os.WriteFile(lockPath2, []byte("locked"), 0o600)
			return safety.NewInvalidError("injected post-switch error during index lock")
		}
		return nil
	}

	if err := mgr2.DiscardGitFiles(context.Background(), repoDir2, []string{"app.txt"}, tok); err == nil {
		t.Fatal("expected DiscardGitFiles to fail with rollback_failed when index.lock blocks compensation")
	}
	testGitDiscardAfterApplyHook = nil

	j2, _ := safety.ListJournals(dataDir2, 10)
	if len(j2) == 0 || j2[0].Status != "rollback_failed" || !j2[0].Undoable {
		t.Fatalf("expected failed step rollback_failed to stay Undoable=true, got %+v", j2)
	}
	if err := os.Remove(lockPath2); err != nil {
		t.Fatal(err)
	}
	jeRetry, retryErr := safety.RollbackJournal(context.Background(), dataDir2, j2[0].OperationID, tok)
	if retryErr != nil || jeRetry.Status != "rolled_back" || jeRetry.Undoable {
		t.Fatalf("expected RollbackJournal retry on failed step to succeed, got entry=%+v err=%v", jeRetry, retryErr)
	}
	if got, _ := os.ReadFile(filepath.Join(repoDir2, "app.txt")); string(got) != "user-lock-staged\n" {
		t.Fatalf("expected retried compensation to restore disk, got %q", string(got))
	}
	gotIdx2, _ := runGitOut(context.Background(), repoDir2, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if gotIdx2 != wantIdx2 {
		t.Fatalf("expected retried compensation to restore index:\nwant:\n%s\ngot:\n%s", wantIdx2, gotIdx2)
	}
}

func TestDiscardGitFilesExecuteBitOnlyRollback(t *testing.T) {
	// 1. OS permission comparison matrix guarantees POSIX execute-bit differences are never skipped on macOS/Linux.
	if sameWorktreePermForOS("darwin", 0o644, 0o755) {
		t.Fatal("expected darwin 0644 vs 0755 to differ")
	}
	if !sameWorktreePermForOS("darwin", 0o755, 0o755) {
		t.Fatal("expected darwin 0755 vs 0755 to match")
	}
	if sameWorktreePermForOS("linux", 0o644, 0o755) {
		t.Fatal("expected linux 0644 vs 0755 to differ")
	}

	ctx := context.Background()
	mgr, dataDir, repoDir := setupGitWorkbenchRepo(t)
	tok := safety.ConfirmToken{Confirmed: true}

	// 2. Stage execute-bit-only change (100644 -> 100755) with identical content -> Discard -> Rollback restores 100755!
	if _, err := runGitOut(ctx, repoDir, 5*time.Second, "update-index", "--chmod=+x", "app.txt"); err != nil {
		t.Fatalf("git update-index --chmod=+x: %v", err)
	}
	wantIdxBefore, err := runGitOut(ctx, repoDir, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if err != nil || !strings.HasPrefix(wantIdxBefore, "100755 ") {
		t.Fatalf("expected staged 100755 before discard, got %q err=%v", wantIdxBefore, err)
	}
	if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"app.txt"}, tok); err != nil {
		t.Fatalf("DiscardGitFiles(chmod+x): %v", err)
	}
	afterDiscardIdx, _ := runGitOut(ctx, repoDir, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if !strings.HasPrefix(afterDiscardIdx, "100644 ") {
		t.Fatalf("expected 100644 after discard, got %q", afterDiscardIdx)
	}
	journals, _ := safety.ListJournals(dataDir, 10)
	if len(journals) == 0 {
		t.Fatal("expected journal entry after discard")
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("RollbackJournal after chmod-only discard failed: %v", err)
	}
	restoredIdx, _ := runGitOut(ctx, repoDir, 5*time.Second, "ls-files", "-s", "--", "app.txt")
	if restoredIdx != wantIdxBefore {
		t.Fatalf("expected execute bit 100755 restored in index:\nwant:\n%s\ngot:\n%s", wantIdxBefore, restoredIdx)
	}

	// 3. On Unix/macOS, chmod-only worktree modification (content unchanged) also restores 0755 on disk!
	if runtime.GOOS != "windows" {
		scriptPath := filepath.Join(repoDir, "app.txt")
		if err := os.Chmod(scriptPath, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := mgr.DiscardGitFiles(ctx, repoDir, []string{"app.txt"}, tok); err != nil {
			t.Fatalf("DiscardGitFiles(worktree chmod): %v", err)
		}
		jUnix, _ := safety.ListJournals(dataDir, 10)
		if _, err := safety.RollbackJournal(ctx, dataDir, jUnix[0].OperationID, tok); err != nil {
			t.Fatalf("RollbackJournal(worktree chmod): %v", err)
		}
		info, stErr := os.Lstat(scriptPath)
		if stErr != nil || info.Mode().Perm() != 0o755 {
			t.Fatalf("expected 0o755 disk permission restored on unix, got %v err=%v", info.Mode().Perm(), stErr)
		}
	}
}
