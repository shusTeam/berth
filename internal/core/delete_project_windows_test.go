package core

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
)

// 在干净仓库夹具上执行完整删除生命周期（镜像备份 + 移入回收站）。
// Windows 上 Git 子进程、扫描器或守护进程自身一旦在目录树内遗留句柄，
// os.Rename 会以 "being used by another process" 失败；本测试锁定该回归。
func TestDeleteProjectLifecycleTrashesCleanRepo(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("目录占用复现仅针对 Windows")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("需要 git")
	}
	ctx := context.Background()
	dataDir := t.TempDir()
	home := t.TempDir()
	trashDir := filepath.Join(t.TempDir(), "trash")
	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	eng, err := NewEngine(EngineOptions{DataDir: dataDir, HomeDir: home, BinDir: home})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()

	projectsRoot := filepath.Join(dataDir, "projects-src")
	repoDir := filepath.Join(projectsRoot, "clean-app")
	if err := os.MkdirAll(repoDir, 0o700); err != nil {
		t.Fatal(err)
	}
	gitRun := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = repoDir
		cmd.Env = safety.CleanGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s %v", args, out, err)
		}
	}
	gitRun("init")
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("# clean-app\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	gitRun("add", ".")
	gitRun("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init")
	bare := filepath.Join(t.TempDir(), "clean-app.git")
	bareInit := exec.Command("git", "init", "--bare", bare)
	bareInit.Env = safety.CleanGitEnv()
	if out, err := bareInit.CombinedOutput(); err != nil {
		t.Fatalf("git init --bare: %s %v", out, err)
	}
	gitRun("remote", "add", "origin", bare)
	gitRun("push", "-u", "origin", "HEAD")

	projectConfig := fmt.Sprintf("schema=1\nid=%q\nname=%q\nlocal_path=%q\n", "clean-app", "clean-app", repoDir)
	if _, _, err := eng.Config.ImportProject(ctx, config.LayerManaged, []byte(projectConfig), safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatal(err)
	}

	// 让引擎的后台扫描（服务枚举、产物测量、端口扫描）真正跑起来，
	// 复现删除与扫描并发的真实时序。
	time.Sleep(1500 * time.Millisecond)

	run, err := eng.DeleteProjectLifecycle(ctx, DeleteProjectOptions{
		ProjectID:    "clean-app",
		MirrorBackup: true,
		TrashLocal:   true,
		Confirm:      safety.ConfirmToken{Confirmed: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(30 * time.Second)
	for {
		cur, gErr := eng.Actions.Get(run.ID)
		if gErr == nil && cur.Status != "running" {
			if cur.Status != "succeeded" {
				t.Fatalf("删除运行终态为 %s: %s", cur.Status, cur.Error)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("删除运行超时未结束")
		}
		time.Sleep(120 * time.Millisecond)
	}
	if _, err := os.Lstat(repoDir); !os.IsNotExist(err) {
		t.Fatalf("原目录仍存在: %v", err)
	}
	entries, err := os.ReadDir(trashDir)
	if err != nil || len(entries) == 0 {
		t.Fatalf("回收站为空: %v", err)
	}
	if !strings.HasPrefix(entries[0].Name(), "clean-app") {
		t.Fatalf("回收站内容不符合预期: %s", entries[0].Name())
	}
}
