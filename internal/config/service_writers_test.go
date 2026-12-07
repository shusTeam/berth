package config

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

func newTestConfigStore(t *testing.T) (*Store, string) {
	t.Helper()
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tel.Shutdown(context.Background()) })
	store, err := NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store, dataDir
}

func TestSaveAndDeleteProjectServiceWithLowerLayerDisabledOverride(t *testing.T) {
	ctx := context.Background()
	store, dataDir := newTestConfigStore(t)
	tok := safety.ConfirmToken{Confirmed: true}

	// 下层 projects/demo.toml 声明一个 base 服务 api
	lowerTOML := `schema = 1
id = "demo"
name = "Demo App"

[services.api]
command = "go run ."
port = 8080
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(lowerTOML), tok); err != nil {
		t.Fatalf("import lower project: %v", err)
	}

	// 新增一个仅在 managed 层的服务 web，应保留已有字段与下层 api 服务
	rp, err := store.SaveProjectService(ctx, "demo", "web", ServiceSpec{
		Command:       "pnpm run dev",
		WorkingSubdir: "frontend",
		Port:          5173,
		FixedPort:     true,
		ReadyTCP:      true,
		NoActivate:    true,
		SetupCommand:  []string{"pnpm install"},
		DependsOn:     []string{"api"},
		Env:           map[string]string{"VITE_API": "http://127.0.0.1:8080"},
	}, tok)
	if err != nil {
		t.Fatalf("SaveProjectService: %v", err)
	}
	if len(rp.Project.Services) != 2 {
		t.Fatalf("expected 2 merged services, got %+v", rp.Project.Services)
	}
	web := rp.Project.Services["web"]
	if web.Command != "pnpm run dev" || web.WorkingSubdir != "frontend" || !web.ReadyTCP || !web.NoActivate || len(web.SetupCommand) != 1 {
		t.Fatalf("unexpected saved web service: %+v", web)
	}

	// 编辑 web 服务
	rp, err = store.SaveProjectService(ctx, "demo", "web", ServiceSpec{
		Command:  "pnpm run dev --port 5174",
		Port:     5174,
		ReadyTCP: true,
	}, tok)
	if err != nil {
		t.Fatalf("SaveProjectService update: %v", err)
	}
	if rp.Project.Services["web"].Port != 5174 {
		t.Fatalf("expected updated port 5174, got %d", rp.Project.Services["web"].Port)
	}
	if rp.Project.Services["web"].FixedPort || rp.Project.Services["web"].WorkingSubdir != "" || len(rp.Project.Services["web"].SetupCommand) != 0 {
		t.Fatalf("expected full SaveProjectService replace to clear omitted fields, got %+v", rp.Project.Services["web"])
	}

	// 删除仅存在于 managed 层的 web：应直接删除 managed/projects/demo.toml 中的 key
	rp, err = store.DeleteProjectService(ctx, "demo", "web", tok)
	if err != nil {
		t.Fatalf("DeleteProjectService(web): %v", err)
	}
	if _, exists := rp.Project.Services["web"]; exists {
		t.Fatalf("expected web to be removed from merged services")
	}
	managedBytes, err := os.ReadFile(filepath.Join(dataDir, "managed", "projects", "demo.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(managedBytes), "web") {
		t.Fatalf("expected managed-only service web key to be deleted directly, got:\n%s", string(managedBytes))
	}

	// 删除下层 projects/demo.toml 中定义的 api：必须在 managed 层写入 disabled = true 覆盖，且下层保持不变
	rp, err = store.DeleteProjectService(ctx, "demo", "api", tok)
	if err != nil {
		t.Fatalf("DeleteProjectService(api): %v", err)
	}
	if _, exists := rp.Project.Services["api"]; exists {
		t.Fatalf("expected lower-layer service api to be masked by disabled=true override")
	}
	managedBytes, err = os.ReadFile(filepath.Join(dataDir, "managed", "projects", "demo.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(managedBytes), "disabled = true") {
		t.Fatalf("expected managed overlay to contain disabled = true for lower-layer service, got:\n%s", string(managedBytes))
	}
	lowerAfter, err := os.ReadFile(filepath.Join(dataDir, "projects", "demo.toml"))
	if err != nil || !strings.Contains(string(lowerAfter), "go run .") {
		t.Fatalf("expected lower layer file to remain untouched, err=%v", err)
	}

	// 再次 SaveProjectService 应清除 Disabled 并重新激活
	rp, err = store.SaveProjectService(ctx, "demo", "api", ServiceSpec{
		Command: "go run ./cmd/api",
		Port:    8081,
	}, tok)
	if err != nil {
		t.Fatalf("re-save api: %v", err)
	}
	if rp.Project.Services["api"].Disabled || rp.Project.Services["api"].Port != 8081 {
		t.Fatalf("expected re-saved api service to be active with port 8081, got %+v", rp.Project.Services["api"])
	}
}

func TestProjectExtensionsForDirReadsUnregisteredRepoWithoutWriting(t *testing.T) {
	store, dataDir := newTestConfigStore(t)
	repoDir := t.TempDir()
	actionsDir := filepath.Join(repoDir, ".berth", "actions")
	if err := os.MkdirAll(actionsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	actionTOML := `schema = 1
title = "Build App"
category = "build"
program = "go"
args = ["build", "./..."]
`
	if err := os.WriteFile(filepath.Join(actionsDir, "build.toml"), []byte(actionTOML), 0o644); err != nil {
		t.Fatal(err)
	}

	ext, err := store.ProjectExtensionsForDir("github.com-acme-demo", repoDir)
	if err != nil {
		t.Fatalf("ProjectExtensionsForDir: %v", err)
	}
	if _, ok := ext.Actions["build"]; !ok {
		t.Fatalf("expected action 'build' from .berth/actions, got %+v", ext.Actions)
	}
	// 确认未向 managed/projects 写入任何文件
	if _, err := os.Stat(filepath.Join(dataDir, "managed", "projects", "github.com-acme-demo.toml")); !os.IsNotExist(err) {
		t.Fatalf("read-only ProjectExtensionsForDir must not create managed project files")
	}
}

func TestPatchProjectServicePreservesLowerLayerFieldsAndDisabled(t *testing.T) {
	ctx := context.Background()
	store, dataDir := newTestConfigStore(t)
	tok := safety.ConfirmToken{Confirmed: true}

	lowerTOML := `schema = 1
id = "layered"
name = "Layered App"

[services.api]
command = "go run ./cmd/api"
port = 8080
ready_http = "/healthz"
depends_on = ["db"]

[services.api.env]
APP_MODE = "dev"
LOG_LEVEL = "info"
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(lowerTOML), tok); err != nil {
		t.Fatalf("import lower project: %v", err)
	}

	newPort := 8089
	rp, err := store.PatchProjectService(ctx, "layered", "api", ServiceSpecPatch{
		Port: &newPort,
	}, tok)
	if err != nil {
		t.Fatalf("PatchProjectService(port): %v", err)
	}
	api := rp.Project.Services["api"]
	if api.Port != 8089 || api.Command != "go run ./cmd/api" || api.ReadyHTTP != "/healthz" || len(api.DependsOn) != 1 || api.Env["APP_MODE"] != "dev" {
		t.Fatalf("PatchProjectService wiped lower-layer fields: %+v", api)
	}

	managedBytes, err := os.ReadFile(filepath.Join(dataDir, "managed", "projects", "layered.toml"))
	if err != nil {
		t.Fatal(err)
	}
	managedStr := string(managedBytes)
	if !strings.Contains(managedStr, "port = 8089") {
		t.Fatalf("expected managed overlay to record port = 8089, got:\n%s", managedStr)
	}
	if strings.Contains(managedStr, "ready_http") || strings.Contains(managedStr, "command =") || strings.Contains(managedStr, "APP_MODE") {
		t.Fatalf("expected unedited lower-layer fields NOT to be frozen in managed TOML, got:\n%s", managedStr)
	}

	form, err := store.GetProjectServiceForm("layered", "api")
	if err != nil {
		t.Fatalf("GetProjectServiceForm: %v", err)
	}
	if !form.HasLowerLayer || form.LowerBaseline == nil || form.LowerBaseline.Port != 8080 {
		t.Fatalf("unexpected lower baseline in form: %+v", form)
	}
	if len(form.ManagedOverrides) != 1 || form.ManagedOverrides[0] != "port" {
		t.Fatalf("expected ManagedOverrides=[\"port\"], got %v", form.ManagedOverrides)
	}

	// 将 port 恢复成下层默认值应自动从 managed/projects 压缩清除覆盖键
	resetPort := 8080
	if _, err := store.PatchProjectService(ctx, "layered", "api", ServiceSpecPatch{Port: &resetPort}, tok); err != nil {
		t.Fatalf("PatchProjectService reset port: %v", err)
	}
	managedAfterReset, _ := os.ReadFile(filepath.Join(dataDir, "managed", "projects", "layered.toml"))
	if strings.Contains(string(managedAfterReset), "[services.api]") {
		t.Fatalf("expected resetting port to lower baseline to compact away [services.api], got:\n%s", string(managedAfterReset))
	}

	// 验证下层 disabled = true 时增量改 port 不会意外强行解除禁用
	disabledTrue := true
	if _, err := store.PatchProjectService(ctx, "layered", "api", ServiceSpecPatch{Disabled: &disabledTrue}, tok); err != nil {
		t.Fatalf("PatchProjectService disable: %v", err)
	}
	otherPort := 8091
	rp, err = store.PatchProjectService(ctx, "layered", "api", ServiceSpecPatch{Port: &otherPort}, tok)
	if err != nil {
		t.Fatalf("PatchProjectService while disabled: %v", err)
	}
	if _, exists := rp.Project.Services["api"]; exists {
		t.Fatalf("editing port while disabled must keep service disabled!")
	}
}

