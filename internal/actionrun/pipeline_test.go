package actionrun

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

// TestPipelineHelperProcess acts as a cross-platform native executable step for pipeline tests.
func TestPipelineHelperProcess(t *testing.T) {
	if os.Getenv("BERTH_PIPELINE_HELPER") != "1" {
		return
	}
	args := os.Args
	sep := -1
	for i, a := range args {
		if a == "--" {
			sep = i
			break
		}
	}
	if sep < 0 || sep+1 >= len(args) {
		os.Exit(2)
	}
	sub := args[sep+1:]
	switch sub[0] {
	case "touch-append":
		// Args: touch-append <file> <line>
		f, err := os.OpenFile(sub[1], os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		_, _ = fmt.Fprintln(f, sub[2])
		_ = f.Close()
		fmt.Println("step-ok:", sub[2])
		os.Exit(0)
	case "require-file":
		// Args: require-file <file>
		if _, err := os.Stat(sub[1]); err != nil {
			fmt.Fprintln(os.Stderr, "FAIL: missing required gate file", sub[1])
			os.Exit(1)
		}
		fmt.Println("step-verified:", sub[1])
		os.Exit(0)
	default:
		fmt.Fprintln(os.Stderr, "unknown helper subcommand:", sub[0])
		os.Exit(2)
	}
}

func TestExpandStepArgsRejectsInvalidChoices(t *testing.T) {
	action := config.ProjectAction{
		Parameters: map[string]config.ActionParameter{
			"env": {
				Choices: []string{"pre", "prod"},
				Default: "pre",
			},
			"tag": {
				Choices: []string{"v1", "v2"},
			},
		},
	}

	// Valid explicit value
	got, err := expandStepArgs(action, []string{"--env", "{{env}}", "--tag={{tag}}"}, map[string]string{"env": "prod", "tag": "v2"})
	if err != nil {
		t.Fatalf("expected valid choices to succeed, got %v", err)
	}
	if len(got) != 3 || got[1] != "prod" || got[2] != "--tag=v2" {
		t.Fatalf("unexpected expanded args: %v", got)
	}

	// Rejects value outside Choices whitelist
	if _, err := expandStepArgs(action, []string{"--env", "{{env}}"}, map[string]string{"env": "staging"}); err == nil {
		t.Fatal("expected value outside Choices to be rejected")
	}

	// Rejects shell injection attempt outside Choices whitelist
	if _, err := expandStepArgs(action, []string{"--env={{env}}"}, map[string]string{"env": "pre;whoami"}); err == nil {
		t.Fatal("expected injected value outside Choices to be rejected")
	}

	// Rejects unknown parameter key
	if _, err := expandStepArgs(action, []string{"--env", "{{env}}"}, map[string]string{"evil": "1"}); err == nil {
		t.Fatal("expected unknown parameter to be rejected")
	}

	// Rejects undeclared placeholder in template
	if _, err := expandStepArgs(action, []string{"--x", "{{missing}}"}, map[string]string{"env": "pre"}); err == nil {
		t.Fatal("expected undeclared placeholder to be rejected")
	}
}

func initCleanGitRepo(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	for _, args := range [][]string{
		{"init", "-q"},
		{"-c", "user.name=Tester", "-c", "user.email=tester@example.invalid", "commit", "--allow-empty", "-qm", "initial"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		cmd.Env = safety.CleanGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %s (%v)", args, string(out), err)
		}
	}
	return root
}

func waitRunDone(t *testing.T, mgr *Manager, id string) Run {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		r, err := mgr.Get(id)
		if err != nil {
			t.Fatalf("mgr.Get(%s): %v", id, err)
		}
		if r.Status != "running" {
			return r
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for run %s", id)
	return Run{}
}

func TestPipelineResumeGuardAndValidSkip(t *testing.T) {
	t.Setenv("BERTH_PIPELINE_HELPER", "1")
	helperExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	store, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	tok := safety.ConfirmToken{Confirmed: true}
	repoA := initCleanGitRepo(t)
	repoB := initCleanGitRepo(t)

	for _, p := range []struct{ id, dir string }{{"proj-a", repoA}, {"proj-b", repoB}} {
		projTOML := fmt.Sprintf("schema = 1\nid = %q\nname = %q\nlocal_path = %q\n", p.id, p.id, p.dir)
		if _, _, err := store.ImportProject(ctx, config.LayerManaged, []byte(projTOML), tok); err != nil {
			t.Fatal(err)
		}
	}

	// Marker files outside git repo so creating them does not dirty worktree
	scratch := t.TempDir()
	step1Log := filepath.Join(scratch, "step1.log")
	step2Gate := filepath.Join(scratch, "step2.ready")

	actionTOML := fmt.Sprintf(`schema = 1
title = "多步发布流水线"
category = "release"
gates = ["clean_worktree"]

[parameters.env]
choices = ["pre", "prod"]
default = "pre"

[[steps]]
id = "build"
title = "构建产物"
kind = "command"
program = %q
args = ["-test.run=^TestPipelineHelperProcess$", "--", "touch-append", %q, "{{env}}"]
skip_if_unchanged = true

[[steps]]
id = "deploy"
title = "部署校验"
kind = "verify"
program = %q
args = ["-test.run=^TestPipelineHelperProcess$", "--", "require-file", %q]
skip_if_unchanged = false
`, helperExe, step1Log, helperExe, step2Gate)

	for _, id := range []string{"proj-a", "proj-b"} {
		if _, err := store.ImportProjectExtension(ctx, id, "action", "ship", []byte(actionTOML), false, tok); err != nil {
			t.Fatalf("import action for %s: %v", id, err)
		}
	}

	mgr := New(dataDir, store, tel)
	defer mgr.Close()

	// 1. Forged / nonexistent ResumeFrom must be rejected immediately and never bypass release gates or confirm.
	if _, err := mgr.Start(ctx, Request{
		ProjectID:  "proj-a",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "pre"},
		ResumeFrom: "0123456789abcdef01234567",
		Confirm:    tok,
	}); err == nil {
		t.Fatal("expected nonexistent ResumeFrom to be rejected")
	}

	if _, err := mgr.Start(ctx, Request{
		ProjectID:  "proj-a",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "pre"},
		ResumeFrom: "not-a-valid-id",
		Confirm:    tok,
	}); err == nil {
		t.Fatal("expected malformed ResumeFrom to be rejected")
	}

	// 2. Invalid parameter choice must be rejected in both Preview and Start.
	if _, err := mgr.Preview(ctx, Request{
		ProjectID:  "proj-a",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "invalid-env"},
	}); err == nil {
		t.Fatal("expected Preview to reject choice outside whitelist")
	}

	// 3. Preview + Start initial run on proj-a: step 1 succeeds, step 2 fails (step2Gate absent).
	prev, err := mgr.Preview(ctx, Request{
		ProjectID:  "proj-a",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "pre"},
	})
	if err != nil {
		t.Fatalf("Preview failed: %v", err)
	}
	if prev.Plan == nil {
		t.Fatal("expected non-nil plan from Preview")
	}

	run1, err := mgr.Start(ctx, Request{
		ProjectID:  "proj-a",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "pre"},
		Confirm:    safety.ConfirmToken{Confirmed: true, PlanID: prev.Plan.PlanID, PlanDigest: prev.Plan.Digest},
	})
	if err != nil {
		t.Fatalf("Start run1 failed: %v", err)
	}
	run1 = waitRunDone(t, mgr, run1.ID)
	if run1.Status != "failed" || run1.FailedStep != 1 {
		t.Fatalf("expected run1 to fail at step 1, got status=%s failedStep=%d err=%s", run1.Status, run1.FailedStep, run1.Error)
	}
	if run1.Steps[0].Status != "succeeded" || run1.Steps[1].Status != "failed" {
		t.Fatalf("unexpected step statuses: %+v", run1.Steps)
	}

	// 4. Cross-project ResumeFrom must be rejected!
	if _, err := mgr.Start(ctx, Request{
		ProjectID:  "proj-b",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "pre"},
		ResumeFrom: run1.ID,
		Confirm:    tok,
	}); err == nil {
		t.Fatal("expected cross-project ResumeFrom to be rejected")
	}

	// 5. Unconfirmed ResumeFrom must be rejected!
	if _, err := mgr.Start(ctx, Request{
		ProjectID:  "proj-a",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "pre"},
		ResumeFrom: run1.ID,
		Confirm:    safety.ConfirmToken{Confirmed: false},
	}); err == nil {
		t.Fatal("expected unconfirmed ResumeFrom to be rejected")
	}

	// 6. Release gate (clean_worktree) must NOT be bypassed on ResumeFrom!
	dirtyFile := filepath.Join(repoA, "uncommitted.txt")
	if err := os.WriteFile(dirtyFile, []byte("dirty"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Start(ctx, Request{
		ProjectID:  "proj-a",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "pre"},
		ResumeFrom: run1.ID,
		Confirm:    tok,
	}); err == nil {
		t.Fatal("expected ResumeFrom to enforce release gate when worktree is dirty")
	}
	_ = os.Remove(dirtyFile)

	// 7. Valid ResumeFrom with unchanged Head skips step 1 and runs step 2 to completion.
	if err := os.WriteFile(step2Gate, []byte("ready"), 0o600); err != nil {
		t.Fatal(err)
	}
	run2, err := mgr.Start(ctx, Request{
		ProjectID:  "proj-a",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "pre"},
		ResumeFrom: run1.ID,
		Confirm:    tok,
	})
	if err != nil {
		t.Fatalf("valid ResumeFrom Start failed: %v", err)
	}
	run2 = waitRunDone(t, mgr, run2.ID)
	if run2.Status != "succeeded" {
		t.Fatalf("expected resumed run2 to succeed, got status=%s err=%s", run2.Status, run2.Error)
	}
	if len(run2.Steps) != 2 || run2.Steps[0].Status != "skipped" || run2.Steps[1].Status != "succeeded" {
		t.Fatalf("expected step0=skipped & step1=succeeded, got %+v", run2.Steps)
	}
	// Confirm step 1 was truly skipped (log file only has 1 line from run1, not 2).
	rawLog, err := os.ReadFile(step1Log)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(rawLog)), "\n")
	if len(lines) != 1 {
		t.Fatalf("expected step 1 to execute only once across resume, got %d lines: %q", len(lines), string(rawLog))
	}

	// 8. If Git HEAD changes, ResumeFrom must be rejected with resume_head_changed.
	cmd := exec.Command("git", "-c", "user.name=Tester", "-c", "user.email=tester@example.invalid", "commit", "--allow-empty", "-qm", "second")
	cmd.Dir = repoA
	cmd.Env = safety.CleanGitEnv()
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git commit failed: %s (%v)", string(out), err)
	}
	if _, err := mgr.Start(ctx, Request{
		ProjectID:  "proj-a",
		ActionID:   "ship",
		Parameters: map[string]string{"env": "pre"},
		ResumeFrom: run1.ID,
		Confirm:    tok,
	}); err == nil {
		t.Fatal("expected ResumeFrom to be rejected after HEAD changed")
	}
}

