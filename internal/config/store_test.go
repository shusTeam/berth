package config

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/monitor"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func TestFiveLayerPrecedenceAndStrictDiagnostics(t *testing.T) {
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())

	store, err := NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	// sync < user < managed < local
	_, err = store.ImportRules(context.Background(), LayerSync, "rules.toml", []byte("schema = 1\n[workspace]\nmin_free_gb = 120.0\n"), safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}
	_, err = store.ImportRules(context.Background(), LayerUser, "rules.toml", []byte("schema = 1\n[workspace]\nmin_free_gb = 180.0\n"), safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}
	_, err = store.ImportRules(context.Background(), LayerLocal, "rules.toml", []byte("schema = 1\n[workspace]\nmin_free_gb = 250.0\n"), safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}

	snap, diags := store.Snapshot()
	if len(diags) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", diags)
	}
	if snap.Workspace.MinFreeGB != 250.0 {
		t.Fatalf("expected local layer 250.0 to win, got %v", snap.Workspace.MinFreeGB)
	}

	// 未知字段带行号报错，且热加载失败时保留上一份有效配置
	badPath := filepath.Join(dataDir, "user", "broken.toml")
	badTOML := "schema = 1\n\n[workspace]\nunknown_magic_field = 42\n"
	if err := os.WriteFile(badPath, []byte(badTOML), 0o600); err != nil {
		t.Fatal(err)
	}
	curSnap, reloadDiags, reloadErr := store.Reload(context.Background())
	if reloadErr == nil || len(reloadDiags) == 0 {
		t.Fatal("expected reload error for unknown field")
	}
	if reloadDiags[0].Line != 4 {
		t.Fatalf("expected error at line 4, got line %d (%+v)", reloadDiags[0].Line, reloadDiags[0])
	}
	if curSnap == nil || curSnap.Workspace.MinFreeGB != 250.0 {
		t.Fatal("expected previous valid snapshot to remain active after failed reload")
	}

	// JSON Schema 导出
	schemaBytes, err := ExportJSONSchema("rules")
	if err != nil || len(schemaBytes) < 100 {
		t.Fatalf("expected valid JSON schema export, err=%v", err)
	}
	projSchema, err := ExportJSONSchema("project")
	if err != nil || !strings.Contains(string(projSchema), "bound_containers") || !strings.Contains(string(projSchema), "fixed_port") {
		t.Fatalf("expected project schema to include gate contract fields, err=%v", err)
	}
}