func TestPatchProjectServiceConcurrentPortAndEnvPreserveBoth(t *testing.T) {
	ctx := context.Background()
	store, dataDir := newTestConfigStore(t)
	tok := safety.ConfirmToken{Confirmed: true}

	lowerTOML := `schema = 1
id = "concurrent-svc"
name = "Concurrent Service"

[services.api]
command = "go run ./cmd/api"
port = 8080
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(lowerTOML), tok); err != nil {
		t.Fatalf("import lower project: %v", err)
	}

	start := make(chan struct{})
	var wg sync.WaitGroup
	errs := make(chan error, 2)

	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		newPort := 9091
		_, err := store.PatchProjectService(ctx, "concurrent-svc", "api", ServiceSpecPatch{
			Port: &newPort,
		}, tok)
		errs <- err
	}()
	go func() {
		defer wg.Done()
		<-start
		env := map[string]string{"APP_ENV": "staging", "WORKER_MODE": "fast"}
		_, err := store.PatchProjectService(ctx, "concurrent-svc", "api", ServiceSpecPatch{
			Env: &env,
		}, tok)
		errs <- err
	}()

	close(start)
	wg.Wait()
	close(errs)

	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent PatchProjectService failed: %v", err)
		}
	}

	snap, diags := store.Snapshot()
	if len(diags) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", diags)
	}
	api := snap.Projects["concurrent-svc"].Project.Services["api"]
	if api.Port != 9091 || api.Env["APP_ENV"] != "staging" || api.Env["WORKER_MODE"] != "fast" {
		t.Fatalf("expected both concurrent port and env patches to survive, got %+v", api)
	}
	managedRaw, err := os.ReadFile(filepath.Join(dataDir, "managed", "projects", "concurrent-svc.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(managedRaw), "port = 9091") || !strings.Contains(string(managedRaw), "APP_ENV") {
		t.Fatalf("expected managed TOML to contain both port and env, got:\n%s", string(managedRaw))
	}
}

func TestGetProjectServiceFormUsesFiveLayerEffectiveWithLocalOverride(t *testing.T) {
	ctx := context.Background()
	store, _ := newTestConfigStore(t)
	tok := safety.ConfirmToken{Confirmed: true}

	lowerTOML := `schema = 1
id = "five-layer"
name = "Five Layer App"

[services.api]
command = "go run ./cmd/api"
port = 8080
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(lowerTOML), tok); err != nil {
		t.Fatalf("import project layer: %v", err)
	}

	managedPort := 8089
	if _, err := store.PatchProjectService(ctx, "five-layer", "api", ServiceSpecPatch{Port: &managedPort}, tok); err != nil {
		t.Fatalf("PatchProjectService: %v", err)
	}

	localTOML := `schema = 1
id = "five-layer"
name = "Five Layer App"

[services.api]
port = 9090
`
	if _, _, err := store.ImportProject(ctx, LayerLocal, []byte(localTOML), tok); err != nil {
		t.Fatalf("import local layer: %v", err)
	}

	form, err := store.GetProjectServiceForm("five-layer", "api")
	if err != nil {
		t.Fatalf("GetProjectServiceForm: %v", err)
	}
	if form.Effective.Port != 9090 || form.Effective.Command != "go run ./cmd/api" {
		t.Fatalf("expected Effective from 5-layer resolved service (port=9090), got %+v", form.Effective)
	}
	if !form.HasLowerLayer || form.LowerBaseline == nil || form.LowerBaseline.Port != 8080 {
		t.Fatalf("expected LowerBaseline.Port == 8080, got %+v", form.LowerBaseline)
	}
	if len(form.ManagedOverrides) != 1 || form.ManagedOverrides[0] != "port" {
		t.Fatalf("expected ManagedOverrides=[\"port\"], got %v", form.ManagedOverrides)
	}
}

