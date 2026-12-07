package projects

import (
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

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
	trashDir := filepath.Join(t.TempDir(), "trash")
	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })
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
	if !wt.Managed || wt.Slot != 1 || wt.PortOffset != 100 || wt.ID == "" {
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

	// 存在未提交改动时无论 force 是否为 true 都必须被拦截
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wt.Path, false, false, globalCfg, projCfg, tok); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("脏工作树应拦截非强制删除, got %v", err)
	}
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wt.Path, false, true, globalCfg, projCfg, tok); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("脏工作树即使传 force=true 也必须被拦截, got %v", err)
	}

	// 恢复 lockfile 后仍无 remote（算 unpushed），force=true 也必须被拦截
	if _, err := runGitOut(ctx, wt.Path, 5*time.Second, "checkout", "--", "pnpm-lock.yaml"); err != nil {
		t.Fatal(err)
	}
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wt.Path, true, true, globalCfg, projCfg, tok); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("存在未推送提交时即使传 force=true 也必须被拦截, got %v", err)
	}

	// 推送到远端后工作树干净且无未推送提交，正常清理
	bareDir := filepath.Join(t.TempDir(), "remote.git")
	if _, err := runGitOut(ctx, filepath.Dir(bareDir), 5e9, "init", "--bare", bareDir); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, mainDir, 5e9, "remote", "add", "origin", bareDir); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, mainDir, 5e9, "push", "-u", "origin", "main"); err != nil {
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
	if len(branches) < 2 {
		t.Fatalf("ListGitBranches 异常: %v %+v", err, branches)
	}
}

func initPushedGitRepoForWorktreeTests(t *testing.T) (mainDir, bareDir string) {
	t.Helper()
	ctx := context.Background()
	bareDir = filepath.Join(t.TempDir(), "remote.git")
	if _, err := runGitOut(ctx, filepath.Dir(bareDir), 5e9, "init", "--bare", bareDir); err != nil {
		t.Fatalf("git init --bare: %v", err)
	}
	mainDir = initTempGitRepo(t)
	if _, err := runGitOut(ctx, mainDir, 5e9, "remote", "add", "origin", bareDir); err != nil {
		t.Fatalf("git remote add: %v", err)
	}
	if _, err := runGitOut(ctx, mainDir, 5e9, "push", "-u", "origin", "main"); err != nil {
		t.Fatalf("git push: %v", err)
	}
	return mainDir, bareDir
}

