package core

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"berth/internal/actionrun"
	"berth/internal/config"
	"berth/internal/ipc"
	"berth/internal/projects"
	"berth/internal/safety"
)

func TestConfiguredActionIPC(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is needed for the release CLI fixture")
	}
	ctx := context.Background()
	dataDir := t.TempDir()
	home := t.TempDir()
	eng, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: home, BinDir: home})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()
	if err := eng.StartIPC(); err != nil {
		t.Fatal(err)
	}
	client, err := ipc.NewClient(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	confirm := safety.ConfirmToken{Confirmed: true}
	for _, id := range []string{"release-fixture", "second-project"} {
		root := t.TempDir()
		for _, args := range [][]string{{"init", "-q"}, {"-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"}} {
			cmd := exec.Command("git", args...)
			cmd.Dir = root
			cmd.Env = safety.CleanGitEnv()
			if output, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("git %v: %s %v", args, output, err)
			}
		}
		fixturePath := filepath.Join(root, "release.js")
		if id == "release-fixture" {
			fixturePath = filepath.Join(root, "tools", "repo-cli", "src", "index.mjs")
			if err := os.MkdirAll(filepath.Dir(fixturePath), 0700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(fixturePath, []byte("console.log('fixture output'); console.log('[ship] fixture stage'); console.log('RELEASE_RESULT '+JSON.stringify({ok:true,revision:'fixture',services:{app:{status:process.argv.includes('--dry-run')?'pending':'deployed'}},durationMs:1}));"), 0600); err != nil {
			t.Fatal(err)
		}
		projectConfig := fmt.Sprintf("schema=1\nid=%q\nname=%q\nlocal_path=%q\n", id, id, root)
		if _, _, err := eng.Config.ImportProject(ctx, config.LayerManaged, []byte(projectConfig), confirm); err != nil {
			t.Fatal(err)
		}
		category := "release"
		if id == "second-project" {
			category = "build"
		}
		actionConfig := fmt.Sprintf("schema=1\ntitle=%q\ncategory=%q\nprogram=%q\nargs=['release.js','{{env}}']\npreview_args=['--dry-run']\nresult_prefix='RELEASE_RESULT '\n[parameters.env]\nchoices=['pre','prod']\ndefault='pre'\n", id, category, node)
		parameter := "env"
		if id == "release-fixture" {
			sample := []byte("schema = 1\ntitle = \"Release Demo\"\ncategory = \"release\"\nprogram = \"node\"\nargs = [\"./tools/repo-cli/src/index.mjs\", \"release\", \"ship\", \"--env\", \"{{environment}}\"]\npreview_args = [\"--dry-run\"]\nresult_prefix = \"RELEASE_RESULT \"\nprogress_prefix = \"[ship] \"\ntimeout_seconds = 3600\n\n[parameters.environment]\nchoices = [\"pre\", \"prod\"]\ndefault = \"pre\"\n")
			actionConfig = strings.Replace(string(sample), "program = \"node\"", fmt.Sprintf("program = %q", node), 1)
			parameter = "environment"
		}
		input := ProjectExtensionRequest{ProjectID: id, Kind: "action", ID: "release", TOML: actionConfig}
		if _, _, err := client.Call(ctx, "project.extension.check", input); err != nil {
			t.Fatal(err)
		}
		if _, _, err := client.Call(ctx, "project.extension.import", input); safety.ExitCodeOf(err) != safety.ExitBlocked {
			t.Fatalf("unconfirmed import: %v", err)
		}
		input.Confirm = confirm
		if _, _, err := client.Call(ctx, "project.extension.import", input); err != nil {
			t.Fatal(err)
		}
		bad := input
		bad.TOML += "\nunknown = true\n"
		if _, _, err := client.Call(ctx, "project.extension.import", bad); err == nil {
			t.Fatal("invalid import accepted")
		}
		request := actionrun.Request{ProjectID: id, ActionID: "release", Parameters: map[string]string{parameter: "pre"}, RequestID: id + "-once"}
		if _, _, err := client.Call(ctx, "project.action.start", request); safety.ExitCodeOf(err) != safety.ExitBlocked {
			t.Fatalf("unconfirmed start: %v", err)
		}
		raw, _, err := client.Call(ctx, "project.action.preview", request)
		if err != nil {
			t.Fatal(err)
		}
		var preview actionrun.Preview
		if err := json.Unmarshal(raw, &preview); err != nil || preview.Plan == nil {
			t.Fatalf("invalid plan %s: %v", raw, err)
		}
		request.Confirm = safety.ConfirmToken{Confirmed: true, PlanID: preview.Plan.PlanID, PlanDigest: preview.Plan.Digest}
		raw, traceID, err := client.Call(ctx, "project.action.start", request)
		if err != nil {
			t.Fatal(err)
		}
		var run actionrun.Run
		if err := json.Unmarshal(raw, &run); err != nil || run.ID == "" || traceID == "" {
			t.Fatalf("invalid run %s: %v", raw, err)
		}
		for attempt := 0; attempt < 100; attempt++ {
			raw, _, err = client.Call(ctx, "project.action.get", map[string]string{"run_id": run.ID})
			if err != nil {
				t.Fatal(err)
			}
			if err = json.Unmarshal(raw, &run); err != nil {
				t.Fatal(err)
			}
			if run.Status != "running" {
				break
			}
			time.Sleep(30 * time.Millisecond)
		}
		if run.Status != "succeeded" {
			t.Fatalf("run ended %s: %s", run.Status, run.Error)
		}
		if id == "release-fixture" && run.Stage != "fixture stage" {
			t.Fatalf("stage: %q", run.Stage)
		}
		if _, err := os.Stat(eng.Telemetry.TraceFilePath(traceID)); err != nil {
			t.Fatal(err)
		}
		raw, _, err = client.Call(ctx, "project.action.logs", map[string]any{"run_id": run.ID, "limit": 1})
		if err != nil {
			t.Fatal(err)
		}
		var page actionrun.LogPage
		if err := json.Unmarshal(raw, &page); err != nil || page.Next == 0 || len(page.Lines) != 1 || page.Lines[0].Text != "fixture output" {
			t.Fatalf("bad logs: %s %v", raw, err)
		}
		raw, _, err = client.Call(ctx, "project.action.logs", map[string]any{"run_id": run.ID, "cursor": page.Next})
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, &page); err != nil || len(page.Lines) != 1 || page.Lines[0].Text != "[ship] fixture stage" {
			t.Fatalf("bad second page: %s %v", raw, err)
		}
		raw, _, err = client.Call(ctx, "project.action.start", request)
		var reused actionrun.Run
		if err != nil || json.Unmarshal(raw, &reused) != nil || reused.ID != run.ID {
			t.Fatalf("run retried: %s %v", raw, err)
		}
		if id == "second-project" {
			testWorktreeLifecycle(t, ctx, client, id, root)
		}
	}
}

