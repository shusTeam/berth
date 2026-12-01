package projects

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"berth/internal/safety"
)

func TestSelectedCommitKeepsUnrelatedIndex(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git unavailable")
	}
	root := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		cmd.Env = safety.CleanGitEnv()
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, output)
		}
		return string(output)
	}
	write := func(name, data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	git("init", "--quiet")
	git("config", "user.name", "Berth Test")
	git("config", "user.email", "test@example.invalid")
	git("config", "core.autocrlf", "false")
	write("keep.txt", "initial\n")
	write("旧 名.txt", "rename me\n")
	git("add", "--all")
	git("commit", "-m", "initial")
	write("keep.txt", "staged elsewhere\n")
	git("add", "--", "keep.txt")
	git("mv", "旧 名.txt", "新 名.txt")
	write("新文件 中文.txt", "selected\n")
	manager := Manager{dataDir: t.TempDir()}
	head, err := manager.CommitGitChanges(context.Background(), root, []string{"新 名.txt", "新文件 中文.txt"}, "测试 Unicode", safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(head) != 40 {
		t.Fatalf("unexpected object ID %q", head)
	}
	if got := git("diff", "--cached", "--name-only"); strings.TrimSpace(got) != "keep.txt" {
		t.Fatalf("index changed: %q", got)
	}
	if got := git("show", "HEAD:keep.txt"); got != "initial\n" {
		t.Fatalf("unselected file was committed: %q", got)
	}
	if got := git("show", "HEAD:新文件 中文.txt"); got != "selected\n" {
		t.Fatalf("selected Unicode file was not committed: %q", got)
	}
	if got := git("show", "HEAD:新 名.txt"); got != "rename me\n" {
		t.Fatalf("rename was not committed: %q", got)
	}
}

func TestSelectedByteRepairReplaysJournal(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git unavailable")
	}
	ctx := context.Background()
	root := t.TempDir()
	manager := Manager{dataDir: t.TempDir()}
	for _, args := range [][]string{{"init", "--quiet"}, {"config", "core.autocrlf", "false"}} {
		if _, err := runGitOut(ctx, root, 4*time.Second, args...); err != nil {
			t.Fatal(err)
		}
	}
	name := "带 BOM.ts"
	file := filepath.Join(root, name)
	original := []byte("\xef\xbb\xbfconst x = 1;\r\n")
	if err := os.WriteFile(file, original, 0o600); err != nil {
		t.Fatal(err)
	}
	tok := safety.ConfirmToken{Confirmed: true}
	if _, err := manager.FixWindowsGitIssues(ctx, root, []string{name}, tok); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(file); err != nil || !bytes.Equal(got, original[3:]) {
		t.Fatalf("unexpected bytes after repair: %q (%v)", got, err)
	}
	records, err := safety.ListJournals(manager.dataDir, 10)
	if err != nil || len(records) != 1 {
		t.Fatalf("missing repair journal: %v (%v)", records, err)
	}
	if _, err := safety.RollbackJournal(ctx, manager.dataDir, records[0].OperationID, tok); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(file); err != nil || !bytes.Equal(got, original) {
		t.Fatalf("journal did not restore original bytes: %q (%v)", got, err)
	}
}

func TestSyncGitRemoteReportsActualResult(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git unavailable")
	}
	base := t.TempDir()
	git := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = safety.CleanGitEnv()
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, output)
		}
	}
	commit := func(dir, name string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		git(dir, "add", "--all")
		git(dir, "commit", "-m", name)
	}
	remote := filepath.Join(base, "remote.git")
	git(base, "init", "--quiet", "--bare", "--initial-branch=main", remote)
	clones := map[string]string{}
	for _, name := range []string{"a", "b"} {
		dir := filepath.Join(base, name)
		git(base, "clone", "--quiet", remote, dir)
		git(dir, "config", "user.name", "Berth Test")
		git(dir, "config", "user.email", "test@example.invalid")
		git(dir, "checkout", "--quiet", "-B", "main")
		clones[name] = dir
	}
	commit(clones["a"], "one")
	git(clones["a"], "push", "--quiet", "-u", "origin", "main")
	git(clones["b"], "pull", "--quiet", "origin", "main")
	git(clones["b"], "branch", "--set-upstream-to=origin/main")

	manager := Manager{dataDir: t.TempDir()}
	run := func(dir, mode string) string {
		t.Helper()
		result, err := manager.SyncGitRemote(context.Background(), dir, mode, safety.ConfirmToken{Confirmed: true})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if got := run(clones["a"], "push"); got != "远端已是最新，没有需要推送的提交" {
		t.Fatalf("idle push: %q", got)
	}
	commit(clones["a"], "two")
	commit(clones["a"], "three")
	if got := run(clones["a"], "push"); got != "已推送 2 个提交" {
		t.Fatalf("push: %q", got)
	}
	if got := run(clones["b"], "pull"); got != "已快进 2 个提交" {
		t.Fatalf("pull: %q", got)
	}
	if got := run(clones["b"], "pull"); got != "已是最新，没有新提交" {
		t.Fatalf("idle pull: %q", got)
	}
	commit(clones["b"], "diverged")
	commit(clones["a"], "four")
	run(clones["a"], "push")
	if _, err := manager.SyncGitRemote(context.Background(), clones["b"], "pull", safety.ConfirmToken{Confirmed: true}); err == nil {
		t.Fatal("diverged fast-forward pull must fail")
	}
}
