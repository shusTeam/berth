package projects

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"berth/internal/safety"
)

func TestInspectGitGraphAndCommit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git unavailable")
	}

	root := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		cmd.Env = safety.CleanGitEnv()
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	git("init", "--quiet")
	git("config", "user.name", "Berth Graph Test")
	git("config", "user.email", "graph@example.invalid")
	git("config", "core.autocrlf", "false")
	git("checkout", "-B", "main")

	write("README.md", "# Berth\n")
	git("add", "--all")
	git("commit", "-m", "chore: init repo")
	initHash := git("rev-parse", "HEAD")

	git("checkout", "-b", "feature/db")
	write("db.sql", "CREATE TABLE items (id INT PRIMARY KEY);\nINSERT INTO items VALUES (1);\n")
	git("add", "--all")
	git("commit", "-m", "feat: add schema")
	featureHash := git("rev-parse", "HEAD")

	git("checkout", "main")
	write("app.go", "package main\nfunc main() {}\n")
	git("add", "--all")
	git("commit", "-m", "feat: add main")
	mainHash := git("rev-parse", "HEAD")

	git("merge", "--no-ff", "feature/db", "-m", "merge: feature/db into main")
	mergeHash := git("rev-parse", "HEAD")

	mgr := Manager{dataDir: t.TempDir()}
	ctx := context.Background()

	nodes, err := mgr.InspectGitGraph(ctx, root, "", 40)
	if err != nil {
		t.Fatalf("InspectGitGraph failed: %v", err)
	}
	if len(nodes) != 4 {
		t.Fatalf("expected 4 commits, got %d", len(nodes))
	}

	byHash := map[string]GitCommitNode{}
	for _, n := range nodes {
		byHash[n.Hash] = n
	}

	mergeNode, ok := byHash[mergeHash]
	if !ok {
		t.Fatalf("merge commit %s missing from graph", mergeHash)
	}
	if len(mergeNode.Parents) != 2 || mergeNode.Parents[0] != mainHash || mergeNode.Parents[1] != featureHash {
		t.Fatalf("unexpected merge parents: %#v (want [%s, %s])", mergeNode.Parents, mainHash, featureHash)
	}
	hasMainRef := false
	for _, r := range mergeNode.Refs {
		if strings.Contains(r, "main") {
			hasMainRef = true
		}
	}
	if !hasMainRef {
		t.Fatalf("expected main ref on merge commit, got %#v", mergeNode.Refs)
	}

	initNode := byHash[initHash]
	if initNode.Parents == nil || len(initNode.Parents) != 0 {
		t.Fatalf("expected non-nil empty parents slice for root commit, got %#v", initNode.Parents)
	}

	limited, err := mgr.InspectGitGraph(ctx, root, "main", 2)
	if err != nil {
		t.Fatalf("InspectGitGraph limited failed: %v", err)
	}
	if len(limited) != 2 {
		t.Fatalf("expected 2 commits with limit=2, got %d", len(limited))
	}

	detail, err := mgr.InspectGitCommit(ctx, root, featureHash)
	if err != nil {
		t.Fatalf("InspectGitCommit failed: %v", err)
	}
	if detail.Hash != featureHash || detail.Subject != "feat: add schema" {
		t.Fatalf("unexpected detail meta: %+v", detail)
	}
	if len(detail.Files) != 1 || detail.Files[0].Path != "db.sql" || detail.Files[0].Additions != 2 || detail.Files[0].Status != "A" {
		t.Fatalf("unexpected file stats: %+v", detail.Files)
	}
	if !strings.Contains(detail.Patch, "+CREATE TABLE items") {
		t.Fatalf("expected patch to contain SQL diff, got %q", detail.Patch)
	}

	// 验证超过 256 KiB 的多字节 UTF-8 patch 安全截断且不破坏字符边界
	bigContent := strings.Repeat("中文日志输出一行内容\n", 12000)
	write("big.txt", bigContent)
	git("add", "--all")
	git("commit", "-m", "test: large utf8 patch")
	bigHash := git("rev-parse", "HEAD")

	bigDetail, err := mgr.InspectGitCommit(ctx, root, bigHash)
	if err != nil {
		t.Fatalf("InspectGitCommit large failed: %v", err)
	}
	if !bigDetail.Truncated {
		t.Fatal("expected large patch to set Truncated=true")
	}
	if len(bigDetail.Patch) > maxCommitPatchBytes {
		t.Fatalf("patch exceeded limit: %d > %d", len(bigDetail.Patch), maxCommitPatchBytes)
	}
	if !utf8.ValidString(bigDetail.Patch) {
		t.Fatal("truncated patch broke UTF-8 boundary")
	}

	// 验证分支与哈希注入防护
	for _, badBranch := range []string{"--exec=calc", "-n1", "main\n--all", "bad\x00ref"} {
		if _, err := mgr.InspectGitGraph(ctx, root, badBranch, 10); err == nil {
			t.Fatalf("expected InspectGitGraph to reject branch %q", badBranch)
		}
	}
	for _, badHash := range []string{"", "abc", "--output=/tmp/pwn", "HEAD", "1234;whoami", strings.Repeat("a", 41)} {
		if _, err := mgr.InspectGitCommit(ctx, root, badHash); err == nil {
			t.Fatalf("expected InspectGitCommit to reject hash %q", badHash)
		}
	}
}
