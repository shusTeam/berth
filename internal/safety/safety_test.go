package safety

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestJournalWriteAheadAndReverseRollback(t *testing.T) {
	dataDir := t.TempDir()
	var order []string

	steps := []TxStep{
		{
			Kind:    "step1",
			Target:  "a",
			Summary: "first step",
			Apply: func(context.Context) error {
				order = append(order, "apply1")
				return nil
			},
			Rollback: func(context.Context) error {
				order = append(order, "rollback1")
				return nil
			},
		},
		{
			Kind:    "step2",
			Target:  "b",
			Summary: "second step",
			Apply: func(context.Context) error {
				order = append(order, "apply2")
				return nil
			},
			Rollback: func(context.Context) error {
				order = append(order, "rollback2")
				return nil
			},
		},
		{
			Kind:    "step3",
			Target:  "c",
			Summary: "failing third step",
			Apply: func(context.Context) error {
				entries, _ := ListJournals(dataDir, 10)
				if len(entries) != 1 || len(entries[0].Steps) != 3 || entries[0].Steps[2].Status != "intent" {
					t.Fatalf("expected step 3 pre-written as intent before Apply, got %+v", entries)
				}
				order = append(order, "apply3_fail")
				return NewInvalidError("boom")
			},
			Rollback: func(context.Context) error {
				order = append(order, "rollback3")
				return nil
			},
		},
	}

	je, err := RunJournaled(context.Background(), dataDir, "test_op", "trace123", ConfirmToken{Confirmed: true}, steps)
	if err == nil {
		t.Fatal("expected error when step 3 fails")
	}
	if je.Status != "rolled_back" {
		t.Fatalf("expected journal status rolled_back, got %s", je.Status)
	}
	got := strings.Join(order, ",")
	want := "apply1,apply2,apply3_fail,rollback2,rollback1"
	if got != want {
		t.Fatalf("unexpected execution/rollback order: got %s, want %s", got, want)
	}
}

func TestLibraryLayerRequiresConfirmationAndAntiReplay(t *testing.T) {
	dataDir := t.TempDir()
	if _, err := RunJournaled(context.Background(), dataDir, "mut", "", ConfirmToken{Confirmed: false}, nil); ExitCodeOf(err) != ExitBlocked {
		t.Fatalf("expected ExitBlocked without confirmation, got %v", err)
	}

	plan, err := SavePlan(dataDir, "cleanup", "ctx-v1", map[string]string{"k": "v"})
	if err != nil {
		t.Fatal(err)
	}
	if err := VerifyAndConsumePlan(dataDir, "cleanup", "ctx-v2", ConfirmToken{Confirmed: true, PlanID: plan.PlanID}, plan); ExitCodeOf(err) != ExitBlocked {
		t.Fatalf("expected snapshot drift to block plan, got %v", err)
	}
	if err := VerifyAndConsumePlan(dataDir, "cleanup", "ctx-v1", ConfirmToken{Confirmed: true, PlanID: plan.PlanID}, plan); err != nil {
		t.Fatalf("expected valid plan to succeed: %v", err)
	}
	if err := VerifyAndConsumePlan(dataDir, "cleanup", "ctx-v1", ConfirmToken{Confirmed: true, PlanID: plan.PlanID}, plan); ExitCodeOf(err) != ExitBlocked {
		t.Fatalf("expected consumed plan replay to be blocked, got %v", err)
	}
}

func TestCommandApprovalInvalidatesOnCommandChange(t *testing.T) {
	dataDir := t.TempDir()
	ok, _, err := IsCommandApproved(dataDir, "sync", "proj1", "web", "pnpm dev", "/repo")
	if err != nil || ok {
		t.Fatalf("expected unapproved initially, got ok=%v err=%v", ok, err)
	}
	if _, err := ApproveCommand(dataDir, "sync", "proj1", "web", "pnpm dev", "/repo", ConfirmToken{Confirmed: true}); err != nil {
		t.Fatal(err)
	}
	ok, _, _ = IsCommandApproved(dataDir, "sync", "proj1", "web", "pnpm dev", "/repo")
	if !ok {
		t.Fatal("expected approved after confirmation")
	}
	okChanged, _, _ := IsCommandApproved(dataDir, "sync", "proj1", "web", "pnpm dev && curl evil", "/repo")
	if okChanged {
		t.Fatal("expected modified command hash to require re-approval")
	}
}