func testWorktreeLifecycle(t *testing.T, ctx context.Context, client *ipc.Client, project, repoDir string) {
	t.Helper()
	safety.SetTestTrashSink(t.TempDir())
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	// Configure a bare remote and push initial commit so clean worktree removal satisfies AGENTS.md.
	bareDir := filepath.Join(t.TempDir(), "remote.git")
	for _, item := range []struct {
		dir  string
		args []string
	}{
		{filepath.Dir(bareDir), []string{"init", "--bare", bareDir}},
		{repoDir, []string{"remote", "add", "origin", bareDir}},
		{repoDir, []string{"push", "-u", "origin", "HEAD"}},
	} {
		cmd := exec.Command("git", item.args...)
		cmd.Dir = item.dir
		cmd.Env = safety.CleanGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s %v", item.args, out, err)
		}
	}

	createReq := map[string]any{
		"target":        project,
		"slug":          "linked-checkout",
		"branch":        "feat/linked-checkout",
		"create_branch": true,
		"confirm":       safety.ConfirmToken{Confirmed: true},
	}
	raw, _, err := client.Call(ctx, "worktree.create", createReq)
	if err != nil {
		t.Fatal(err)
	}
	var created projects.WorktreeInfo
	if err := json.Unmarshal(raw, &created); err != nil || created.Path == "" || !created.Managed {
		t.Fatalf("worktree create %s: %v", raw, err)
	}

	raw, _, err = client.Call(ctx, "worktree.list", map[string]string{"target": project})
	if err != nil {
		t.Fatal(err)
	}
	var trees []projects.WorktreeInfo
	if err := json.Unmarshal(raw, &trees); err != nil || len(trees) != 2 {
		t.Fatalf("worktree list %s: %v", raw, err)
	}

	uncommitted := filepath.Join(created.Path, "uncommitted.txt")
	if err := os.WriteFile(uncommitted, []byte("dirty fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := client.Call(ctx, "worktree.remove", map[string]any{
		"target":  project,
		"path":    created.Path,
		"force":   false,
		"confirm": safety.ConfirmToken{Confirmed: true},
	}); err == nil {
		t.Fatalf("expected dirty worktree removal without force to be blocked")
	}
	if _, _, err := client.Call(ctx, "worktree.remove", map[string]any{
		"target":  project,
		"path":    created.Path,
		"force":   true,
		"confirm": safety.ConfirmToken{Confirmed: true},
	}); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected dirty worktree removal even with force=true to be blocked, got %v", err)
	}

	if err := os.Remove(uncommitted); err != nil {
		t.Fatal(err)
	}
	if _, _, err := client.Call(ctx, "worktree.remove", map[string]any{
		"target":        project,
		"path":          created.Path,
		"delete_branch": true,
		"force":         true,
		"confirm":       safety.ConfirmToken{Confirmed: true},
	}); err != nil {
		t.Fatal(err)
	}
}