func TestFixedPortOverlayRelaxationAndMergedValidation(t *testing.T) {
	ctx := context.Background()
	store, dataDir := newTestConfigStore(t)
	tok := safety.ConfirmToken{Confirmed: true}

	// Lower layer defines command + port=8080 without fixed_port.
	lowerTOML := `schema = 1
id = "fixed-port-app"
name = "Fixed Port App"

[services.api]
command = "go run ./cmd/api"
port = 8080
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(lowerTOML), tok); err != nil {
		t.Fatalf("import project layer: %v", err)
	}

	// Managed patch sets ONLY fixed_port = true (port=8080 stays in lower layer): must succeed cleanly!
	fixedTrue := true
	rp, err := store.PatchProjectService(ctx, "fixed-port-app", "api", ServiceSpecPatch{
		FixedPort: &fixedTrue,
	}, tok)
	if err != nil {
		t.Fatalf("PatchProjectService fixed_port=true with lower port failed: %v", err)
	}
	if !rp.Project.Services["api"].FixedPort || rp.Project.Services["api"].Port != 8080 {
		t.Fatalf("unexpected merged service after fixed_port patch: %+v", rp.Project.Services["api"])
	}
	managedBytes, err := os.ReadFile(filepath.Join(dataDir, "managed", "projects", "fixed-port-app.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(managedBytes), "fixed_port = true") || strings.Contains(string(managedBytes), "\nport =") || strings.Contains(string(managedBytes), "\ncommand =") {
		t.Fatalf("expected managed TOML to store only fixed_port=true overlay, got:\n%s", string(managedBytes))
	}

	// Patching port = 0 while fixed_port = true comes from managed must be rejected!
	zeroPort := 0
	if _, err := store.PatchProjectService(ctx, "fixed-port-app", "api", ServiceSpecPatch{
		Port: &zeroPort,
	}, tok); err == nil || !strings.Contains(err.Error(), "fixed_port") {
		t.Fatalf("expected PatchProjectService with Port=0 when managed has fixed_port=true to fail, got %v", err)
	}

	// Lower layer has fixed_port=true + port=8080, patching port=0 must also be rejected!
	lowerFixedTOML := `schema = 1
id = "lower-fixed"
name = "Lower Fixed"

[services.api]
command = "go run ."
port = 8080
fixed_port = true
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(lowerFixedTOML), tok); err != nil {
		t.Fatalf("import lower-fixed: %v", err)
	}
	if _, err := store.PatchProjectService(ctx, "lower-fixed", "api", ServiceSpecPatch{
		Port: &zeroPort,
	}, tok); err == nil || !strings.Contains(err.Error(), "fixed_port") {
		t.Fatalf("expected PatchProjectService with Port=0 when lower has fixed_port=true to fail, got %v", err)
	}

	// Post-overlay Store validation: local layer setting port = 0 over lower fixed_port=true must produce ConfigDiagnostic.
	localBreakTOML := `schema = 1
id = "lower-fixed"
name = "Lower Fixed"

[services.api]
port = 0
`
	if _, _, err := store.ImportProject(ctx, LayerLocal, []byte(localBreakTOML), tok); err == nil || !strings.Contains(err.Error(), "层叠加后服务 api 启用 fixed_port 时必须指定有效 port") {
		t.Fatalf("expected post-overlay diagnostic for fixed_port with port=0, got %v", err)
	}

	// Post-overlay Store validation on fresh store: managed/local setting fixed_port = true on a service with no port anywhere must produce ConfigDiagnostic.
	store2, _ := newTestConfigStore(t)
	noPortLower := `schema = 1
id = "noport-app"
name = "No Port App"

[services.worker]
command = "go run ./worker"
`
	if _, _, err := store2.ImportProject(ctx, LayerProject, []byte(noPortLower), tok); err != nil {
		t.Fatalf("import noport-app: %v", err)
	}
	badManaged := `schema = 1
id = "noport-app"
name = "No Port App"

[services.worker]
fixed_port = true
`
	if _, _, err := store2.ImportProject(ctx, LayerManaged, []byte(badManaged), tok); err == nil || !strings.Contains(err.Error(), "层叠加后服务 worker 启用 fixed_port 时必须指定有效 port") {
		t.Fatalf("expected post-overlay diagnostic for managed fixed_port without port, got %v", err)
	}
}