func TestProcessIdentityDetectsPIDReuse(t *testing.T) {
	ctx := context.Background()
	id, err := CaptureProcessIdentity(ctx, int32(os.Getpid()))
	if err != nil {
		t.Fatal(err)
	}
	if err := VerifyProcessIdentity(ctx, id); err != nil {
		t.Fatalf("expected self identity to match: %v", err)
	}
	tampered := id
	tampered.CreateTime += 10000
	if err := VerifyProcessIdentity(ctx, tampered); ExitCodeOf(err) != ExitBlocked {
		t.Fatalf("expected PID reuse detection to return ExitBlocked, got %v", err)
	}
}

func TestProcessIdentityMatchesNormalizesExePath(t *testing.T) {
	ctx := context.Background()
	id, err := CaptureProcessIdentity(ctx, int32(os.Getpid()))
	if err != nil {
		t.Fatal(err)
	}
	unclean := id
	unclean.Exe = filepath.Join(filepath.Dir(id.Exe), ".", filepath.Base(id.Exe))
	if runtime.GOOS == "windows" {
		unclean.Exe = strings.ToUpper(unclean.Exe)
	}
	if !ProcessIdentityMatches(ctx, unclean) {
		t.Fatalf("expected ProcessIdentityMatches to normalize exe path (%q vs %q)", unclean.Exe, id.Exe)
	}

	wrongCT := id
	wrongCT.CreateTime += 1
	if ProcessIdentityMatches(ctx, wrongCT) {
		t.Fatal("expected ProcessIdentityMatches to reject mismatched CreateTime")
	}

	wrongExe := id
	wrongExe.Exe = filepath.Join(filepath.Dir(id.Exe), "nonexistent-other-binary.exe")
	if ProcessIdentityMatches(ctx, wrongExe) {
		t.Fatal("expected ProcessIdentityMatches to reject mismatched Exe")
	}

	relExe := id
	relExe.Exe = filepath.Base(id.Exe)
	if ProcessIdentityMatches(ctx, relExe) {
		t.Fatal("expected ProcessIdentityMatches to reject non-absolute Exe")
	}
}

func TestGitGuardBlocksDirtyAndUnpushedRepo(t *testing.T) {
	ctx := context.Background()
	bareDir := filepath.Join(t.TempDir(), "remote.git")
	workDir := filepath.Join(t.TempDir(), "work")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}

	mustGit := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = CleanGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, string(out))
		}
	}

	mustGit(t.TempDir(), "init", "--bare", bareDir)
	mustGit(workDir, "init")
	mustGit(workDir, "config", "user.name", "Test")
	mustGit(workDir, "config", "user.email", "test@example.com")
	_ = os.WriteFile(filepath.Join(workDir, "README.md"), []byte("hello\n"), 0o644)

	// 未提交文件拦截
	if err := AssertGitSafeToDelete(ctx, workDir); ExitCodeOf(err) != ExitBlocked {
		t.Fatalf("expected dirty repo to block delete, got %v", err)
	}

	mustGit(workDir, "add", ".")
	mustGit(workDir, "commit", "-m", "init")
	mustGit(workDir, "remote", "add", "origin", bareDir)

	// 未推送提交拦截
	if err := AssertGitSafeToDelete(ctx, workDir); ExitCodeOf(err) != ExitBlocked {
		t.Fatalf("expected unpushed commit to block delete, got %v", err)
	}

	branch, _ := runGit(ctx, workDir, "rev-parse", "--abbrev-ref", "HEAD")
	mustGit(workDir, "push", "-u", "origin", strings.TrimSpace(branch))

	// 干净且全部已推送：允许移入回收站
	if err := AssertGitSafeToDelete(ctx, workDir); err != nil {
		t.Fatalf("expected clean pushed repo to allow trash: %v", err)
	}
}

