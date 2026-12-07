package core

import (
	"context"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/supervisor"
)

func TestNormalizeCPUAndEMASmoothing(t *testing.T) {
	// Multi-core normalization: 4 cores, 2s elapsed, 4s CPU time -> 50%
	if got := normalizeCPU(4.0, 2.0, 4); math.Abs(got-50.0) > 1e-6 {
		t.Fatalf("expected 50.0%%, got %v", got)
	}
	// Never exceeds 100% even if delta exceeds elapsed * numCPU due to timer jitter
	if got := normalizeCPU(25.0, 1.0, 8); got > 100.0 || got != 100.0 {
		t.Fatalf("expected clamped 100.0%%, got %v", got)
	}
	// Zero or negative inputs clamp to 0
	if got := normalizeCPU(0, 1.0, 8); got != 0 {
		t.Fatalf("expected 0, got %v", got)
	}
	if got := normalizeCPU(-1.0, 1.0, 8); got != 0 {
		t.Fatalf("expected 0 for negative delta, got %v", got)
	}

	// EMA smoothing: first sample uses raw directly
	if got := smoothCPU(20.0, 0, false); math.Abs(got-20.0) > 1e-6 {
		t.Fatalf("expected first sample 20.0, got %v", got)
	}
	// Subsequent sample: 0.6*prev + 0.4*raw = 0.6*20 + 0.4*50 = 32.0
	if got := smoothCPU(50.0, 20.0, true); math.Abs(got-32.0) > 1e-6 {
		t.Fatalf("expected EMA 32.0, got %v", got)
	}
	// Tiny residual < 0.05 snaps cleanly to 0
	if got := smoothCPU(0.01, 0.02, true); got != 0 {
		t.Fatalf("expected <0.05 EMA to snap to 0, got %v", got)
	}
	// Clamps above 100
	if got := smoothCPU(150.0, 120.0, true); got != 100 {
		t.Fatalf("expected EMA clamped to 100, got %v", got)
	}
}