func TestStartJobAssignsTraceIDSynchronouslyAndFlushesSpans(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tel.Shutdown(ctx) }()

	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cfg.Close() }()

	mgr := New(dataDir, cfg, tel)
	defer mgr.Close()

	terminalNotified := make(chan Run, 4)
	mgr.SetOnChange(func(r Run) {
		if r.Status != "running" {
			select {
			case terminalNotified <- r:
			default:
			}
		}
	})

	run, err := mgr.StartJob(ctx, JobSpec{
		Category: "diagnostic",
		ActionID: "sync_trace_job",
		Title:    "同步 Trace 测试任务",
		Steps:    []string{"步骤一"},
	}, func(jobCtx context.Context, ctl *JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 50)
		_, child := tel.StartFlow(jobCtx, "子步骤执行")
		telemetry.EndSpan(child, nil)
		ctl.Step(0, "succeeded", 100)
		return map[string]bool{"ok": true}, "", false, nil
	})
	if err != nil {
		t.Fatalf("StartJob: %v", err)
	}
	if len(run.TraceID) != 32 {
		t.Fatalf("expected non-empty 32-hex TraceID immediately upon StartJob return, got %q", run.TraceID)
	}

	var done Run
	select {
	case done = <-terminalNotified:
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting for terminal notification on run %s", run.ID)
	}
	if done.Status != "succeeded" {
		t.Fatalf("expected job succeeded, got %+v", done)
	}

	// Immediately upon observing terminal run status, root span and child span must already be ended and readable.
	spans, err := tel.ReadTraceSpans(run.TraceID)
	if err != nil {
		t.Fatalf("ReadTraceSpans: %v", err)
	}
	if len(spans) < 2 {
		t.Fatalf("expected >= 2 spans (root + child) in trace %s, got %+v", run.TraceID, spans)
	}
	var rootSpan, childSpan *telemetry.TraceSpanView
	for i := range spans {
		sp := &spans[i]
		if sp.Name == "同步 Trace 测试任务" && sp.ParentSpanID == "" {
			rootSpan = sp
		}
		if sp.Name == "子步骤执行" {
			childSpan = sp
		}
	}
	if rootSpan == nil {
		t.Fatalf("expected root span '同步 Trace 测试任务' with empty parent_span_id immediately upon terminal status, got %+v", spans)
	}
	if childSpan == nil {
		t.Fatalf("expected child span '子步骤执行' in trace %s, got %+v", run.TraceID, spans)
	}
	if childSpan.ParentSpanID != rootSpan.SpanID {
		t.Fatalf("expected child span parent_span_id %q to match root span_id %q (spans=%+v)", childSpan.ParentSpanID, rootSpan.SpanID, spans)
	}
}
