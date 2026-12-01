package projects

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/config"
	"berth/internal/safety"
)

func initTempGitRepo(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "demo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.name", "Berth Tester"},
		{"config", "user.email", "tester@berth.local"},
	} {
		if _, err := runGitOut(ctx, dir, 5e9, args...); err != nil {
			t.Fatalf("git %v 失败: %v", args, err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, ".gitignore"), []byte(".env.local\nnode_modules/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pnpm-lock.yaml"), []byte("lockfileVersion: 9\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, dir, 5e9, "add", "."); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, dir, 5e9, "commit", "-m", "init"); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestManagedWorktreeLifecycleAndSharedDirs(t *testing.T) {
	mainDir := initTempGitRepo(t)
	dataDir := t.TempDir()
	mgr := &Manager{dataDir: dataDir}
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}

	// 准备主工作区的未跟踪 .env.local 与共享依赖目录
	if err := os.WriteFile(filepath.Join(mainDir, ".env.local"), []byte("PORT=5173\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mainNodeModules := filepath.Join(mainDir, "node_modules")
	if err := os.MkdirAll(mainNodeModules, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mainNodeModules, "marker.txt"), []byte("shared-ok"), 0o644); err != nil {
		t.Fatal(err)
	}

	globalCfg := config.EffectiveWorktreePolicy{
		Enabled:         true,
		CopyFiles:       []string{".env", ".env.local", ".env.*.local"},
		PortStride:      100,
		DetectUnmanaged: true,
	}
	projCfg := config.ProjectWorktreeSpec{
		SharedDirs: []string{"node_modules"},
		Env: map[string]string{
			"DB_SCHEMA": "{{project}}_{{slug}}_{{slot}}",
		},
	}

	wt, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "feat-ui",
		Branch:       "feat/ui",
		CreateBranch: true,
	}, globalCfg, projCfg, tok)
	if err != nil {
		t.Fatalf("CreateWorktree 失败: %v", err)
	}
	if !wt.Managed || wt.Slot != 1 || wt.PortOffset != 100 {
		t.Fatalf("受管工作树属性异常: %+v", wt)
	}
	if wt.Env["DB_SCHEMA"] != "demo_feat-ui_1" || wt.Env["BERTH_WORKTREE_SLOT"] != "1" {
		t.Fatalf("环境变量渲染异常: %+v", wt.Env)
	}
	// 验证 .env.local 已复制
	envBytes, err := os.ReadFile(filepath.Join(wt.Path, ".env.local"))
	if err != nil || string(envBytes) != "PORT=5173\n" {
		t.Fatalf(".env.local 未正确复制: %v %q", err, string(envBytes))
	}
	// 验证 node_modules 已通过链接共享
	markerBytes, err := os.ReadFile(filepath.Join(wt.Path, "node_modules", "marker.txt"))
	if err != nil || string(markerBytes) != "shared-ok" {
		t.Fatalf("node_modules 未正确共享: %v %q", err, string(markerBytes))
	}

	// 修改 worktree 的 lockfile 触发漂移检测
	if err := os.WriteFile(filepath.Join(wt.Path, "pnpm-lock.yaml"), []byte("lockfileVersion: 9\n# changed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	list, err := mgr.ListWorktrees(ctx, "demo", mainDir, globalCfg, projCfg)
	if err != nil || len(list) != 2 {
		t.Fatalf("ListWorktrees 异常: %v len=%d", err, len(list))
	}
	if !list[1].LockfileDrifted {
		t.Fatalf("期望检测到 lockfile 漂移: %+v", list[1])
	}

	// 脱离共享目录后，主工作区原文件必须完好无损
	if err := mgr.DetachWorktreeSharedDir(ctx, wt.Path, "node_modules", tok); err != nil {
		t.Fatalf("DetachWorktreeSharedDir 失败: %v", err)
	}
	if _, err := os.Stat(filepath.Join(mainNodeModules, "marker.txt")); err != nil {
		t.Fatalf("脱离共享目录不应影响主工作区: %v", err)
	}

	// 存在未提交改动时非强制删除必须被拦截
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wt.Path, false, false, globalCfg, projCfg, tok); err == nil {
		t.Fatalf("脏工作树应拦截非强制删除")
	}

	// 恢复 lockfile 后强制清理（本地测试仓库无 remote，新分支默认算 unpushed）
	if err := os.WriteFile(filepath.Join(wt.Path, "pnpm-lock.yaml"), []byte("lockfileVersion: 9\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wt.Path, true, true, globalCfg, projCfg, tok); err != nil {
		t.Fatalf("RemoveWorktree 失败: %v", err)
	}
	if _, err := os.Stat(filepath.Join(mainNodeModules, "marker.txt")); err != nil {
		t.Fatalf("删除工作树后主工作区依赖目录必须保持完好: %v", err)
	}
}

func TestGitWorkbenchDiffStageBranchStash(t *testing.T) {
	dir := initTempGitRepo(t)
	mgr := &Manager{dataDir: t.TempDir()}
	ctx := context.Background()
	tok := safety.ConfirmToken{Confirmed: true}

	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# demo\nline2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	diff, err := mgr.GetGitFileDiff(ctx, dir, "README.md", false)
	if err != nil || !strings.Contains(diff.Patch, "+line2") {
		t.Fatalf("未暂存 diff 异常: %v %+v", err, diff)
	}

	if err := mgr.StageGitFiles(ctx, dir, []string{"README.md"}, tok); err != nil {
		t.Fatalf("StageGitFiles 失败: %v", err)
	}
	stagedDiff, err := mgr.GetGitFileDiff(ctx, dir, "README.md", true)
	if err != nil || !strings.Contains(stagedDiff.Patch, "+line2") {
		t.Fatalf("已暂存 diff 异常: %v %+v", err, stagedDiff)
	}

	if err := mgr.UnstageGitFiles(ctx, dir, []string{"README.md"}, tok); err != nil {
		t.Fatalf("UnstageGitFiles 失败: %v", err)
	}
	if err := mgr.StashGitChanges(ctx, dir, "wip", true, tok); err != nil {
		t.Fatalf("StashGitChanges 失败: %v", err)
	}
	stashes, err := mgr.ListGitStashes(ctx, dir)
	if err != nil || len(stashes) != 1 || stashes[0].Message != "wip" {
		t.Fatalf("ListGitStashes 异常: %v %+v", err, stashes)
	}
	if err := mgr.ApplyGitStash(ctx, dir, stashes[0].Ref, "pop", tok); err != nil {
		t.Fatalf("ApplyGitStash pop 失败: %v", err)
	}

	if err := mgr.CheckoutGitBranch(ctx, dir, "dev", true, "", tok); err != nil {
		t.Fatalf("CheckoutGitBranch 失败: %v", err)
	}
	branches, err := mgr.ListGitBranches(ctx, dir)
	if err != nil || len(branches) < 2 {
		t.Fatalf("ListGitBranches 异常: %v %+v", err, branches)
	}
}