func TestManagedModuleConfigsHaveDedicatedOwners(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	managedDir := filepath.Join(dataDir, "managed")
	if err := os.MkdirAll(managedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	moduleFiles := map[string]string{
		"ssh.toml":         "schema = 1\n[[hosts]]\nid = \"dev\"\n",
		"plugins.toml":     "schema = 1\n[[plugins]]\nid = \"sensors-lhm\"\n",
		"ext-plugins.toml": "schema = 1\n[installed.example]\nenabled = true\n",
	}
	for name, raw := range moduleFiles {
		if err := os.WriteFile(filepath.Join(managedDir, name), []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	rules := []byte("schema = 1\n[workspace]\nmin_free_gb = 180.0\n")
	if err := os.WriteFile(filepath.Join(managedDir, "workspace.toml"), rules, 0o600); err != nil {
		t.Fatal(err)
	}
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)
	store, err := NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	snap, diags := store.Snapshot()
	if len(diags) != 0 || snap.Workspace.MinFreeGB != 180.0 {
		t.Fatalf("expected managed workspace rules to load, got %v with diagnostics %v", snap.Workspace.MinFreeGB, diags)
	}
	for _, name := range []string{"ssh", "PLUGINS.TOML", "ext-plugins.toml"} {
		_, err := store.ImportRules(ctx, LayerManaged, name, rules, safety.ConfirmToken{Confirmed: true})
		if err == nil || !strings.Contains(err.Error(), "由对应模块管理") {
			t.Fatalf("expected the import of %q to be rejected as module-owned, got %v", name, err)
		}
	}
	for name, want := range moduleFiles {
		raw, err := os.ReadFile(filepath.Join(managedDir, name))
		if err != nil || string(raw) != want {
			t.Fatalf("module config %q changed after rules import: %v", name, err)
		}
	}
}

func TestProjectGateContractValidationAndLayerMerge(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	store, err := NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	tok := safety.ConfirmToken{Confirmed: true}

	// 非本机回环 preview_url 必须被拦截
	badURL := `schema = 1
id = "sub2api"
name = "Sub2API Panel"
[gate]
preview_url = "http://0.0.0.0:28741/"
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(badURL), tok); err == nil {
		t.Fatal("expected non-loopback preview_url to be rejected")
	}

	// 越界 watch_build_paths 必须被拦截
	badWatch := `schema = 1
id = "sub2api"
name = "Sub2API Panel"
[gate]
watch_build_paths = ["../outside"]
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(badWatch), tok); err == nil {
		t.Fatal("expected parent-traversal watch_build_paths to be rejected")
	}

	// 基础层导入可移植门禁契约，local 层叠加本机常驻容器绑定
	baseProj := `schema = 1
id = "sub2api"
name = "Sub2API Panel"
[gate]
preview_url = "http://127.0.0.1:28741/"
disallow_port_drift = true
disallow_duplicate_infra = true
watch_build_paths = ["bin/panel"]
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(baseProj), tok); err != nil {
		t.Fatalf("base project import failed: %v", err)
	}
	localProj := `schema = 1
id = "sub2api"
name = "Sub2API Panel"
[[gate.bound_containers]]
name = "sub2api-panel-preview-interactions"
role = "preview"
port = 28741

[[gate.bound_containers]]
name = "sub2api-panel-takeover-pg"
role = "database"
port = 5432
protected = true
`
	if _, _, err := store.ImportProject(ctx, LayerLocal, []byte(localProj), tok); err != nil {
		t.Fatalf("local project import failed: %v", err)
	}

	snap, diags := store.Snapshot()
	if len(diags) != 0 {
		t.Fatalf("unexpected diags: %+v", diags)
	}
	rp := snap.Projects["sub2api"]
	if !rp.Project.HasGateContract() || len(rp.Project.Gate.BoundContainers) != 2 {
		t.Fatalf("expected merged gate contract with 2 bound containers, got %+v", rp.Project.Gate)
	}
	allowed := rp.Project.AllowedFixedPorts()
	if len(allowed) != 2 || allowed[0] != 5432 || allowed[1] != 28741 {
		t.Fatalf("unexpected allowed fixed ports: %+v", allowed)
	}
}

func TestSetProjectArchivedMinimalOverrideAndEmptyIgnoredPatterns(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	store, err := NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	tok := safety.ConfirmToken{Confirmed: true}

	// Lower layer projects/demo.toml sets archived = true and defines a service.
	lowerProj := `schema = 1
id = "demo"
name = "Demo App"
archived = true

[services.api]
command = "go run ."
port = 8080
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(lowerProj), tok); err != nil {
		t.Fatalf("ImportProject lower failed: %v", err)
	}
	snap, diags := store.Snapshot()
	if len(diags) != 0 || !snap.Projects["demo"].Project.Archived {
		t.Fatalf("expected lower project to be archived=true, diags=%+v proj=%+v", diags, snap.Projects["demo"].Project)
	}

	// Unarchive via SetProjectArchived(false): must write minimal overlay to managed/projects/demo.toml
	// without copying lower Services, and merged snapshot must have Archived == false with Services intact.
	if err := store.SetProjectArchived(ctx, "demo", false, tok); err != nil {
		t.Fatalf("SetProjectArchived(false) failed: %v", err)
	}
	snap, diags = store.Snapshot()
	if len(diags) != 0 {
		t.Fatalf("unexpected diagnostics after unarchive: %+v", diags)
	}
	rp := snap.Projects["demo"]
	if rp.Project.Archived {
		t.Fatalf("expected merged Archived == false after SetProjectArchived(false)")
	}
	if _, hasAPI := rp.Project.Services["api"]; !hasAPI {
		t.Fatalf("expected lower layer Services[api] to remain in merged snapshot")
	}

	managedRaw, err := os.ReadFile(filepath.Join(dataDir, "managed", "projects", "demo.toml"))
	if err != nil {
		t.Fatalf("expected managed overlay file to exist: %v", err)
	}
	managedStr := string(managedRaw)
	if !strings.Contains(managedStr, "archived = false") {
		t.Fatalf("expected managed overlay to explicitly contain archived = false, got:\n%s", managedStr)
	}
	if strings.Contains(managedStr, "services") || strings.Contains(managedStr, "go run") {
		t.Fatalf("managed overlay must NOT pollute with lower layer Services, got:\n%s", managedStr)
	}

	// Lower layer sets ignored_patterns; SetIgnoredPatterns([]string{}) must explicitly clear them.
	lowerIgnore := "schema = 1\n[process_policy]\nignored_patterns = [\"foo*\", \"bar*\"]\n"
	if _, err := store.ImportRules(ctx, LayerUser, "ignore.toml", []byte(lowerIgnore), tok); err != nil {
		t.Fatalf("ImportRules ignore failed: %v", err)
	}
	snap, _ = store.Snapshot()
	if len(snap.Processes.IgnoredPatterns) != 2 {
		t.Fatalf("expected 2 lower ignored patterns, got %+v", snap.Processes.IgnoredPatterns)
	}
	if err := store.SetIgnoredPatterns(ctx, []string{}, tok); err != nil {
		t.Fatalf("SetIgnoredPatterns empty failed: %v", err)
	}
	snap, diags = store.Snapshot()
	if len(diags) != 0 {
		t.Fatalf("unexpected diagnostics after clearing ignored patterns: %+v", diags)
	}
	if len(snap.Processes.IgnoredPatterns) != 0 {
		t.Fatalf("expected empty ignored patterns after explicit clear, got %+v", snap.Processes.IgnoredPatterns)
	}
}