func TestCrossLayerConflictRejectedBeforeDiskWrite(t *testing.T) {
	ctx := context.Background()
	store, dataDir := newTestConfigStore(t)
	tok := safety.ConfirmToken{Confirmed: true}

	lowerTOML := `schema = 1
id = "cross-layer"
name = "Cross Layer App"

[services.api]
command = "go run ./cmd/api"
port = 8080
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(lowerTOML), tok); err != nil {
		t.Fatalf("import lower project: %v", err)
	}
	localTOML := `schema = 1
id = "cross-layer"
name = "Cross Layer App"

[services.api]
port = 0
`
	if _, _, err := store.ImportProject(ctx, LayerLocal, []byte(localTOML), tok); err != nil {
		t.Fatalf("import local project: %v", err)
	}

	managedPath := filepath.Join(dataDir, "managed", "projects", "cross-layer.toml")
	journalsBefore, err := safety.ListJournals(dataDir, 20)
	if err != nil {
		t.Fatal(err)
	}

	// 1. PatchProjectService setting fixed_port = true while local sets port = 0 must be rejected before disk write.
	fixedTrue := true
	if _, err := store.PatchProjectService(ctx, "cross-layer", "api", ServiceSpecPatch{
		FixedPort: &fixedTrue,
	}, tok); safety.ExitCodeOf(err) != safety.ExitInvalid || !strings.Contains(err.Error(), "fixed_port") {
		t.Fatalf("expected ExitInvalid cross-layer diagnostic for PatchProjectService, got %v", err)
	}
	if _, statErr := os.Stat(managedPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected managed file NOT written on pre-validation rejection, err=%v", statErr)
	}
	journalsAfter, _ := safety.ListJournals(dataDir, 20)
	if len(journalsAfter) != len(journalsBefore) {
		t.Fatalf("expected NO journal created on pre-validation rejection")
	}

	// 2. SaveProjectService setting FixedPort=true must also be rejected before disk write when local sets port=0.
	if _, err := store.SaveProjectService(ctx, "cross-layer", "api", ServiceSpec{
		Command:   "go run ./cmd/api",
		Port:      8080,
		FixedPort: true,
	}, tok); safety.ExitCodeOf(err) != safety.ExitInvalid || !strings.Contains(err.Error(), "fixed_port") {
		t.Fatalf("expected ExitInvalid cross-layer diagnostic for SaveProjectService, got %v", err)
	}
	if _, statErr := os.Stat(managedPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected managed file NOT written on SaveProjectService rejection, err=%v", statErr)
	}

	// 3. DeleteProjectService on a managed-only service that has a local port override must reject leaving orphan local service without command.
	if _, err := store.SaveProjectService(ctx, "cross-layer", "web", ServiceSpec{
		Command: "pnpm dev",
		Port:    5173,
	}, tok); err != nil {
		t.Fatalf("SaveProjectService(web): %v", err)
	}
	localWithWebOverride := `schema = 1
id = "cross-layer"
name = "Cross Layer App"

[services.api]
port = 0

[services.web]
port = 5174
`
	if _, _, err := store.ImportProject(ctx, LayerLocal, []byte(localWithWebOverride), tok); err != nil {
		t.Fatalf("import local web override: %v", err)
	}
	managedBeforeDelete, err := os.ReadFile(managedPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.DeleteProjectService(ctx, "cross-layer", "web", tok); safety.ExitCodeOf(err) != safety.ExitInvalid || !strings.Contains(err.Error(), "缺少启动 command") {
		t.Fatalf("expected DeleteProjectService leaving orphan local service without command to fail pre-validation, got %v", err)
	}
	managedAfterDelete, err := os.ReadFile(managedPath)
	if err != nil || string(managedAfterDelete) != string(managedBeforeDelete) {
		t.Fatalf("expected managed file unchanged after rejected DeleteProjectService")
	}
	if _, diags := store.Snapshot(); len(diags) != 0 {
		t.Fatalf("expected active snapshot to remain clean with 0 diagnostics, got %+v", diags)
	}
}

func TestManagedServicePatchNonClobberingRollbackAndConfigDiverged(t *testing.T) {
	ctx := context.Background()
	store, dataDir := newTestConfigStore(t)
	tok := safety.ConfirmToken{Confirmed: true}

	lowerTOML := `schema = 1
id = "rb-svc"
name = "Rollback Service App"

[services.api]
command = "go run ./cmd/api"
port = 8080
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(lowerTOML), tok); err != nil {
		t.Fatalf("import lower project: %v", err)
	}

	// Op1: patch port = 9091
	port9091 := 9091
	if _, err := store.PatchProjectService(ctx, "rb-svc", "api", ServiceSpecPatch{
		Port: &port9091,
	}, tok); err != nil {
		t.Fatalf("PatchProjectService(port=9091): %v", err)
	}
	journalsAfterPort, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journalsAfterPort) == 0 || journalsAfterPort[0].Steps[0].Kind != "managed_service_patch" {
		t.Fatalf("expected managed_service_patch journal step, got %+v err=%v", journalsAfterPort, err)
	}
	portOpID := journalsAfterPort[0].OperationID

	// Op2: patch unrelated env field
	envPatch := map[string]string{"APP_ENV": "staging"}
	if _, err := store.PatchProjectService(ctx, "rb-svc", "api", ServiceSpecPatch{
		Env: &envPatch,
	}, tok); err != nil {
		t.Fatalf("PatchProjectService(env): %v", err)
	}

	// Rollback Op1 (port=9091) must revert port back to 8080 WITHOUT clobbering Op2's env!
	if _, err := safety.RollbackJournal(ctx, dataDir, portOpID, tok); err != nil {
		t.Fatalf("RollbackJournal(portOpID) failed: %v", err)
	}
	snap, diags, reloadErr := store.Reload(ctx)
	if reloadErr != nil || len(diags) != 0 {
		t.Fatalf("Reload after non-clobbering rollback failed: %v %+v", reloadErr, diags)
	}
	api := snap.Projects["rb-svc"].Project.Services["api"]
	if api.Port != 8080 || api.Env["APP_ENV"] != "staging" {
		t.Fatalf("expected port reverted to 8080 and APP_ENV=staging preserved, got %+v", api)
	}

	// Op3 + Op4 modify the SAME field (port: 9092 -> 9093); rolling back Op3 must fail with config_diverged.
	port9092 := 9092
	if _, err := store.PatchProjectService(ctx, "rb-svc", "api", ServiceSpecPatch{
		Port: &port9092,
	}, tok); err != nil {
		t.Fatalf("PatchProjectService(port=9092): %v", err)
	}
	journalsPort9092, _ := safety.ListJournals(dataDir, 10)
	port9092OpID := journalsPort9092[0].OperationID

	port9093 := 9093
	if _, err := store.PatchProjectService(ctx, "rb-svc", "api", ServiceSpecPatch{
		Port: &port9093,
	}, tok); err != nil {
		t.Fatalf("PatchProjectService(port=9093): %v", err)
	}

	if _, rbErr := safety.RollbackJournal(ctx, dataDir, port9092OpID, tok); rbErr == nil || !strings.Contains(rbErr.Error(), "无法安全回滚") {
		t.Fatalf("expected config_diverged rollback error when same field modified again, got %v", rbErr)
	}
	if directErr := replayManagedServicePatch(ctx, journalsPort9092[0].Steps[0].Payload); safety.ExitCodeOf(directErr) != safety.ExitBlocked {
		t.Fatalf("expected replayManagedServicePatch to return ExitBlocked(config_diverged), got %v", directErr)
	}
	snap, _, _ = store.Reload(ctx)
	if got := snap.Projects["rb-svc"].Project.Services["api"]; got.Port != 9093 || got.Env["APP_ENV"] != "staging" {
		t.Fatalf("expected failed rollback to preserve port=9093 and env, got %+v", got)
	}

	// Verify config_file PostSHA256 divergence check as well.
	if err := store.SetProjectArchived(ctx, "rb-svc", true, tok); err != nil {
		t.Fatalf("SetProjectArchived: %v", err)
	}
	journalsArchive, _ := safety.ListJournals(dataDir, 10)
	archiveOpID := journalsArchive[0].OperationID
	if err := store.SetProjectLogo(ctx, "rb-svc", "logo.png", false, tok); err != nil {
		t.Fatalf("SetProjectLogo: %v", err)
	}
	if _, rbErr := safety.RollbackJournal(ctx, dataDir, archiveOpID, tok); rbErr == nil || !strings.Contains(rbErr.Error(), "配置文件已被后续操作修改") {
		t.Fatalf("expected config_file PostSHA256 divergence block, got %v", rbErr)
	}
	// Clean rollback of latest config_file (SetProjectLogo) must succeed.
	journalsLogo, _ := safety.ListJournals(dataDir, 10)
	if _, rbErr := safety.RollbackJournal(ctx, dataDir, journalsLogo[0].OperationID, tok); rbErr != nil {
		t.Fatalf("expected un-diverged config_file rollback to succeed, got %v", rbErr)
	}
}