func TestWorktreeSafeTrashRollbackAndStableID(t *testing.T) {
	ctx := context.Background()
	mainDir, _ := initPushedGitRepoForWorktreeTests(t)
	dataDir := t.TempDir()
	trashDir := filepath.Join(t.TempDir(), "trash")
	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	mgr := &Manager{dataDir: dataDir}
	tok := safety.ConfirmToken{Confirmed: true}

	if err := os.WriteFile(filepath.Join(mainDir, ".env.local"), []byte("APP_ENV=local\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mainShared := filepath.Join(mainDir, "node_modules")
	if err := os.MkdirAll(mainShared, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mainShared, "pkg.txt"), []byte("shared-pkg"), 0o644); err != nil {
		t.Fatal(err)
	}

	globalCfg := config.EffectiveWorktreePolicy{
		Enabled:    true,
		CopyFiles:  []string{".env", ".env.local", ".env.*.local"},
		PortStride: 100,
	}
	projCfg := config.ProjectWorktreeSpec{
		SharedDirs: []string{"node_modules"},
	}

	// 1. Create worktree, write dirty file, verify RollbackJournal blocks and preserves dirty file.
	wtDirty, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "feat-dirty-rb",
		Branch:       "feat/dirty-rb",
		CreateBranch: true,
	}, globalCfg, projCfg, tok)
	if err != nil {
		t.Fatalf("CreateWorktree dirty test: %v", err)
	}
	if wtDirty.ID == "" {
		t.Fatalf("expected non-empty WorktreeInfo.ID")
	}
	// Verify WorktreeInfo.ID matches ListWorktrees ID and ResolveWorktree matches by ID, path, and empty id.
	simpleTrees, err := ListWorktrees(ctx, mainDir, false)
	if err != nil {
		t.Fatalf("ListWorktrees: %v", err)
	}
	var foundID string
	for _, st := range simpleTrees {
		if normalizeKey(st.Path) == normalizeKey(wtDirty.Path) {
			foundID = st.ID
			break
		}
	}
	if foundID == "" || foundID != wtDirty.ID {
		t.Fatalf("expected WorktreeInfo.ID %q == ListWorktrees ID %q", wtDirty.ID, foundID)
	}
	if resolvedByID, err := ResolveWorktree(ctx, mainDir, wtDirty.ID); err != nil || normalizeKey(resolvedByID.Path) != normalizeKey(wtDirty.Path) {
		t.Fatalf("ResolveWorktree by ID failed: %+v err=%v", resolvedByID, err)
	}
	if resolvedByPath, err := ResolveWorktree(ctx, mainDir, wtDirty.Path); err != nil || resolvedByPath.ID != wtDirty.ID {
		t.Fatalf("ResolveWorktree by Path failed: %+v err=%v", resolvedByPath, err)
	}
	if resolvedMain, err := ResolveWorktree(ctx, mainDir, ""); err != nil || normalizeKey(resolvedMain.Path) != normalizeKey(mainDir) {
		t.Fatalf("ResolveWorktree empty id failed: %+v err=%v", resolvedMain, err)
	}

	dirtyFile := filepath.Join(wtDirty.Path, "unsaved-notes.txt")
	if err := os.WriteFile(dirtyFile, []byte("important uncommitted work"), 0o644); err != nil {
		t.Fatal(err)
	}
	journals, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 {
		t.Fatalf("ListJournals: %v", err)
	}
	if !journals[0].Undoable {
		t.Fatalf("expected CreateWorktree journal to be Undoable, got %+v", journals[0])
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err == nil {
		t.Fatalf("expected RollbackJournal on dirty worktree to be blocked")
	}
	if raw, err := os.ReadFile(dirtyFile); err != nil || string(raw) != "important uncommitted work" {
		t.Fatalf("expected dirty file to be preserved when rollback is blocked, got %q err=%v", string(raw), err)
	}

	// 2. Clean RemoveWorktree moves the worktree directory into TestTrashSink rather than permanently deleting it.
	wtClean, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "feat-clean-trash",
		Branch:       "feat/clean-trash",
		CreateBranch: true,
	}, globalCfg, projCfg, tok)
	if err != nil {
		t.Fatalf("CreateWorktree clean test: %v", err)
	}
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wtClean.Path, false, false, globalCfg, projCfg, tok); err != nil {
		t.Fatalf("RemoveWorktree clean failed: %v", err)
	}
	if _, err := os.Lstat(wtClean.Path); !os.IsNotExist(err) {
		t.Fatalf("expected removed worktree path to be gone from original location, err=%v", err)
	}
	trashEntries, err := os.ReadDir(trashDir)
	if err != nil || len(trashEntries) == 0 {
		t.Fatalf("expected worktree directory in TestTrashSink, entries=%v err=%v", trashEntries, err)
	}
	foundTrashedWt := false
	for _, e := range trashEntries {
		if strings.HasPrefix(e.Name(), "feat-clean-trash-") {
			if _, serr := os.Stat(filepath.Join(trashDir, e.Name(), ".env.local")); serr == nil {
				foundTrashedWt = true
			}
			// Ensure shared node_modules was detached rather than trashed into TrashSink.
			if _, serr := os.Lstat(filepath.Join(trashDir, e.Name(), "node_modules")); serr == nil {
				t.Fatalf("shared directory link should have been detached before moving worktree to Trash")
			}
		}
	}
	if !foundTrashedWt {
		t.Fatalf("expected trashed feat-clean-trash directory with .env.local in %s, got %v", trashDir, trashEntries)
	}
	if raw, err := os.ReadFile(filepath.Join(mainShared, "pkg.txt")); err != nil || string(raw) != "shared-pkg" {
		t.Fatalf("expected main repo shared directory intact after worktree trash, got %q err=%v", string(raw), err)
	}

	// 3. Clean CreateWorktree rolled back via RollbackJournal also moves worktree to TrashSink and cleans slot.
	wtCleanRB, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "feat-clean-rb",
		Branch:       "feat/clean-rb",
		CreateBranch: true,
	}, globalCfg, projCfg, tok)
	if err != nil {
		t.Fatalf("CreateWorktree clean rollback test: %v", err)
	}
	journals, err = safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 {
		t.Fatalf("ListJournals: %v", err)
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("RollbackJournal clean worktree failed: %v", err)
	}
	if _, err := os.Lstat(wtCleanRB.Path); !os.IsNotExist(err) {
		t.Fatalf("expected rolled-back clean worktree to be moved out of %s", wtCleanRB.Path)
	}
	managedRoot := ResolveWorktreeRoot("demo", mainDir, globalCfg, projCfg)
	if slots := loadWorktreeSlots(managedRoot); slots["feat-clean-rb"] != 0 {
		t.Fatalf("expected slot feat-clean-rb removed after rollback, got %+v", slots)
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "rev-parse", "--verify", "--quiet", "refs/heads/feat/clean-rb"); err == nil {
		t.Fatalf("expected newly created branch feat/clean-rb deleted when rolled back at ExpectedHeadSHA")
	}
	if raw, err := os.ReadFile(filepath.Join(mainShared, "pkg.txt")); err != nil || string(raw) != "shared-pkg" {
		t.Fatalf("expected main repo shared directory intact after rollback, got %q err=%v", string(raw), err)
	}
}

