package core

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/projects"
	"berth/internal/safety"
)

func TestWorktreeCarbonRPCRegistrationAndGuards(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	engine, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()

	methods := []string{
		"worktree.reap.inspect", "worktree.reap.plan", "worktree.reap.execute",
		"worktree.leases", "worktree.lease.cleanup", "worktree.spotlight.status",
		"worktree.spotlight.start", "worktree.spotlight.switch", "worktree.spotlight.stop",
		"worktree.statefork.apply", "worktree.statefork.destroy",
	}
	for _, method := range methods {
		_, err := engine.dispatchRPC(context.Background(), method, json.RawMessage(`{}`))
		if err != nil && strings.Contains(err.Error(), "未知 IPC 方法") {
			t.Errorf("%s is not registered: %v", method, err)
		}
	}
	if _, err := engine.CleanupOrphanWorktreeLease(context.Background(), "", filepath.Join(t.TempDir(), "wt"), safety.ProcessIdentity{PID: 1234, CreateTime: 1, Exe: filepath.Join(t.TempDir(), "agent.exe")}, safety.ConfirmToken{}); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("lease cleanup without confirmation should be blocked, got %v", err)
	}
	if _, err := engine.CleanupOrphanWorktreeLease(context.Background(), "", filepath.Join(t.TempDir(), "wt"), safety.ProcessIdentity{}, safety.ConfirmToken{Confirmed: true}); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("lease cleanup without verified process identity should be rejected, got %v", err)
	}
	if _, err := engine.ApplyWorktreeStateForks(context.Background(), projects.StateForkRequest{}, safety.ConfirmToken{}); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("state fork without confirmation should be blocked, got %v", err)
	}
	if _, err := engine.DestroyWorktreeStateForks(context.Background(), "bad", "not-a-dsn", safety.ConfirmToken{Confirmed: true}); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("invalid postgres url on destroy should be rejected, got %v", err)
	}
	if _, err := engine.StartWorktreeSpotlight(context.Background(), t.TempDir(), "0.0.0.0:0", projects.SpotlightTarget{}); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("non-loopback listener should be rejected, got %v", err)
	}
}

func TestEngineCloseClosesWorktreeSpotlights(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	engine, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	project := t.TempDir()
	status, err := engine.StartWorktreeSpotlight(context.Background(), project, "localhost:0", projects.SpotlightTarget{})
	if err != nil || !status.Running {
		t.Fatalf("start spotlight: status=%+v err=%v", status, err)
	}
	if err := engine.Close(); err != nil {
		t.Fatal(err)
	}
	if len(engine.spotlights) != 0 {
		t.Fatal("spotlight router map should be cleared by Engine.Close")
	}
	if _, err := engine.StartWorktreeSpotlight(context.Background(), project, "127.0.0.1:0", projects.SpotlightTarget{}); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("closed engine must reject restart, got %v", err)
	}
}

func TestWorktreeCarbonStateForkHonorsUserSpecsAndRejectsEmptySpecs(t *testing.T) {
	dataDir := t.TempDir()
	homeDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	engine, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: homeDir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = engine.Close() })

	repoDir := filepath.Join(t.TempDir(), "sf-demo")
	wtDir := filepath.Join(filepath.Dir(repoDir), ".berth-worktrees", "sf-demo", "wt1")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "seed.txt"), []byte("seed-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"init", "-b", "main", repoDir},
		{"-C", repoDir, "config", "user.name", "Berth Test"},
		{"-C", repoDir, "config", "user.email", "test@berth.local"},
		{"-C", repoDir, "add", "seed.txt"},
		{"-C", repoDir, "commit", "-m", "init"},
		{"-C", repoDir, "worktree", "add", "-b", "wt1", wtDir},
	} {
		out, cmdErr := exec.Command("git", args...).CombinedOutput()
		if cmdErr != nil {
			t.Fatalf("git %v: %v (%s)", args, cmdErr, string(out))
		}
	}

	if _, err := engine.ApplyWorktreeStateForks(context.Background(), projects.StateForkRequest{
		WorktreeDir:        wtDir,
		Slot:               1,
		Port:               3100,
		ComposeProjectName: "sf-demo",
	}, safety.ConfirmToken{Confirmed: true}); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("empty user + TOML state_forks should fail with ExitInvalid instead of succeeding with 0 forks, got %v", err)
	}

	res, err := engine.ApplyWorktreeStateForks(context.Background(), projects.StateForkRequest{
		WorktreeDir:        wtDir,
		Slot:               1,
		Port:               3100,
		ComposeProjectName: "sf-demo",
		Specs: []projects.StateForkSpec{{
			Kind:        "files",
			SourcePath:  filepath.Join(repoDir, "seed.txt"),
			DestRelPath: ".berth/forked.txt",
		}},
	}, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("user-provided file fork should succeed even when TOML state_forks is empty: %v", err)
	}
	if len(res.Forks) != 1 || res.OperationID == "" {
		t.Fatalf("expected 1 fork + operation id, got %+v", res)
	}

	if _, err := engine.ApplyWorktreeStateForks(context.Background(), projects.StateForkRequest{
		WorktreeDir:        wtDir,
		Slot:               1,
		Port:               3100,
		ComposeProjectName: "sf-demo",
		Specs: []projects.StateForkSpec{{
			Kind:       "postgres_template",
			BaseDB:     "app_dev",
			TargetDB:   "app_wt1",
			EnvVarName: "DATABASE_URL",
		}},
	}, safety.ConfirmToken{Confirmed: true}); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("postgres_template without postgres_url must be rejected, got %v", err)
	}
}