func TestNewStoreDegradesOnBadUserTOMLAndConcurrentReload(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	userDir := filepath.Join(dataDir, "user")
	if err := os.MkdirAll(userDir, 0o700); err != nil {
		t.Fatal(err)
	}
	badTOML := "schema = 1\n[workspace]\nnon_existent_key = 999\n"
	if err := os.WriteFile(filepath.Join(userDir, "broken.toml"), []byte(badTOML), 0o600); err != nil {
		t.Fatal(err)
	}

	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	// NewStore must NOT fail startup on a single bad user TOML; it must return a valid snapshot + diagnostics.
	store, err := NewStore(dataDir, tel)
	if err != nil {
		t.Fatalf("NewStore should degrade gracefully on bad user TOML, got err: %v", err)
	}
	defer store.Close()

	snap, diags := store.Snapshot()
	if snap == nil {
		t.Fatal("expected non-nil fallback snapshot")
	}
	if len(diags) == 0 {
		t.Fatal("expected diagnostics to record the bad user TOML file")
	}
	if !strings.Contains(diags[0].File, "broken.toml") {
		t.Fatalf("expected diagnostic to reference broken.toml, got %+v", diags[0])
	}

	// Remove bad file and run concurrent Reload calls to verify serialization and consistency.
	if err := os.Remove(filepath.Join(userDir, "broken.toml")); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 4)
	for i := 0; i < 4; i++ {
		go func() {
			_, _, rErr := store.Reload(ctx)
			done <- rErr
		}()
	}
	for i := 0; i < 4; i++ {
		if rErr := <-done; rErr != nil {
			t.Fatalf("concurrent Reload failed: %v", rErr)
		}
	}
	_, diags = store.Snapshot()
	if len(diags) != 0 {
		t.Fatalf("expected 0 diagnostics after removing bad file and reloading, got %+v", diags)
	}
}

func TestSaveMonitorThresholdsValidationAndReload(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	store, err := NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	valid := monitor.DefaultThresholds()
	valid.CPUWarnPct = 72
	valid.CPUDangerPct = 90
	valid.BatteryWarnPct = 25
	valid.BatteryDangerPct = 12

	if _, err := store.SaveMonitorThresholds(ctx, valid, safety.ConfirmToken{Confirmed: false}); err == nil {
		t.Fatal("expected unconfirmed threshold save to fail")
	}

	badCPU := valid
	badCPU.CPUWarnPct = 95
	badCPU.CPUDangerPct = 85
	if _, err := store.SaveMonitorThresholds(ctx, badCPU, safety.ConfirmToken{Confirmed: true}); err == nil {
		t.Fatal("expected cpu warn > danger to be rejected")
	}

	badBat := valid
	badBat.BatteryDangerPct = 30
	badBat.BatteryWarnPct = 20
	if _, err := store.SaveMonitorThresholds(ctx, badBat, safety.ConfirmToken{Confirmed: true}); err == nil {
		t.Fatal("expected battery danger > warn to be rejected")
	}

	saved, err := store.SaveMonitorThresholds(ctx, valid, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("SaveMonitorThresholds failed: %v", err)
	}
	if saved.CPUWarnPct != 72 || saved.BatteryDangerPct != 12 {
		t.Fatalf("unexpected merged thresholds: %+v", saved)
	}

	raw, err := os.ReadFile(filepath.Join(dataDir, "managed", "monitor.toml"))
	if err != nil || !strings.Contains(string(raw), "schema = 1") || !strings.Contains(string(raw), "[monitor]") {
		t.Fatalf("unexpected monitor.toml contents: err=%v raw=%q", err, string(raw))
	}

	snap, diags := store.Snapshot()
	if len(diags) != 0 {
		t.Fatalf("unexpected diagnostics after SaveMonitorThresholds: %+v", diags)
	}
	if snap.Monitor.CPUWarnPct != 72 || snap.Monitor.BatteryWarnPct != 25 {
		t.Fatalf("reloaded snapshot monitor thresholds mismatch: %+v", snap.Monitor)
	}
}