func TestCreateWorktreeConcurrentSerializesSlotsAndPersistsBoth(t *testing.T) {
	ctx := context.Background()
	mainDir, _ := initPushedGitRepoForWorktreeTests(t)
	dataDir := t.TempDir()
	trashDir := filepath.Join(t.TempDir(), "trash")
	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	mgr := &Manager{dataDir: dataDir}
	tok := safety.ConfirmToken{Confirmed: true}
	globalCfg := config.EffectiveWorktreePolicy{Enabled: true, PortStride: 100}
	projCfg := config.ProjectWorktreeSpec{}

	start := make(chan struct{})
	var wg sync.WaitGroup
	results := make(chan WorktreeInfo, 2)
	errs := make(chan error, 2)

	for _, spec := range []struct {
		slug   string
		branch string
	}{
		{slug: "wt-alpha", branch: "feat/alpha"},
		{slug: "wt-beta", branch: "feat/beta"},
	} {
		spec := spec
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			wt, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
				Slug:         spec.slug,
				Branch:       spec.branch,
				CreateBranch: true,
			}, globalCfg, projCfg, tok)
			if err != nil {
				errs <- err
				return
			}
			results <- wt
		}()
	}

	close(start)
	wg.Wait()
	close(errs)
	close(results)

	for err := range errs {
		t.Fatalf("concurrent CreateWorktree failed: %v", err)
	}

	seenSlots := map[int]bool{}
	for wt := range results {
		seenSlots[wt.Slot] = true
	}
	if !seenSlots[1] || !seenSlots[2] {
		t.Fatalf("expected distinct slots 1 and 2, got %+v", seenSlots)
	}

	managedRoot := ResolveWorktreeRoot("demo", mainDir, globalCfg, projCfg)
	slots := loadWorktreeSlots(managedRoot)
	if slots["wt-alpha"] == 0 || slots["wt-beta"] == 0 || slots["wt-alpha"] == slots["wt-beta"] {
		t.Fatalf("expected both distinct slots persisted in .berth-slots.json, got %+v", slots)
	}
}

