package projects

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"berth/internal/safety"
)

func stubInspectGit(t *testing.T, fn func(ctx context.Context, dir string) (safety.GitRepoStatus, error)) {
	t.Helper()
	orig := inspectGitRepo
	inspectGitRepo = fn
	t.Cleanup(func() { inspectGitRepo = orig })
}

func mustWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestInspectGitCachedHitsAndInvalidatesOnHEAD(t *testing.T) {
	dir := t.TempDir()
	head := filepath.Join(dir, ".git", "HEAD")
	mustWrite(t, head, "ref: refs/heads/main\n")

	var calls atomic.Int32
	stubInspectGit(t, func(ctx context.Context, d string) (safety.GitRepoStatus, error) {
		calls.Add(1)
		return safety.GitRepoStatus{IsGitRepo: true, Branch: "main"}, nil
	})

	m := &Manager{}
	ctx := context.Background()
	if st := m.inspectGitCached(ctx, dir); st.Branch != "main" {
		t.Fatalf("branch = %q", st.Branch)
	}
	m.inspectGitCached(ctx, dir)
	if got := calls.Load(); got != 1 {
		t.Fatalf("第二次应命中缓存，实际调用 %d 次", got)
	}

	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(head, future, future); err != nil {
		t.Fatal(err)
	}
	m.inspectGitCached(ctx, dir)
	if got := calls.Load(); got != 2 {
		t.Fatalf("HEAD 变化后应重新检查，实际调用 %d 次", got)
	}

	m.ClearArtifactCache()
	m.inspectGitCached(ctx, dir)
	if got := calls.Load(); got != 3 {
		t.Fatalf("手动清缓存后应重新检查，实际调用 %d 次", got)
	}
}

func TestInspectGitCachedDoesNotCacheErrors(t *testing.T) {
	dir := t.TempDir()
	mustWrite(t, filepath.Join(dir, ".git", "HEAD"), "ref: refs/heads/main\n")

	var calls atomic.Int32
	stubInspectGit(t, func(ctx context.Context, d string) (safety.GitRepoStatus, error) {
		calls.Add(1)
		return safety.GitRepoStatus{IsGitRepo: true}, errors.New("git status 超时")
	})

	m := &Manager{}
	m.inspectGitCached(context.Background(), dir)
	m.inspectGitCached(context.Background(), dir)
	if got := calls.Load(); got != 2 {
		t.Fatalf("失败结果不应进缓存，实际调用 %d 次", got)
	}
}

func TestResolveGitDirsWorktree(t *testing.T) {
	base := t.TempDir()
	mainGit := filepath.Join(base, "main", ".git")
	wtGit := filepath.Join(mainGit, "worktrees", "wt")
	mustWrite(t, filepath.Join(wtGit, "HEAD"), "ref: refs/heads/feature\n")
	mustWrite(t, filepath.Join(wtGit, "commondir"), "../..\n")
	mustWrite(t, filepath.Join(mainGit, "packed-refs"), "")

	wtDir := filepath.Join(base, "wt")
	mustWrite(t, filepath.Join(wtDir, ".git"), "gitdir: ../main/.git/worktrees/wt\n")

	gitDir, commonDir, ok := resolveGitDirs(wtDir)
	if !ok {
		t.Fatal("worktree 应被识别为仓库")
	}
	if filepath.Clean(gitDir) != filepath.Clean(wtGit) {
		t.Fatalf("gitDir = %q, want %q", gitDir, wtGit)
	}
	if filepath.Clean(commonDir) != filepath.Clean(mainGit) {
		t.Fatalf("commonDir = %q, want %q", commonDir, mainGit)
	}

	key := gitStatusKey(gitDir, commonDir)
	if key.head == 0 {
		t.Fatal("缓存键应读到 worktree 自己的 HEAD")
	}
	if key.packedRefs == 0 {
		t.Fatal("缓存键应读到公共目录下的 packed-refs")
	}
}

func TestResolveGitDirsRejectsNonRepo(t *testing.T) {
	dir := t.TempDir()
	if _, _, ok := resolveGitDirs(dir); ok {
		t.Fatal("没有 .git 的目录不应被识别为仓库")
	}
	mustWrite(t, filepath.Join(dir, ".git"), "not a gitdir line\n")
	if _, _, ok := resolveGitDirs(dir); ok {
		t.Fatal("内容不是 gitdir: 的 .git 文件不应被识别为仓库")
	}
}
