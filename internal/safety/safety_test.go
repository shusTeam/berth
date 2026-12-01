package safety

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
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