func TestCreateWorktreeBranchPreservationAndFailureCompensation(t *testing.T) {
	ctx := context.Background()
	mainDir, _ := initPushedGitRepoForWorktreeTests(t)
	dataDir := t.TempDir()
	trashDir := filepath.Join(t.TempDir(), "trash")
	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	mgr := &Manager{dataDir: dataDir}
	tok := safety.ConfirmToken{Confirmed: true}
	globalCfg := config.EffectiveWorktreePolicy{Enabled: true, PortStride: 100}

	// 1. Existing branch (CreateBranch=false): RollbackJournal preserves the pre-existing branch.
	if err := mgr.CheckoutGitBranch(ctx, mainDir, "feat/existing", true, "", tok); err != nil {
		t.Fatal(err)
	}
	if err := mgr.CheckoutGitBranch(ctx, mainDir, "main", false, "", tok); err != nil {
		t.Fatal(err)
	}
	wtExisting, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "wt-existing",
		Branch:       "feat/existing",
		CreateBranch: false,
	}, globalCfg, config.ProjectWorktreeSpec{}, tok)
	if err != nil {
		t.Fatalf("CreateWorktree existing branch: %v", err)
	}
	journals, _ := safety.ListJournals(dataDir, 10)
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("RollbackJournal existing branch: %v", err)
	}
	if _, err := os.Lstat(wtExisting.Path); !os.IsNotExist(err) {
		t.Fatalf("expected worktree directory removed")
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "rev-parse", "--verify", "--quiet", "refs/heads/feat/existing"); err != nil {
		t.Fatalf("expected pre-existing branch feat/existing NOT deleted on rollback")
	}

	// 2. CreatedBranch=true, branch moves to a new pushed commit (tip != ExpectedHeadSHA): branch MUST NOT be deleted.
	wtMoved, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "wt-moved",
		Branch:       "feat/moved",
		CreateBranch: true,
	}, globalCfg, config.ProjectWorktreeSpec{}, tok)
	if err != nil {
		t.Fatalf("CreateWorktree moved branch: %v", err)
	}
	journals, _ = safety.ListJournals(dataDir, 10)
	movedJournalID := journals[0].OperationID
	if err := os.WriteFile(filepath.Join(wtMoved.Path, "extra.txt"), []byte("new commit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, wtMoved.Path, 5*time.Second, "add", "extra.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, wtMoved.Path, 5*time.Second, "commit", "-m", "advance feat/moved"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, wtMoved.Path, 5*time.Second, "push", "-u", "origin", "feat/moved"); err != nil {
		t.Fatal(err)
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, movedJournalID, tok); err != nil {
		t.Fatalf("RollbackJournal moved branch: %v", err)
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "rev-parse", "--verify", "--quiet", "refs/heads/feat/moved"); err != nil {
		t.Fatalf("expected branch feat/moved preserved when tip != ExpectedHeadSHA")
	}

	// 3. Failure compensation when post_create fails during CreateWorktree: removes worktree, slot, AND created branch.
	_, err = mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "wt-fail",
		Branch:       "feat/fail",
		CreateBranch: true,
	}, globalCfg, config.ProjectWorktreeSpec{
		PostCreate: []string{"exit 1"},
	}, tok)
	if err == nil {
		t.Fatal("expected CreateWorktree to fail when post_create exits 1")
	}
	managedRoot := ResolveWorktreeRoot("demo", mainDir, globalCfg, config.ProjectWorktreeSpec{})
	if _, statErr := os.Lstat(filepath.Join(managedRoot, "wt-fail")); !os.IsNotExist(statErr) {
		t.Fatalf("expected failed CreateWorktree directory cleaned up")
	}
	if slots := loadWorktreeSlots(managedRoot); slots["wt-fail"] != 0 {
		t.Fatalf("expected failed CreateWorktree slot released, got %+v", slots)
	}
	if _, revErr := runGitOut(ctx, mainDir, 5*time.Second, "rev-parse", "--verify", "--quiet", "refs/heads/feat/fail"); revErr == nil {
		t.Fatalf("expected failed CreateWorktree branch feat/fail cleaned up")
	}
}

