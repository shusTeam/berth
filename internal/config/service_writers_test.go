package config

import (
	"context"
	"os"
	"path/filepath"
	"strings"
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
