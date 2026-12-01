package actionrun

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type mockRemoteStepRunner struct {
	mu          sync.Mutex
	calls       []string
	failVerify  bool
	rolledBack  bool
	rollbackArg string
}

func (r *mockRemoteStepRunner) UploadReleaseArtifact(_ context.Context, hostID, localPath, remotePath string, keepPrev bool, emit func(string)) error {
	r.mu.Lock()
	r.calls = append(r.calls, "upload:"+hostID+":"+filepath.Base(localPath)+"->"+remotePath)
	r.mu.Unlock()
	emit("uploaded to " + remotePath)
	return nil
}

func (r *mockRemoteStepRunner) StreamDockerImage(_ context.Context, hostID, imageRef string, emit func(string)) error {
	r.mu.Lock()
	r.calls = append(r.calls, "docker_load:"+hostID+":"+imageRef)
	r.mu.Unlock()
	emit("loaded image " + imageRef)
	return nil
}

func (r *mockRemoteStepRunner) ExecReleaseCommand(_ context.Context, hostID, command string, emit func(string)) error {
	r.mu.Lock()
	r.calls = append(r.calls, "exec:"+hostID+":"+command)
	fail := r.failVerify && strings.Contains(command, "curl -fsS")
	r.mu.Unlock()
	if fail {
		emit("healthcheck failed: HTTP 502")
		return errors.New("exit status 22")
	}
	emit("exec ok: " + command)
	return nil
}

func (r *mockRemoteStepRunner) RollbackReleasePrev(_ context.Context, hostID, prevTarget, rollbackCommand string, _ safety.ConfirmToken, emit func(string)) error {
	r.mu.Lock()
	r.rolledBack = true
	r.rollbackArg = hostID + "|" + prevTarget + "|" + rollbackCommand
	r.calls = append(r.calls, "rollback:"+prevTarget)
	r.mu.Unlock()
	emit("restored " + prevTarget + ".prev")
	return nil
}

func initCleanPushedGitRepo(t *testing.T) string {
	t.Helper()
	base := t.TempDir()
	bareDir := filepath.Join(base, "origin.git")
	workDir := filepath.Join(base, "app")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGit(base, "init", "--bare", bareDir)
	runGit(workDir, "init", "-b", "main")
	runGit(workDir, "config", "user.email", "test@berth.local")
	runGit(workDir, "config", "user.name", "Berth Test")
	if err := os.MkdirAll(filepath.Join(workDir, "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "dist", "server"), []byte("binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	releaseTOML := `schema = 1
title = "发布到远程主机"
category = "release"
gates = ["clean_worktree", "pushed"]

[parameters.target_host]
choices = ["prod-hk", "prod-sg"]
default = "prod-hk"

[[steps]]
id = "upload-bin"
title = "原子上传二进制"
kind = "ssh_upload"
host = "{{target_host}}"
local_path = "dist/server"
remote_path = "/opt/app/server"
keep_previous = true

[[steps]]
id = "restart-svc"
title = "重启远端服务"
kind = "ssh_exec"
host = "{{target_host}}"
command = "systemctl restart app"

[[steps]]
id = "verify-health"
title = "线上健康核验"
kind = "ssh_verify"
host = "{{target_host}}"
command = "curl -fsS http://127.0.0.1:8080/healthz"
rollback_prev_path = "/opt/app/server"
rollback_command = "systemctl restart app"
`
	actionsDir := filepath.Join(workDir, ".berth", "actions")
	if err := os.MkdirAll(actionsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(actionsDir, "release.toml"), []byte(releaseTOML), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(workDir, "add", ".")
	runGit(workDir, "commit", "-m", "initial release pipeline")
	runGit(workDir, "remote", "add", "origin", bareDir)
	runGit(workDir, "push", "-u", "origin", "main")
	return workDir
}

func waitForRunDone(t *testing.T, mgr *Manager, runID string) Run {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		r, err := mgr.Get(runID)
		if err == nil && r.Status != "running" {
			return r
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for run %s to finish", runID)
	return Run{}
}

func TestRemoteSSHReleasePipelineSuccessAndAutoRollbackOnVerifyFailure(t *testing.T) {
	if tpl := GenerateReleaseTemplate("demo-app", nil, "systemd_binary"); !strings.Contains(tpl, "choices = [") || !strings.Contains(tpl, "ssh_verify") {
		t.Fatalf("unexpected generated template:\n%s", tpl)
	}
	workDir := initCleanPushedGitRepo(t)
	dataDir := t.TempDir()
	projDir := filepath.Join(dataDir, "projects")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	projTOML := "schema = 1\nid = \"demo-app\"\nname = \"Demo App\"\nlocal_path = " + `'` + filepath.ToSlash(workDir) + `'` + "\n"
	if err := os.WriteFile(filepath.Join(projDir, "demo-app.toml"), []byte(projTOML), 0o644); err != nil {
		t.Fatal(err)
	}

	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())

	cfgStore, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	_, diags := cfgStore.Snapshot()
	if len(diags) > 0 {
		t.Fatalf("unexpected config diagnostics: %+v", diags)
	}

	mgr := New(dataDir, cfgStore, tel)
	defer mgr.Close()

	// Case 1: Full pipeline succeeds
	runnerOK := &mockRemoteStepRunner{}
	mgr.SetRemoteRunner(runnerOK)

	req := Request{
		ProjectID:  "demo-app",
		ActionID:   "release",
		Parameters: map[string]string{"target_host": "prod-sg"},
	}
	prev, err := mgr.Preview(context.Background(), req)
	if err != nil {
		t.Fatalf("Preview remote release pipeline: %v", err)
	}
	req.Confirm = safety.ConfirmToken{
		Confirmed:  true,
		PlanID:     prev.Plan.PlanID,
		PlanDigest: prev.Plan.Digest,
	}
	started, err := mgr.Start(context.Background(), req)
	if err != nil {
		t.Fatalf("Start remote release pipeline: %v", err)
	}
	done := waitForRunDone(t, mgr, started.ID)
	if done.Status != "succeeded" {
		t.Fatalf("expected succeeded release run, got status=%s err=%s", done.Status, done.Error)
	}
	if len(runnerOK.calls) != 3 || !strings.HasPrefix(runnerOK.calls[0], "upload:prod-sg:") {
		t.Fatalf("unexpected remote runner calls: %+v", runnerOK.calls)
	}

	// Case 2: ssh_verify fails -> automatic .prev rollback triggered!
	runnerFail := &mockRemoteStepRunner{failVerify: true}
	mgr.SetRemoteRunner(runnerFail)

	prev2, err := mgr.Preview(context.Background(), req)
	if err != nil {
		t.Fatalf("Preview 2: %v", err)
	}
	req.Confirm = safety.ConfirmToken{
		Confirmed:  true,
		PlanID:     prev2.Plan.PlanID,
		PlanDigest: prev2.Plan.Digest,
	}
	started2, err := mgr.Start(context.Background(), req)
	if err != nil {
		t.Fatalf("Start 2: %v", err)
	}
	done2 := waitForRunDone(t, mgr, started2.ID)
	if done2.Status != "failed" {
		t.Fatalf("expected failed status when ssh_verify fails, got %s", done2.Status)
	}
	if !runnerFail.rolledBack || runnerFail.rollbackArg != "prod-sg|/opt/app/server|systemctl restart app" {
		t.Fatalf("expected automatic .prev rollback on ssh_verify failure, got rolledBack=%v arg=%q",
			runnerFail.rolledBack, runnerFail.rollbackArg)
	}
}