func TestRemoveWorktreeGuardsAndReversibleRollback(t *testing.T) {
	ctx := context.Background()
	mainDir, _ := initPushedGitRepoForWorktreeTests(t)
	dataDir := t.TempDir()
	trashDir := filepath.Join(t.TempDir(), "trash")
	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	if err := os.WriteFile(filepath.Join(mainDir, ".env.local"), []byte("PORT=3000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mainShared := filepath.Join(mainDir, "node_modules")
	if err := os.MkdirAll(mainShared, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mainShared, "pkg.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := &Manager{dataDir: dataDir}
	tok := safety.ConfirmToken{Confirmed: true}
	globalCfg := config.EffectiveWorktreePolicy{Enabled: true, CopyFiles: []string{".env.local"}, PortStride: 100}
	projCfg := config.ProjectWorktreeSpec{SharedDirs: []string{"node_modules"}}

	// 1. Locked worktree must be refused even when clean and force=true.
	wtLocked, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "wt-locked",
		Branch:       "feat/locked",
		CreateBranch: true,
	}, globalCfg, projCfg, tok)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "worktree", "lock", wtLocked.Path); err != nil {
		t.Fatal(err)
	}
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wtLocked.Path, false, true, globalCfg, projCfg, tok); safety.ExitCodeOf(err) != safety.ExitBlocked || !strings.Contains(err.Error(), "锁定") {
		t.Fatalf("expected locked worktree blocked, got %v", err)
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "worktree", "unlock", wtLocked.Path); err != nil {
		t.Fatal(err)
	}

	// 2. Unpushed commit worktree must be refused even when force=true.
	wtUnpushed, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "wt-unpushed",
		Branch:       "feat/unpushed",
		CreateBranch: true,
	}, globalCfg, projCfg, tok)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtUnpushed.Path, "unpushed.txt"), []byte("c1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, wtUnpushed.Path, 5*time.Second, "add", "unpushed.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, wtUnpushed.Path, 5*time.Second, "commit", "-m", "unpushed commit"); err != nil {
		t.Fatal(err)
	}
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wtUnpushed.Path, true, true, globalCfg, projCfg, tok); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected unpushed worktree blocked even with force=true, got %v", err)
	}

	// 3. Push the commit to a separate remote branch (so UnpushedCount==0), without upstream tracking on feat/unpushed
	//    while feat/unpushed is unmerged into main. RemoveWorktree(deleteBranch=true, force=false) fails at git_branch_delete (-d)
	//    and compensates worktree+slot+shared_dirs!
	if _, err := runGitOut(ctx, wtUnpushed.Path, 5*time.Second, "push", "origin", "feat/unpushed:refs/heads/backup-unpushed"); err != nil {
		t.Fatal(err)
	}
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wtUnpushed.Path, true, false, globalCfg, projCfg, tok); err == nil {
		t.Fatalf("expected RemoveWorktree(deleteBranch=true, force=false) to fail on unmerged branch")
	}
	if raw, rErr := os.ReadFile(filepath.Join(wtUnpushed.Path, ".env.local")); rErr != nil || string(raw) != "PORT=3000\n" {
		t.Fatalf("expected worktree and .env.local restored by failure compensation, got %q err=%v", string(raw), rErr)
	}
	if raw, rErr := os.ReadFile(filepath.Join(wtUnpushed.Path, "node_modules", "pkg.txt")); rErr != nil || string(raw) != "ok" {
		t.Fatalf("expected node_modules shared link restored by failure compensation, got %q err=%v", string(raw), rErr)
	}
	managedRoot := ResolveWorktreeRoot("demo", mainDir, globalCfg, projCfg)
	if slots := loadWorktreeSlots(managedRoot); slots["wt-unpushed"] == 0 {
		t.Fatalf("expected slot restored by failure compensation, got %+v", slots)
	}

	// 4. RemoveWorktree(deleteBranch=true, force=true) succeeds, and RollbackJournal restores worktree+slot+branch+shared_dirs!
	origSlot := loadWorktreeSlots(managedRoot)["wt-unpushed"]
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wtUnpushed.Path, true, true, globalCfg, projCfg, tok); err != nil {
		t.Fatalf("RemoveWorktree(deleteBranch=true, force=true) on clean pushed worktree failed: %v", err)
	}
	if _, err := os.Lstat(wtUnpushed.Path); !os.IsNotExist(err) {
		t.Fatalf("expected worktree removed")
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "rev-parse", "--verify", "--quiet", "refs/heads/feat/unpushed"); err == nil {
		t.Fatalf("expected branch feat/unpushed deleted")
	}

	journals, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 {
		t.Fatalf("ListJournals: %v", err)
	}
	if !journals[0].Undoable {
		t.Fatalf("expected RemoveWorktree journal to be Undoable, got %+v", journals[0])
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("RollbackJournal(RemoveWorktree) failed: %v", err)
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "rev-parse", "--verify", "--quiet", "refs/heads/feat/unpushed"); err != nil {
		t.Fatalf("expected deleted branch restored after RollbackJournal")
	}
	if slots := loadWorktreeSlots(managedRoot); slots["wt-unpushed"] != origSlot {
		t.Fatalf("expected slot %d restored after RollbackJournal, got %+v", origSlot, slots)
	}
	if raw, rErr := os.ReadFile(filepath.Join(wtUnpushed.Path, ".env.local")); rErr != nil || string(raw) != "PORT=3000\n" {
		t.Fatalf("expected .env.local restored after RollbackJournal, got %q err=%v", string(raw), rErr)
	}
	if raw, rErr := os.ReadFile(filepath.Join(wtUnpushed.Path, "node_modules", "pkg.txt")); rErr != nil || string(raw) != "ok" {
		t.Fatalf("expected node_modules shared link restored after RollbackJournal, got %q err=%v", string(raw), rErr)
	}
}