func TestClassifyProcessCategory(t *testing.T) {
	store, err := config.NewStore(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, _ := store.Snapshot()
	cases := []struct {
		name string
		exe  string
		want string
	}{
		{"vmmem", "", "docker"},
		{"VmmemWSL", "", "docker"},
		{"com.docker.backend.exe", `C:\Program Files\Docker\com.docker.backend.exe`, "docker"},
		{"dockerd.exe", `C:\Program Files\Docker\dockerd.exe`, "docker"},
		{"containerd", "/usr/bin/containerd", "docker"},
		{"svchost.exe", `C:\Windows\System32\svchost.exe`, "system"},
		{"dwm.exe", `C:\Windows\System32\dwm.exe`, "system"},
		{"System", "", "system"},
		{"customsvc.exe", `C:\Windows\System32\customsvc.exe`, "system"},
		{"Code.exe", `C:\Users\dev\AppData\Local\Programs\Microsoft VS Code\Code.exe`, "devtool"},
		{"pwsh.exe", `C:\Program Files\PowerShell\7\pwsh.exe`, "devtool"},
		{"gopls.exe", `C:\Users\dev\go\bin\gopls.exe`, "devtool"},
		{"node.exe", `C:\Program Files\nodejs\node.exe`, "devtool"},
		{"python3", "/usr/local/bin/python3", "devtool"},
		{"spotify.exe", `C:\Users\dev\AppData\Roaming\Spotify\Spotify.exe`, "app"},
	}
	for _, tc := range cases {
		if got := classifyProcessCategory(tc.name, tc.exe, snapshot.ProcessCategories); got != tc.want {
			t.Errorf("classifyProcessCategory(%q, %q) = %q, want %q", tc.name, tc.exe, got, tc.want)
		}
	}

	// Verify buildCmdHint strips sensitive arguments
	hint := buildCmdHint("node.exe", `node.exe server.js --token=secret123 --api_key=abc dev`, "")
	if hint != "server.js dev" {
		t.Fatalf("expected sanitized hint 'server.js dev', got %q", hint)
	}
}

func TestTaskManagerFourSourceAttribution(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	homeDir := t.TempDir()
	eng, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: homeDir, BinDir: homeDir})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()

	tok := safety.ConfirmToken{Confirmed: true}
	selfPID := int32(os.Getpid())
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	selfDir := filepath.Dir(selfExe)

	// Register a project pointing at the test binary's directory so Priority 4 (ResolvePathAttribution) matches selfExe.
	projTOML := fmt.Sprintf("schema = 1\nid = \"proj-cwd\"\nname = \"Proj CWD\"\nlocal_path = %q\n", selfDir)
	if _, _, err := eng.Config.ImportProject(ctx, config.LayerManaged, []byte(projTOML), tok); err != nil {
		t.Fatal(err)
	}
	// Register second project for Priority 3 attribution rule.
	ruleDir := t.TempDir()
	projRuleTOML := fmt.Sprintf("schema = 1\nid = \"proj-rule\"\nname = \"Proj Rule\"\nlocal_path = %q\n", ruleDir)
	if _, _, err := eng.Config.ImportProject(ctx, config.LayerManaged, []byte(projRuleTOML), tok); err != nil {
		t.Fatal(err)
	}

	findSelf := func(t *testing.T, v TaskManagerView) TaskProcess {
		t.Helper()
		for _, p := range v.Processes {
			if p.PID == selfPID {
				return p
			}
		}
		t.Fatalf("self PID %d not found in TaskManagerView (%d procs)", selfPID, len(v.Processes))
		return TaskProcess{}
	}

	// Inject empty runtime snapshot so we test Priority 4 first (ResolvePathAttribution).
	eng.Sampler.mu.Lock()
	eng.Sampler.rtSnap = &supervisor.RuntimeSnapshot{SampledAt: time.Now().UTC().Format(time.RFC3339)}
	eng.Sampler.rtAt = time.Now()
	eng.Sampler.mu.Unlock()

	view4, err := eng.sampleTaskManager(ctx)
	if err != nil {
		t.Fatalf("sampleTaskManager(P4) failed: %v", err)
	}
	self4 := findSelf(t, view4)
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if self4.PPID != int32(os.Getppid()) || !sameTaskTestPath(self4.ExePath, selfExe) || !sameTaskTestPath(self4.Cwd, cwd) {
		t.Fatalf("self process tree fields: ppid=%d exe=%q cwd=%q; want ppid=%d exe=%q cwd=%q", self4.PPID, self4.ExePath, self4.Cwd, os.Getppid(), selfExe, cwd)
	}
	if self4.Category != "project" || self4.ProjectID != "proj-cwd" {
		t.Fatalf("Priority 4 expected project=proj-cwd category=project, got %+v", self4)
	}

	// Priority 3: add user attribution rule matching selfExe path -> overrides Priority 4.
	ruleTOML := fmt.Sprintf("schema = 1\n[[rules]]\nid = \"match-self\"\nkind = \"process\"\npath = %q\nlabel = \"Rule Match\"\n", selfDir)
	if _, err := eng.Config.ImportProjectExtension(ctx, "proj-rule", "attribution", "", []byte(ruleTOML), false, tok); err != nil {
		t.Fatal(err)
	}
	view3, err := eng.sampleTaskManager(ctx)
	if err != nil {
		t.Fatalf("sampleTaskManager(P3) failed: %v", err)
	}
	self3 := findSelf(t, view3)
	if self3.Category != "project" || self3.ProjectID != "proj-rule" || self3.Rule != "match-self" {
		t.Fatalf("Priority 3 expected proj-rule/match-self, got %+v", self3)
	}

	// Priority 2: runtime.Unregistered takes precedence over rules and marks category="unregistered" with ports.
	eng.Sampler.mu.Lock()
	eng.Sampler.rtSnap = &supervisor.RuntimeSnapshot{
		SampledAt: time.Now().UTC().Format(time.RFC3339),
		Unregistered: []supervisor.UnregisteredService{
			{
				Identity:   safety.ProcessIdentity{PID: selfPID},
				Ports:      []int{5173, 5174},
				ShortLabel: "vite dev",
			},
		},
	}
	eng.Sampler.rtAt = time.Now()
	eng.Sampler.mu.Unlock()

	view2, err := eng.sampleTaskManager(ctx)
	if err != nil {
		t.Fatalf("sampleTaskManager(P2) failed: %v", err)
	}
	self2 := findSelf(t, view2)
	if self2.Category != "unregistered" || len(self2.Ports) != 2 || self2.Ports[0] != 5173 {
		t.Fatalf("Priority 2 expected category=unregistered ports=[5173 5174], got %+v", self2)
	}

	// Priority 1: runtime.ActiveApps managed service PID takes highest precedence over Unregistered.
	eng.Sampler.mu.Lock()
	eng.Sampler.rtSnap = &supervisor.RuntimeSnapshot{
		SampledAt: time.Now().UTC().Format(time.RFC3339),
		ActiveApps: []supervisor.ActiveAppUnit{
			{
				ProjectID: "proj-managed",
				Title:     "Managed App",
				Slots: []supervisor.ActiveAppSlot{
					{PID: selfPID, Port: 8080},
				},
			},
		},
		Unregistered: []supervisor.UnregisteredService{
			{
				Identity: safety.ProcessIdentity{PID: selfPID},
				Ports:    []int{5173},
			},
		},
	}
	eng.Sampler.rtAt = time.Now()
	eng.Sampler.mu.Unlock()

	view1, err := eng.sampleTaskManager(ctx)
	if err != nil {
		t.Fatalf("sampleTaskManager(P1) failed: %v", err)
	}
	self1 := findSelf(t, view1)
	if self1.Category != "project" || self1.ProjectID != "proj-managed" || self1.Project != "Managed App" {
		t.Fatalf("Priority 1 expected category=project project_id=proj-managed, got %+v", self1)
	}
	if len(self1.Ports) < 1 || self1.Ports[0] != 5173 && self1.Ports[0] != 8080 {
		t.Fatalf("Priority 1 expected merged ports, got %+v", self1.Ports)
	}
}

func sameTaskTestPath(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	if resolved, err := filepath.EvalSymlinks(a); err == nil {
		a = resolved
	}
	if resolved, err := filepath.EvalSymlinks(b); err == nil {
		b = resolved
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}
