package projects

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func newTestProjectManager(t *testing.T) (*Manager, *config.Store, string) {
	t.Helper()
	dataDir := t.TempDir()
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
	return mgr, cfg, dataDir
}

func TestRefreshIndexConsistentIDWithGitRemoteAndEnsureRegistered(t *testing.T) {
	ctx := context.Background()
	mgr, cfg, _ := newTestProjectManager(t)
	tok := safety.ConfirmToken{Confirmed: true}

	wsRoot := t.TempDir()
	projDir := filepath.Join(wsRoot, "demo-repo")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"init", "-q"},
		{"remote", "add", "origin", "https://github.com/acme/demo-repo.git"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = projDir
		cmd.Env = safety.CleanGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s (%v)", args, out, err)
		}
	}
	if err := os.WriteFile(filepath.Join(projDir, "go.mod"), []byte("module example.com/demo\n\ngo 1.22\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := cfg.UpdateScanRoots(ctx, wsRoot, "", tok); err != nil {
		t.Fatalf("UpdateScanRoots: %v", err)
	}

	indexed := mgr.RefreshIndex(ctx)
	wantID := config.ProjectIDFor("https://github.com/acme/demo-repo.git", projDir)
	found := false
	for _, item := range indexed {
		if filepath.Clean(item.RootDir) == filepath.Clean(projDir) {
			found = true
			if item.ID != wantID {
				t.Fatalf("RefreshIndex ID = %q, want %q (consistent with ScanFleet)", item.ID, wantID)
			}
		}
	}
	if !found {
		t.Fatalf("expected %s in RefreshIndex results: %+v", projDir, indexed)
	}

	// ResolveLocalPathByID 同时兼容有 remote ID 与无 remote 回退 ID
	if got := mgr.ResolveLocalPathByID(ctx, wantID); filepath.Clean(got) != filepath.Clean(projDir) {
		t.Fatalf("ResolveLocalPathByID(remoteID) = %q, want %q", got, projDir)
	}
	fallbackID := config.ProjectIDFor("", projDir)
	if got := mgr.ResolveLocalPathByID(ctx, fallbackID); filepath.Clean(got) != filepath.Clean(projDir) {
		t.Fatalf("ResolveLocalPathByID(fallbackID) = %q, want %q", got, projDir)
	}

	// EnsureRegistered 自动写入 managed/projects/<id>.toml 并保留传入 ID
	if _, err := mgr.EnsureRegistered(ctx, wantID, "", safety.ConfirmToken{}); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected unconfirmed EnsureRegistered to be blocked, got %v", err)
	}
	rp, err := mgr.EnsureRegistered(ctx, wantID, "", tok)
	if err != nil {
		t.Fatalf("EnsureRegistered: %v", err)
	}
	if rp.Project.ID != wantID || filepath.Clean(rp.Project.LocalPath) != filepath.Clean(projDir) {
		t.Fatalf("unexpected registered project: %+v", rp.Project)
	}
	// 幂等调用应直接返回
	rp2, err := mgr.EnsureRegistered(ctx, wantID, "", safety.ConfirmToken{})
	if err != nil || rp2.Project.ID != wantID {
		t.Fatalf("idempotent EnsureRegistered failed: %+v err=%v", rp2, err)
	}
}

func TestSuggestServicesNodeSubdirsGoPythonCargoCompose(t *testing.T) {
	ctx := context.Background()
	mgr, _, _ := newTestProjectManager(t)

	// 1. Node + pnpm + frontend/package.json + compose
	nodeDir := t.TempDir()
	mustWrite(t, filepath.Join(nodeDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
	mustWrite(t, filepath.Join(nodeDir, "package.json"), `{"scripts":{"dev":"vite --port 5173","build":"vite build"}}`)
	mustWrite(t, filepath.Join(nodeDir, "frontend", "package.json"), `{"scripts":{"dev":"vite --port 3001"}}`)
	mustWrite(t, filepath.Join(nodeDir, "compose.yaml"), "services:\n  db:\n    image: postgres:16\n    ports:\n      - \"5432:5432\"\n  preview:\n    image: nginx:alpine\n    ports:\n      - \"8088:80\"\n")

	cands, err := mgr.SuggestServices(ctx, nodeDir)
	if err != nil {
		t.Fatalf("SuggestServices(node): %v", err)
	}
	if len(cands) != 3 {
		t.Fatalf("expected 3 candidates (root dev, frontend, compose-preview), got %+v", cands)
	}
	if cands[0].Name != "dev" || cands[0].Command != "pnpm run dev" || cands[0].Port != 5173 || !cands[0].ReadyTCP {
		t.Fatalf("unexpected root node candidate: %+v", cands[0])
	}
	if cands[1].Name != "frontend" || cands[1].WorkingSubdir != "frontend" || cands[1].Command != "pnpm run dev" || cands[1].Port != 3001 {
		t.Fatalf("unexpected frontend node candidate: %+v", cands[1])
	}
	if cands[2].Command != "docker compose up preview" || cands[2].Port != 8088 || cands[2].Source != "compose" {
		t.Fatalf("unexpected compose candidate: %+v", cands[2])
	}

	// 2. Go fallback
	goDir := t.TempDir()
	mustWrite(t, filepath.Join(goDir, "go.mod"), "module example.com/app\n\ngo 1.22\n")
	mustWrite(t, filepath.Join(goDir, "main.go"), "package main\nfunc main(){}\n")
	goCands, err := mgr.SuggestServices(ctx, goDir)
	if err != nil || len(goCands) != 1 || goCands[0].Command != "go run ." {
		t.Fatalf("unexpected go candidates: %+v err=%v", goCands, err)
	}

	// 3. Cargo fallback
	rustDir := t.TempDir()
	mustWrite(t, filepath.Join(rustDir, "Cargo.toml"), "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n")
	rustCands, err := mgr.SuggestServices(ctx, rustDir)
	if err != nil || len(rustCands) != 1 || rustCands[0].Command != "cargo run" {
		t.Fatalf("unexpected cargo candidates: %+v err=%v", rustCands, err)
	}

	// 4. Python pyproject.toml (uvicorn clue)
	pyDir := t.TempDir()
	mustWrite(t, filepath.Join(pyDir, "pyproject.toml"), "[project]\nname = \"api\"\ndependencies = [\"fastapi\", \"uvicorn\"]\n")
	mustWrite(t, filepath.Join(pyDir, "main.py"), "app = None\n")
	pyCands, err := mgr.SuggestServices(ctx, pyDir)
	if err != nil || len(pyCands) != 1 || pyCands[0].Source != "pyproject.toml" || pyCands[0].Command != "uv run uvicorn main:app --reload" {
		t.Fatalf("unexpected python candidates: %+v err=%v", pyCands, err)
	}
}