func TestRemoveWorktreeRollbackHaltsDirectoryRestoreWhenSlotReusedThenResumes(t *testing.T) {
	ctx := context.Background()
	mainDir, _ := initPushedGitRepoForWorktreeTests(t)
	dataDir := t.TempDir()
	trashDir := filepath.Join(t.TempDir(), "trash")
	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	mgr := &Manager{dataDir: dataDir}
	tok := safety.ConfirmToken{Confirmed: true}
	globalCfg := config.EffectiveWorktreePolicy{Enabled: true, PortStride: 100}
	projCfg := config.ProjectWorktreeSpec{}

	// Create A (slot 1) and remove it cleanly.
	wtA, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "wt-slot-a",
		Branch:       "feat/slot-a",
		CreateBranch: true,
	}, globalCfg, projCfg, tok)
	if err != nil {
		t.Fatalf("CreateWorktree A: %v", err)
	}
	if wtA.Slot != 1 {
		t.Fatalf("expected A slot=1, got %d", wtA.Slot)
	}
	if _, err := runGitOut(ctx, wtA.Path, 5*time.Second, "push", "-u", "origin", "feat/slot-a"); err != nil {
		t.Fatal(err)
	}
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wtA.Path, false, false, globalCfg, projCfg, tok); err != nil {
		t.Fatalf("RemoveWorktree A: %v", err)
	}
	journalsAfterRemoveA, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journalsAfterRemoveA) == 0 {
		t.Fatalf("ListJournals: %v", err)
	}
	removeAOpID := journalsAfterRemoveA[0].OperationID

	// Create B which reuses freed slot 1.
	wtB, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "wt-slot-b",
		Branch:       "feat/slot-b",
		CreateBranch: true,
	}, globalCfg, projCfg, tok)
	if err != nil {
		t.Fatalf("CreateWorktree B: %v", err)
	}
	if wtB.Slot != 1 {
		t.Fatalf("expected B to reuse slot=1, got %d", wtB.Slot)
	}
	if _, err := runGitOut(ctx, wtB.Path, 5*time.Second, "push", "-u", "origin", "feat/slot-b"); err != nil {
		t.Fatal(err)
	}

	// Rolling back removal of A while slot 1 is held by B must fail at slot restore AND MUST NOT recreate A's directory.
	jeBlocked, rbErr := safety.RollbackJournal(ctx, dataDir, removeAOpID, tok)
	if rbErr == nil || jeBlocked == nil || jeBlocked.Status != "rollback_failed" {
		t.Fatalf("expected rollback_failed when slot 1 occupied by B, got entry=%+v err=%v", jeBlocked, rbErr)
	}
	if _, statErr := os.Lstat(wtA.Path); !os.IsNotExist(statErr) {
		t.Fatalf("expected A's directory NOT recreated while slot conflict exists: %s (err=%v)", wtA.Path, statErr)
	}

	// After removing B (freeing slot 1), retrying RollbackJournal on A succeeds and restores both slot 1 and directory.
	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wtB.Path, false, false, globalCfg, projCfg, tok); err != nil {
		t.Fatalf("RemoveWorktree B: %v", err)
	}
	jeResumed, resumeErr := safety.RollbackJournal(ctx, dataDir, removeAOpID, tok)
	if resumeErr != nil || jeResumed.Status != "rolled_back" || jeResumed.Undoable {
		t.Fatalf("expected retry rollback of A to succeed once slot freed, got entry=%+v err=%v", jeResumed, resumeErr)
	}
	if _, statErr := os.Lstat(wtA.Path); statErr != nil {
		t.Fatalf("expected A directory restored after resumed rollback: %v", statErr)
	}
	managedRoot := ResolveWorktreeRoot("demo", mainDir, globalCfg, projCfg)
	if slots := loadWorktreeSlots(managedRoot); slots["wt-slot-a"] != 1 {
		t.Fatalf("expected slot 1 restored for wt-slot-a, got %+v", slots)
	}
}

type wtTestFileInfo struct {
	name string
	mode fs.FileMode
}