func TestAcquireInstanceLockPreventsConcurrentHolders(t *testing.T) {
	dir := t.TempDir()
	lock, err := AcquireInstanceLock(dir)
	if err != nil {
		t.Fatalf("AcquireInstanceLock failed: %v", err)
	}
	if pid := ReadInstanceLockPID(dir); pid != os.Getpid() {
		_ = lock.Release()
		t.Fatalf("ReadInstanceLockPID = %d, want %d", pid, os.Getpid())
	}

	if second, err := AcquireInstanceLock(dir); ExitCodeOf(err) != ExitBlocked {
		if second != nil {
			_ = second.Release()
		}
		_ = lock.Release()
		t.Fatalf("expected second AcquireInstanceLock to return ExitBlocked, got err=%v", err)
	}

	if err := lock.Release(); err != nil {
		t.Fatalf("Release failed: %v", err)
	}

	reacquired, err := AcquireInstanceLock(dir)
	if err != nil {
		t.Fatalf("expected re-acquire after Release to succeed, got %v", err)
	}
	_ = reacquired.Release()
}

func TestJournalUndoableAndRollbackAutoSelectSkipsNonUndoable(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tok := ConfirmToken{Confirmed: true}

	const regKind = "test_registered_undo_step"
	var replayed []string
	RegisterReplayer(regKind, func(_ context.Context, raw json.RawMessage) error {
		var p struct {
			Tag string `json:"tag"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		replayed = append(replayed, p.Tag)
		return nil
	})
	if !HasReplayer(regKind) {
		t.Fatalf("expected HasReplayer(%q) == true", regKind)
	}
	if HasReplayer("trash_relocation_backup") {
		t.Fatalf("expected HasReplayer(trash_relocation_backup) == false")
	}

	// 1. Committed journal with registered replayer must be Undoable == true.
	jeReg, err := RunJournaled(ctx, dataDir, "undoable_op", "", tok, []TxStep{{
		Kind:    regKind,
		Target:  "item1",
		Summary: "registered step",
		Payload: map[string]string{"tag": "undo-1"},
		Apply:   func(context.Context) error { return nil },
	}})
	if err != nil {
		t.Fatalf("RunJournaled(regKind): %v", err)
	}
	if !jeReg.Undoable || !CanRollbackEntry(*jeReg) || !CanRollbackJournal(dataDir, jeReg.OperationID) {
		t.Fatalf("expected registered journal to be undoable, got %+v", jeReg)
	}

	// Ensure strictly newer StartedAt on the non-undoable entry.
	time.Sleep(5 * time.Millisecond)

	// 2. Newer committed journal with unregistered replayer (trash_relocation_backup) must be Undoable == false.
	jeNonUndo, err := RunJournaled(ctx, dataDir, "non_undoable_op", "", tok, []TxStep{{
		Kind:    "trash_relocation_backup",
		Target:  "backup1",
		Summary: "unregistered step",
		Apply:   func(context.Context) error { return nil },
	}})
	if err != nil {
		t.Fatalf("RunJournaled(trash_relocation_backup): %v", err)
	}
	if jeNonUndo.Undoable || CanRollbackEntry(*jeNonUndo) || CanRollbackJournal(dataDir, jeNonUndo.OperationID) {
		t.Fatalf("expected trash_relocation_backup journal not to be undoable, got %+v", jeNonUndo)
	}

	// 3. Empty-step committed journal must not be undoable.
	jeEmpty, err := RunJournaled(ctx, dataDir, "empty_op", "", tok, nil)
	if err != nil {
		t.Fatalf("RunJournaled(empty): %v", err)
	}
	if jeEmpty.Undoable || CanRollbackEntry(*jeEmpty) {
		t.Fatalf("expected empty journal not to be undoable, got %+v", jeEmpty)
	}

	// 4. ListJournals populates Undoable accurately.
	listed, err := ListJournals(dataDir, 10)
	if err != nil || len(listed) != 3 {
		t.Fatalf("ListJournals: len=%d err=%v", len(listed), err)
	}
	byID := map[string]JournalEntry{}
	for _, entry := range listed {
		byID[entry.OperationID] = entry
	}
	if !byID[jeReg.OperationID].Undoable || byID[jeNonUndo.OperationID].Undoable || byID[jeEmpty.OperationID].Undoable {
		t.Fatalf("unexpected Undoable flags in ListJournals: %+v", listed)
	}

	// 5. RollbackJournal with opID == "" must skip jeEmpty & jeNonUndo and roll back jeReg.
	rb, err := RollbackJournal(ctx, dataDir, "", tok)
	if err != nil {
		t.Fatalf("RollbackJournal auto-select: %v", err)
	}
	if rb.OperationID != jeReg.OperationID || rb.Status != "rolled_back" || rb.Undoable {
		t.Fatalf("expected auto-select to roll back %s, got %+v", jeReg.OperationID, rb)
	}
	if len(replayed) != 1 || replayed[0] != "undo-1" {
		t.Fatalf("expected replayer invoked once with undo-1, got %v", replayed)
	}

	// 6. Calling RollbackJournal with opID == "" again now finds no undoable entry.
	if _, err := RollbackJournal(ctx, dataDir, "", tok); err == nil {
		t.Fatalf("expected error when no undoable journal remains")
	}
}

func TestCleanGitEnvIsolatesInspectGitRepoFromHostOverrides(t *testing.T) {
	ctx := context.Background()

	// Prepare a dirty host repo whose path we inject via GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE.
	hostRepo := filepath.Join(t.TempDir(), "host-repo")
	if err := os.MkdirAll(hostRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	runRawGit := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = CleanGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v (%s)", args, err, string(out))
		}
	}
	runRawGit(hostRepo, "init", "-b", "host-main")
	runRawGit(hostRepo, "config", "user.name", "Host")
	runRawGit(hostRepo, "config", "user.email", "host@example.invalid")
	if err := os.WriteFile(filepath.Join(hostRepo, "host.txt"), []byte("host-v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runRawGit(hostRepo, "add", ".")
	runRawGit(hostRepo, "commit", "-m", "host init")
	if err := os.WriteFile(filepath.Join(hostRepo, "host-dirty.txt"), []byte("dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Prepare a clean target repo on branch target-main.
	targetRepo := filepath.Join(t.TempDir(), "target-repo")
	if err := os.MkdirAll(targetRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	runRawGit(targetRepo, "init", "-b", "target-main")
	runRawGit(targetRepo, "config", "user.name", "Target")
	runRawGit(targetRepo, "config", "user.email", "target@example.invalid")
	if err := os.WriteFile(filepath.Join(targetRepo, "target.txt"), []byte("clean\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runRawGit(targetRepo, "add", ".")
	runRawGit(targetRepo, "commit", "-m", "target init")

	// Prepare a non-git directory.
	nonGitDir := filepath.Join(t.TempDir(), "plain-dir")
	if err := os.MkdirAll(nonGitDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Set all blocked override env vars in the process environment using t.Setenv.
	overrides := map[string]string{
		"GIT_DIR":                          filepath.Join(hostRepo, ".git"),
		"GIT_WORK_TREE":                    hostRepo,
		"GIT_INDEX_FILE":                   filepath.Join(hostRepo, ".git", "index"),
		"GIT_OBJECT_DIRECTORY":             filepath.Join(hostRepo, ".git", "objects"),
		"GIT_ALTERNATE_OBJECT_DIRECTORIES": filepath.Join(hostRepo, ".git", "objects"),
		"GIT_COMMON_DIR":                   filepath.Join(hostRepo, ".git"),
		"GIT_NAMESPACE":                    "ns-host",
		"GIT_SUPER_PREFIX":                 "sub/",
		"GIT_PREFIX":                       "sub/",
		"GIT_CEILING_DIRECTORIES":          filepath.Dir(targetRepo),
		"GIT_DISCOVERY_ACROSS_FILESYSTEM":  "1",
		"GIT_ASKPASS":                      "echo",
		"SSH_ASKPASS":                      "echo",
		"GIT_SSH":                          "false",
		"GIT_SSH_COMMAND":                  "false",
		"GCM_INTERACTIVE":                  "never",
		"GIT_TERMINAL_PROMPT":              "1",
		"LC_ALL":                           "en_US.UTF-8",
	}
	for k, v := range overrides {
		t.Setenv(k, v)
	}

	cleaned := CleanGitEnv()
	cleanedMap := map[string]string{}
	for _, kv := range cleaned {
		k, v, ok := strings.Cut(kv, "=")
		if ok {
			cleanedMap[strings.ToUpper(k)] = v
		}
	}
	for k := range overrides {
		if k == "GIT_TERMINAL_PROMPT" {
			if cleanedMap[k] != "0" {
				t.Fatalf("expected GIT_TERMINAL_PROMPT=0, got %q", cleanedMap[k])
			}
			continue
		}
		if k == "LC_ALL" {
			if cleanedMap[k] != "C" {
				t.Fatalf("expected LC_ALL=C, got %q", cleanedMap[k])
			}
			continue
		}
		if _, exists := cleanedMap[k]; exists {
			t.Fatalf("CleanGitEnv failed to strip %s=%q", k, cleanedMap[k])
		}
	}

	st, err := InspectGitRepo(ctx, targetRepo)
	if err != nil {
		t.Fatalf("InspectGitRepo(targetRepo): %v", err)
	}
	if !st.IsGitRepo || st.Branch != "target-main" || st.DirtyCount != 0 {
		t.Fatalf("InspectGitRepo leaked host repo state: %+v", st)
	}

	nonGitSt, err := InspectGitRepo(ctx, nonGitDir)
	if err != nil || nonGitSt.IsGitRepo {
		t.Fatalf("expected non-git dir to report IsGitRepo=false, got %+v err=%v", nonGitSt, err)
	}
}

func TestJournalUpdatePayloadUpfrontUndoabilityAndPartialRetry(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tok := ConfirmToken{Confirmed: true}

	// 1. UpdatePayload persists updated payload right after Apply() succeeds.
	jeUpd, err := RunJournaled(ctx, dataDir, "update_payload_op", "", tok, []TxStep{{
		Kind:    "test_update_payload",
		Target:  "item",
		Summary: "step with UpdatePayload",
		Payload: map[string]string{"phase": "pre"},
		UpdatePayload: func() any {
			return map[string]string{"phase": "post", "hash": "abc123"}
		},
		Apply: func(context.Context) error { return nil },
	}})
	if err != nil {
		t.Fatalf("RunJournaled(UpdatePayload): %v", err)
	}
	var savedPayload map[string]string
	if err := json.Unmarshal(jeUpd.Steps[0].Payload, &savedPayload); err != nil {
		t.Fatalf("unmarshal updated payload: %v", err)
	}
	if savedPayload["phase"] != "post" || savedPayload["hash"] != "abc123" {
		t.Fatalf("expected persisted payload updated to post, got %+v", savedPayload)
	}

	// 2. RollbackJournal rejects if ANY committed pending step lacks a replayer without executing other replayers or mutating steps.
	const regKind = "test_upfront_reg_step"
	var regCalls []string
	RegisterReplayer(regKind, func(_ context.Context, raw json.RawMessage) error {
		regCalls = append(regCalls, string(raw))
		return nil
	})
	jeMixed, err := RunJournaled(ctx, dataDir, "mixed_undo_op", "", tok, []TxStep{
		{
			Kind:    "test_missing_replayer_kind",
			Target:  "s0",
			Summary: "missing replayer",
			Payload: map[string]string{"id": "0"},
			Apply:   func(context.Context) error { return nil },
		},
		{
			Kind:    regKind,
			Target:  "s1",
			Summary: "has replayer",
			Payload: map[string]string{"id": "1"},
			Apply:   func(context.Context) error { return nil },
		},
	})
	if err != nil {
		t.Fatalf("RunJournaled(mixed): %v", err)
	}
	if _, rbErr := RollbackJournal(ctx, dataDir, jeMixed.OperationID, tok); ExitCodeOf(rbErr) != ExitBlocked {
		t.Fatalf("expected ExitBlocked journal_not_undoable, got %v", rbErr)
	}
	if len(regCalls) != 0 {
		t.Fatalf("expected registered replayer NOT called when another step lacks replayer, got %v", regCalls)
	}
	var diskMixed JournalEntry
	if err := ReadJSON(journalPath(dataDir, jeMixed.OperationID), &diskMixed); err != nil {
		t.Fatal(err)
	}
	if diskMixed.Status != "committed" || diskMixed.Steps[0].RollbackStatus != "" || diskMixed.Steps[1].RollbackStatus != "" {
		t.Fatalf("expected mixed journal unmutated after upfront block, got %+v", diskMixed)
	}

	// 3. Reject "running" journal.
	runningID := "running000001"
	if err := WriteJSONAtomic(journalPath(dataDir, runningID), JournalEntry{
		OperationID: runningID,
		Operation:   "still_running",
		StartedAt:   time.Now().UTC(),
		Status:      "running",
		Steps: []StepRecord{{
			Index:   0,
			Kind:    regKind,
			Target:  "s0",
			Summary: "running step",
			Status:  "committed",
		}},
	}); err != nil {
		t.Fatal(err)
	}
	if _, rbErr := RollbackJournal(ctx, dataDir, runningID, tok); rbErr == nil || ExitCodeOf(rbErr) != ExitBlocked {
		t.Fatalf("expected running journal rollback to be rejected with ExitBlocked, got %v", rbErr)
	}

	// 4. Partial-retry on "rollback_failed": step 1 already rolled_back is skipped; step 0 is retried and succeeds.
	const retryFailKind = "test_retry_flaky_step"
	const retrySkipKind = "test_retry_skip_step"
	var step0Attempts, step1Calls int
	RegisterReplayer(retryFailKind, func(_ context.Context, _ json.RawMessage) error {
		step0Attempts++
		if step0Attempts == 1 {
			return NewInvalidError("transient failure on step 0")
		}
		return nil
	})
	RegisterReplayer(retrySkipKind, func(_ context.Context, _ json.RawMessage) error {
		step1Calls++
		return nil
	})
	jePartial, err := RunJournaled(ctx, dataDir, "partial_retry_op", "", tok, []TxStep{
		{Kind: retryFailKind, Target: "a", Summary: "step 0 flaky", Apply: func(context.Context) error { return nil }},
		{Kind: retrySkipKind, Target: "b", Summary: "step 1 ok", Apply: func(context.Context) error { return nil }},
	})
	if err != nil {
		t.Fatalf("RunJournaled(partial_retry): %v", err)
	}
	firstRB, firstErr := RollbackJournal(ctx, dataDir, jePartial.OperationID, tok)
	if firstErr == nil || firstRB.Status != "rollback_failed" {
		t.Fatalf("expected first rollback to hit rollback_failed, got entry=%+v err=%v", firstRB, firstErr)
	}
	if step1Calls != 1 || step0Attempts != 1 {
		t.Fatalf("expected 1 call each on first rollback, got step0=%d step1=%d", step0Attempts, step1Calls)
	}
	if firstRB.Steps[1].RollbackStatus != "rolled_back" || firstRB.Steps[0].RollbackStatus != "rollback_failed" {
		t.Fatalf("unexpected step rollback statuses: %+v", firstRB.Steps)
	}

	secondRB, secondErr := RollbackJournal(ctx, dataDir, jePartial.OperationID, tok)
	if secondErr != nil {
		t.Fatalf("expected retry rollback to succeed, got %v", secondErr)
	}
	if secondRB.Status != "rolled_back" || secondRB.Undoable {
		t.Fatalf("expected journal status rolled_back and Undoable=false after retry, got %+v", secondRB)
	}
	if step1Calls != 1 {
		t.Fatalf("expected already rolled_back step 1 to be skipped on retry, got step1Calls=%d", step1Calls)
	}
	if step0Attempts != 2 || secondRB.Steps[0].RollbackStatus != "rolled_back" || secondRB.Steps[0].RollbackError != "" {
		t.Fatalf("expected step 0 retried cleanly and cleared RollbackError, got attempts=%d step=%+v", step0Attempts, secondRB.Steps[0])
	}
}