func TestManagedServicePatchRollbackBlocksCrossLayerInvalidConfig(t *testing.T) {
	ctx := context.Background()
	store, dataDir := newTestConfigStore(t)
	tok := safety.ConfirmToken{Confirmed: true}

	// Base service in project layer has NO port initially.
	baseTOML := `schema = 1
id = "cross-rb"
name = "Cross Layer Rollback"

[services.api]
command = "go run ./cmd/api"
`
	if _, _, err := store.ImportProject(ctx, LayerProject, []byte(baseTOML), tok); err != nil {
		t.Fatalf("ImportProject(project): %v", err)
	}

	// Op1: save port = 3005 in managed layer (valid because port > 0).
	port3005 := 3005
	if _, err := store.PatchProjectService(ctx, "cross-rb", "api", ServiceSpecPatch{
		Port: &port3005,
	}, tok); err != nil {
		t.Fatalf("PatchProjectService(port=3005): %v", err)
	}
	journalsAfterPort, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journalsAfterPort) == 0 {
		t.Fatalf("ListJournals: %v", err)
	}
	portOpID := journalsAfterPort[0].OperationID

	// Op2: local layer sets fixed_port = true (valid ONLY while managed provides port=3005).
	localTOML := `schema = 1
id = "cross-rb"
name = "Cross Layer Rollback"

[services.api]
fixed_port = true
`
	if _, _, err := store.ImportProject(ctx, LayerLocal, []byte(localTOML), tok); err != nil {
		t.Fatalf("ImportProject(local fixed_port): %v", err)
	}

	// Rolling back Op1 would remove port=3005 while keeping fixed_port=true in local, making merged config invalid!
	if _, rbErr := safety.RollbackJournal(ctx, dataDir, portOpID, tok); rbErr == nil || !strings.Contains(rbErr.Error(), "已拦截回滚") {
		t.Fatalf("expected cross-layer invalid rollback blocked, got %v", rbErr)
	}
	if directErr := replayManagedServicePatch(ctx, journalsAfterPort[0].Steps[0].Payload); safety.ExitCodeOf(directErr) != safety.ExitBlocked {
		t.Fatalf("expected direct replayManagedServicePatch to return ExitBlocked, got %v", directErr)
	}

	// Verify managed overlay still exists cleanly with port=3005 and Reload() remains error-free.
	snap, diags, reloadErr := store.Reload(ctx)
	if reloadErr != nil || len(diags) != 0 {
		t.Fatalf("expected config valid after blocked rollback, got err=%v diags=%+v", reloadErr, diags)
	}
	api, exists := snap.Projects["cross-rb"].Project.Services["api"]
	if !exists || api.Port != 3005 || !api.FixedPort {
		t.Fatalf("expected service api (port=3005, fixed_port=true) intact after blocked rollback, got exists=%v svc=%+v", exists, api)
	}

	// Also test when another field keeps the managed file non-empty on rollback.
	otherEnv := map[string]string{"APP_MODE": "prod"}
	if _, err := store.PatchProjectService(ctx, "cross-rb", "api", ServiceSpecPatch{
		Env: &otherEnv,
	}, tok); err != nil {
		t.Fatalf("PatchProjectService(env): %v", err)
	}
	if _, rbErr := safety.RollbackJournal(ctx, dataDir, portOpID, tok); rbErr == nil || !strings.Contains(rbErr.Error(), "已拦截回滚") {
		t.Fatalf("expected cross-layer invalid rollback blocked even when managed file stays non-empty, got %v", rbErr)
	}
	if directErr := replayManagedServicePatch(ctx, journalsAfterPort[0].Steps[0].Payload); safety.ExitCodeOf(directErr) != safety.ExitBlocked {
		t.Fatalf("expected direct replayManagedServicePatch to return ExitBlocked, got %v", directErr)
	}
	snap, diags, reloadErr = store.Reload(ctx)
	if reloadErr != nil || len(diags) != 0 {
		t.Fatalf("Reload after non-empty write rollback block failed: err=%v diags=%+v", reloadErr, diags)
	}
	if got := snap.Projects["cross-rb"].Project.Services["api"]; got.Port != 3005 || got.Env["APP_MODE"] != "prod" {
		t.Fatalf("expected port=3005 and APP_MODE=prod preserved, got %+v", got)
	}
}