func (f wtTestFileInfo) Name() string       { return f.name }
func (f wtTestFileInfo) Size() int64        { return 16 }
func (f wtTestFileInfo) Mode() fs.FileMode  { return f.mode }
func (f wtTestFileInfo) ModTime() time.Time { return time.Time{} }
func (f wtTestFileInfo) IsDir() bool        { return f.mode.IsDir() }
func (f wtTestFileInfo) Sys() any           { return nil }

func TestSnapshotAndRestoreWorktreeLinkFilesSymlink(t *testing.T) {
	ctx := context.Background()
	mainDir := initTempGitRepo(t)
	sharedFileSrc := filepath.Join(mainDir, ".env.shared")
	if err := os.WriteFile(sharedFileSrc, []byte("SECRET=from-main\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	wtDir := filepath.Join(t.TempDir(), "wt-link")
	if _, err := runGitOut(ctx, mainDir, 10*time.Second, "worktree", "add", "-b", "feat/link-snap", wtDir); err != nil {
		t.Fatalf("git worktree add: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtDir, ".env.local"), []byte("PORT=4000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Simulate file symlink (.env.shared -> mainDir/.env.shared) and dir symlink (node_modules -> mainDir/node_modules)
	// even on hosts without OS symlink privilege, while testing filepath.Glob & JSON payload round-trip against disk.
	envSharedLink := filepath.Join(wtDir, ".env.shared")
	dirLink := filepath.Join(wtDir, "node_modules")
	if err := os.WriteFile(envSharedLink, []byte("placeholder"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dirLink, 0o755); err != nil {
		t.Fatal(err)
	}

	symlinks := map[string]string{
		filepath.Clean(envSharedLink): sharedFileSrc,
		filepath.Clean(dirLink):       filepath.Join(mainDir, "node_modules"),
	}
	dirTargets := map[string]bool{
		filepath.Clean(dirLink): true,
	}
	restoredSymlinks := map[string]string{}

	ops := worktreeFileLinkOps{
		lstat: func(p string) (os.FileInfo, error) {
			if _, ok := symlinks[filepath.Clean(p)]; ok {
				return wtTestFileInfo{name: filepath.Base(p), mode: os.ModeSymlink | 0o777}, nil
			}
			return os.Lstat(p)
		},
		stat: func(p string) (os.FileInfo, error) {
			c := filepath.Clean(p)
			if dirTargets[c] {
				return wtTestFileInfo{name: filepath.Base(p), mode: fs.ModeDir | 0o755}, nil
			}
			if _, ok := symlinks[c]; ok {
				return wtTestFileInfo{name: filepath.Base(p), mode: 0o644}, nil
			}
			return os.Stat(p)
		},
		readlink: func(p string) (string, error) {
			if tgt, ok := symlinks[filepath.Clean(p)]; ok {
				return tgt, nil
			}
			return "", &os.PathError{Op: "readlink", Path: p, Err: os.ErrInvalid}
		},
		symlink: func(oldname, newname string) error {
			restoredSymlinks[filepath.Clean(newname)] = oldname
			return nil
		},
	}

	snaps := snapshotWorktreeInheritedFilesWithOps(wtDir, []string{".env.local", ".env.shared", "node_modules"}, nil, ops)
	if len(snaps) != 2 {
		t.Fatalf("expected 2 snapshotted entries (.env.local + .env.shared, excluding dir symlink), got %+v", snaps)
	}

	var foundCopy, foundLink bool
	for _, s := range snaps {
		switch s.RelPath {
		case ".env.local":
			foundCopy = s.LinkTarget == "" && s.Base64 != ""
		case ".env.shared":
			foundLink = s.LinkTarget == sharedFileSrc && s.Base64 == ""
		}
	}
	if !foundCopy || !foundLink {
		t.Fatalf("expected regular copy and file symlink snapshot, got %+v", snaps)
	}

	headOut, err := runGitOut(ctx, mainDir, 5*time.Second, "rev-parse", "--verify", "refs/heads/feat/link-snap")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(wtDir); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "worktree", "prune"); err != nil {
		t.Fatal(err)
	}

	// JSON round-trip like Journal persistence + replay.
	payload := gitWorktreeRemovePayload{
		MainDir:         mainDir,
		Path:            wtDir,
		Branch:          "feat/link-snap",
		HeadSHA:         strings.TrimSpace(headOut),
		SnapshotFiles:   snaps,
		TrashedWorktree: true,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	var decoded gitWorktreeRemovePayload
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	delete(symlinks, filepath.Clean(envSharedLink))

	if err := restoreRemovedWorktreeWithOps(ctx, decoded, ops); err != nil {
		t.Fatalf("restoreRemovedWorktreeWithOps: %v", err)
	}
	if got := restoredSymlinks[filepath.Clean(envSharedLink)]; got != sharedFileSrc {
		t.Fatalf("expected restored symlink %s -> %s, got %q (all=%+v)", envSharedLink, sharedFileSrc, got, restoredSymlinks)
	}
	rawCopy, err := os.ReadFile(filepath.Join(wtDir, ".env.local"))
	if err != nil || string(rawCopy) != "PORT=4000\n" {
		t.Fatalf("expected .env.local restored alongside symlink, got %q err=%v", string(rawCopy), err)
	}
}

func TestRemoveWorktreeRollbackRestoresLinkFilesSymlink(t *testing.T) {
	probeDir := t.TempDir()
	probeSrc := filepath.Join(probeDir, "src.txt")
	if err := os.WriteFile(probeSrc, []byte("probe"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(probeSrc, filepath.Join(probeDir, "dst.txt")); err != nil {
		t.Skipf("os file symlink unavailable in this environment: %v", err)
	}

	ctx := context.Background()
	mainDir, _ := initPushedGitRepoForWorktreeTests(t)
	if err := os.WriteFile(filepath.Join(mainDir, ".gitignore"), []byte(".env.local\n.env.shared\nnode_modules/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "add", ".gitignore"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "commit", "-m", "ignore env.shared"); err != nil {
		t.Fatal(err)
	}
	if _, err := runGitOut(ctx, mainDir, 5*time.Second, "push", "origin", "main"); err != nil {
		t.Fatal(err)
	}
	sharedFileSrc := filepath.Join(mainDir, ".env.shared")
	if err := os.WriteFile(sharedFileSrc, []byte("API_KEY=v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	dataDir := t.TempDir()
	trashDir := filepath.Join(t.TempDir(), "trash")
	safety.SetTestTrashSink(trashDir)
	t.Cleanup(func() { safety.SetTestTrashSink("") })

	mgr := &Manager{dataDir: dataDir}
	tok := safety.ConfirmToken{Confirmed: true}
	globalCfg := config.EffectiveWorktreePolicy{Enabled: true, PortStride: 100}
	projCfg := config.ProjectWorktreeSpec{LinkFiles: []string{".env.shared"}}

	wt, err := mgr.CreateWorktree(ctx, "demo", mainDir, CreateWorktreeOptions{
		Slug:         "wt-sym",
		Branch:       "feat/sym",
		CreateBranch: true,
	}, globalCfg, projCfg, tok)
	if err != nil {
		t.Fatalf("CreateWorktree: %v", err)
	}
	if _, err := runGitOut(ctx, wt.Path, 5*time.Second, "push", "-u", "origin", "feat/sym"); err != nil {
		t.Fatal(err)
	}
	wtLink := filepath.Join(wt.Path, ".env.shared")
	info, err := os.Lstat(wtLink)
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected .env.shared to be created as symlink, info=%v err=%v", info, err)
	}

	if err := mgr.RemoveWorktree(ctx, "demo", mainDir, wt.Path, false, false, globalCfg, projCfg, tok); err != nil {
		t.Fatalf("RemoveWorktree: %v", err)
	}
	journals, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 {
		t.Fatalf("ListJournals: %v", err)
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("RollbackJournal: %v", err)
	}

	restoredInfo, err := os.Lstat(wtLink)
	if err != nil || restoredInfo.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected .env.shared restored as symlink after rollback, info=%v err=%v", restoredInfo, err)
	}
	target, err := os.Readlink(wtLink)
	if err != nil || filepath.Clean(target) != filepath.Clean(sharedFileSrc) {
		t.Fatalf("expected symlink target %s, got %s (err=%v)", sharedFileSrc, target, err)
	}
	if err := os.WriteFile(sharedFileSrc, []byte("API_KEY=v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(wtLink)
	if err != nil || string(raw) != "API_KEY=v2\n" {
		t.Fatalf("expected reading via restored symlink to see live target updates, got %q err=%v", string(raw), err)
	}
}
