package placement

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func createDummyExe(t *testing.T, dir, name string) string {
	t.Helper()
	filename := name
	content := "#!/bin/sh\nexit 0\n"
	if runtime.GOOS == "windows" {
		filename = name + ".cmd"
		content = "@echo off\r\nexit /b 0\r\n"
	}
	full := filepath.Join(dir, filename)
	if err := os.WriteFile(full, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	return full
}

func TestToolCacheProbeAndCleanupBunCargoGradle(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	homeDir := t.TempDir()
	binDir := t.TempDir()
	trashDir := t.TempDir()

	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	createDummyExe(t, binDir, "bun")
	createDummyExe(t, binDir, "cargo")
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()

	env := newMemEnvStore()
	mgr := NewManager(dataDir, cfg, tel, env, stubMedia{freeGB: 400})
	mgr.homeDir = homeDir

	// 1. 默认 homeDir 路径探测（含无全局 gradle CLI 仅存在 caches 目录的情况）
	defaultBun := filepath.Join(homeDir, ".bun", "install", "cache")
	defaultCargo := filepath.Join(homeDir, ".cargo", "registry", "cache")
	defaultGradle := filepath.Join(homeDir, ".gradle", "caches")
	for _, dir := range []string{defaultBun, defaultCargo, defaultGradle} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "sample.bin"), []byte("cache-bytes"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	statuses, err := mgr.InspectToolCaches(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	byTool := map[string]ToolCacheStatus{}
	for _, st := range statuses {
		byTool[st.Tool] = st
	}
	for tool, wantDir := range map[string]string{
		"bun":    defaultBun,
		"cargo":  defaultCargo,
		"gradle": defaultGradle,
	} {
		st, ok := byTool[tool]
		if !ok || !st.Available {
			t.Fatalf("expected %s to be available in InspectToolCaches, got %+v", tool, st)
		}
		if normPath(st.CacheDir) != normPath(wantDir) {
			t.Fatalf("expected %s cache dir %s, got %s", tool, wantDir, st.CacheDir)
		}
		if st.Bytes <= 0 {
			t.Fatalf("expected %s measured bytes > 0, got %d", tool, st.Bytes)
		}
	}

	// 2. m.env 环境变量覆盖优先于 homeDir 默认路径，并执行回收站清理 + 重建空目录
	customRoot := t.TempDir()
	customBun := filepath.Join(customRoot, "bun-cache")
	customCargoHome := filepath.Join(customRoot, "cargo-home")
	customCargo := filepath.Join(customCargoHome, "registry", "cache")
	customGradleHome := filepath.Join(customRoot, "gradle-home")
	customGradle := filepath.Join(customGradleHome, "caches")

	for _, dir := range []string{customBun, customCargo, customGradle} {
		if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "sub", "item.dat"), []byte("payload"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	env.user["BUN_INSTALL_CACHE_DIR"] = customBun
	env.machine["CARGO_HOME"] = customCargoHome
	env.user["GRADLE_USER_HOME"] = customGradleHome

	for tool, wantDir := range map[string]string{
		"bun":    customBun,
		"cargo":  customCargo,
		"gradle": customGradle,
	} {
		plan, err := mgr.PlanToolCacheCleanup(ctx, tool)
		if err != nil {
			t.Fatalf("PlanToolCacheCleanup(%s) failed: %v", tool, err)
		}
		receipt, err := mgr.ApplyToolCacheCleanup(ctx, plan, safety.ConfirmToken{
			Confirmed:     true,
			IdleConfirmed: true,
			PlanID:        plan.PlanID,
			PlanDigest:    plan.Digest,
		})
		if err != nil {
			t.Fatalf("ApplyToolCacheCleanup(%s) failed: %v", tool, err)
		}
		if receipt["status"] != "ok" || normPath(receipt["cache_dir"].(string)) != normPath(wantDir) {
			t.Fatalf("unexpected receipt for %s: %+v", tool, receipt)
		}
		entries, err := os.ReadDir(wantDir)
		if err != nil {
			t.Fatalf("expected %s dir %s recreated: %v", tool, wantDir, err)
		}
		if len(entries) != 0 {
			t.Fatalf("expected %s dir %s to be empty after trash+recreate, got %v", tool, wantDir, entries)
		}
	}

	trashed, err := os.ReadDir(trashDir)
	if err != nil || len(trashed) != 3 {
		t.Fatalf("expected 3 trashed cache dirs in %s, got %d (err=%v)", trashDir, len(trashed), err)
	}
}

func TestNugetParserProcessMatchingAndCacheSafetyGuards(t *testing.T) {
	parsed := parseNugetHttpCacheOutput("info : http-cache: C:\\Users\\dev\\AppData\\Local\\NuGet\\v3-cache\n")
	if parsed != `C:\Users\dev\AppData\Local\NuGet\v3-cache` {
		t.Fatalf("unexpected parsed nuget cache dir: %q", parsed)
	}

	// 不误拦无关 node 进程，仅拦截精确的构建/包管理进程
	if matchesToolProcess("npm", "node.exe") || matchesToolProcess("pnpm", "node") || matchesToolProcess("bun", "node.exe") {
		t.Fatal("must not treat generic node process as active package manager")
	}
	for _, tc := range []struct {
		tool string
		proc string
	}{
		{"npm", "npm.exe"},
		{"pnpm", "pnpm"},
		{"yarn", "yarn.exe"},
		{"bun", "bun.exe"},
		{"cargo", "cargo.exe"},
		{"cargo", "rustc.exe"},
		{"gradle", "gradle.exe"},
		{"nuget", "dotnet.exe"},
		{"nuget", "nuget.exe"},
	} {
		if !matchesToolProcess(tc.tool, tc.proc) {
			t.Fatalf("expected tool %s to match process %s", tc.tool, tc.proc)
		}
	}

	homeDir := t.TempDir()
	dataDir := t.TempDir()
	if err := validateCacheDirSafe(homeDir, homeDir, dataDir); err == nil {
		t.Fatal("expected validateCacheDirSafe to reject homeDir")
	}
	if err := validateCacheDirSafe(dataDir, homeDir, dataDir); err == nil {
		t.Fatal("expected validateCacheDirSafe to reject dataDir")
	}
	if err := validateCacheDirSafe(filepath.VolumeName(homeDir)+string(os.PathSeparator)+"shallow", homeDir, dataDir); err == nil {
		t.Fatal("expected validateCacheDirSafe to reject shallow single-segment path")
	}
}

func TestApplyWithModeKeepMigrateTrashAndRollback(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	hddDir := filepath.Join(t.TempDir(), "hdd-disk")
	ssdHot := filepath.Join(t.TempDir(), "ssd-hot")
	trashDir := t.TempDir()
	_ = os.MkdirAll(hddDir, 0o755)
	_ = os.MkdirAll(ssdHot, 0o755)

	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()

	env := newMemEnvStore()
	mgr := NewManager(dataDir, cfg, tel, env, stubMedia{hddPrefix: hddDir, freeGB: 350})
	tok := safety.ConfirmToken{Confirmed: true}

	// 1. 非法 mode 报错
	if _, err := mgr.ApplyWithMode(ctx, []string{"uv"}, nil, ssdHot, 200, "invalid-mode", tok); safety.ExitCodeOf(err) != safety.ExitInvalid {
		t.Fatalf("expected invalid error for unknown old_cache_mode, got %v", err)
	}

	// 2. keep 模式：仅改环境变量，保留旧目录与内容
	oldUv := filepath.Join(hddDir, "uv-old")
	_ = os.MkdirAll(oldUv, 0o755)
	_ = os.WriteFile(filepath.Join(oldUv, "keep.bin"), []byte("uv-keep"), 0o644)
	env.user["UV_CACHE_DIR"] = oldUv

	if _, err := mgr.ApplyWithMode(ctx, []string{"uv"}, nil, ssdHot, 200, "keep", tok); err != nil {
		t.Fatalf("ApplyWithMode(keep) failed: %v", err)
	}
	if env.user["UV_CACHE_DIR"] != filepath.Join(ssdHot, "uv") {
		t.Fatalf("expected UV_CACHE_DIR updated, got %s", env.user["UV_CACHE_DIR"])
	}
	if _, err := os.Stat(filepath.Join(oldUv, "keep.bin")); err != nil {
		t.Fatalf("expected oldUv kept intact in keep mode: %v", err)
	}

	// 3. migrate 模式：复制到新盘 + 更新环境变量 + 旧目录移入回收站
	oldNpm := filepath.Join(hddDir, "npm-old")
	_ = os.MkdirAll(filepath.Join(oldNpm, "nested"), 0o755)
	_ = os.WriteFile(filepath.Join(oldNpm, "nested", "pkg.tgz"), []byte("npm-data"), 0o644)
	env.user["npm_config_cache"] = oldNpm

	if _, err := mgr.ApplyWithMode(ctx, []string{"npm"}, nil, ssdHot, 200, "migrate", tok); err != nil {
		t.Fatalf("ApplyWithMode(migrate) failed: %v", err)
	}
	newNpm := filepath.Join(ssdHot, "npm")
	if env.user["npm_config_cache"] != newNpm {
		t.Fatalf("expected npm_config_cache=%s, got %s", newNpm, env.user["npm_config_cache"])
	}
	got, err := os.ReadFile(filepath.Join(newNpm, "nested", "pkg.tgz"))
	if err != nil || string(got) != "npm-data" {
		t.Fatalf("expected migrated file in %s, got %q err=%v", newNpm, got, err)
	}
	if _, err := os.Lstat(oldNpm); !os.IsNotExist(err) {
		t.Fatalf("expected oldNpm moved to trash, still exists: err=%v", err)
	}

	// 4. trash 模式：更新环境变量 + 旧目录直接移入回收站（不复制）
	oldPip := filepath.Join(hddDir, "pip-old")
	_ = os.MkdirAll(oldPip, 0o755)
	_ = os.WriteFile(filepath.Join(oldPip, "wheel.whl"), []byte("pip-data"), 0o644)
	env.user["PIP_CACHE_DIR"] = oldPip

	if _, err := mgr.ApplyWithMode(ctx, []string{"pip"}, nil, ssdHot, 200, "trash", tok); err != nil {
		t.Fatalf("ApplyWithMode(trash) failed: %v", err)
	}
	newPip := filepath.Join(ssdHot, "pip")
	if env.user["PIP_CACHE_DIR"] != newPip {
		t.Fatalf("expected PIP_CACHE_DIR=%s, got %s", newPip, env.user["PIP_CACHE_DIR"])
	}
	if _, err := os.Lstat(oldPip); !os.IsNotExist(err) {
		t.Fatalf("expected oldPip moved to trash, still exists: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(newPip, "wheel.whl")); !os.IsNotExist(err) {
		t.Fatalf("trash mode should not copy old cache to %s", newPip)
	}

	// 5. migrate 失败回滚：trash 阶段失败时，环境变量回滚、目标新目录清除、旧目录完好
	oldYarn := filepath.Join(hddDir, "yarn-old")
	_ = os.MkdirAll(oldYarn, 0o755)
	_ = os.WriteFile(filepath.Join(oldYarn, "y.tgz"), []byte("yarn-data"), 0o644)
	env.user["YARN_CACHE_FOLDER"] = oldYarn

	safety.SetTxStepFailHook(func(kind, target string) error {
		if kind == "cache_trash_old" && strings.Contains(strings.ToLower(target), "yarn-old") {
			return safety.NewBlockedError("injected", "模拟回收旧目录失败")
		}
		return nil
	})
	_, err = mgr.ApplyWithMode(ctx, []string{"yarn"}, nil, ssdHot, 200, "migrate", tok)
	safety.SetTxStepFailHook(nil)
	if err == nil {
		t.Fatal("expected ApplyWithMode(migrate) to fail when cache_trash_old fails")
	}
	if env.user["YARN_CACHE_FOLDER"] != oldYarn {
		t.Fatalf("expected YARN_CACHE_FOLDER rolled back to %s, got %s", oldYarn, env.user["YARN_CACHE_FOLDER"])
	}
	if _, err := os.Stat(filepath.Join(ssdHot, "yarn")); !os.IsNotExist(err) {
		t.Fatal("expected copied target dir rolled back when migrate fails")
	}
	if _, err := os.Stat(filepath.Join(oldYarn, "y.tgz")); err != nil {
		t.Fatalf("expected oldYarn intact after rollback: %v", err)
	}

	// 6. 任务登记占用拦截 migrate/trash
	projDir := t.TempDir()
	_, err = mgr.RegisterTask(ctx, TaskRegistration{
		TaskID:  "active-cache-lock",
		Project: projDir,
		Paths:   []string{oldYarn},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApplyWithMode(ctx, []string{"yarn"}, nil, ssdHot, 200, "trash", tok); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected active task claim to block trash mode, got %v", err)
	}
}
