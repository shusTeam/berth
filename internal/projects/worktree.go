package projects

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type WorktreeSharedDirStatus struct {
	Dir             string `json:"dir"`
	Linked          bool   `json:"linked"`
	Target          string `json:"target,omitempty"`
	LockfileDrifted bool   `json:"lockfile_drifted,omitempty"`
	DriftDetail     string `json:"drift_detail,omitempty"`
}

type WorktreeInfo struct {
	ID              string                    `json:"id"`
	Path            string                    `json:"path"`
	Slug            string                    `json:"slug"`
	Branch          string                    `json:"branch"`
	Head            string                    `json:"head,omitempty"`
	IsMain          bool                      `json:"is_main"`
	Managed         bool                      `json:"managed"`
	Slot            int                       `json:"slot"`
	PortOffset      int                       `json:"port_offset"`
	DirtyCount      int                       `json:"dirty_count"`
	UnpushedCount   int                       `json:"unpushed_count"`
	Locked          bool                      `json:"locked,omitempty"`
	Prunable        bool                      `json:"prunable,omitempty"`
	SharedDirs      []WorktreeSharedDirStatus `json:"shared_dirs,omitempty"`
	LockfileDrifted bool                      `json:"lockfile_drifted,omitempty"`
	Env             map[string]string         `json:"env,omitempty"`
}

type CreateWorktreeOptions struct {
	Slug         string `json:"slug"`
	Branch       string `json:"branch"`
	BaseRef      string `json:"base_ref,omitempty"`
	CreateBranch bool   `json:"create_branch"`
}

type worktreeSlotStore struct {
	Slots map[string]int `json:"slots"`
}

var (
	wtSlugSanitizer  = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)
	defaultLockfiles = []string{
		"pnpm-lock.yaml",
		"package-lock.json",
		"yarn.lock",
		"bun.lockb",
		"bun.lock",
		"uv.lock",
		"poetry.lock",
		"go.sum",
		"Cargo.lock",
	}
)

func sanitizeWorktreeSlug(raw string) string {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "/", "-"))
	s = wtSlugSanitizer.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-.")
	if len(s) > 48 {
		s = strings.TrimRight(s[:48], "-.")
	}
	return strings.ToLower(s)
}

// ResolveWorktreeRoot 计算项目的受管 Worktree 根目录：
// 项目配置 root_dir > 全局配置 root_dir/<projectID> > 默认同盘兄弟目录 <主目录父目录>/.berth-worktrees/<projectID>
func ResolveWorktreeRoot(projectID, projectDir string, globalCfg config.EffectiveWorktreePolicy, projCfg config.ProjectWorktreeSpec) string {
	if custom := strings.TrimSpace(projCfg.RootDir); custom != "" {
		return filepath.Clean(custom)
	}
	if globalRoot := strings.TrimSpace(globalCfg.RootDir); globalRoot != "" {
		return filepath.Join(filepath.Clean(globalRoot), projectID)
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		abs = projectDir
	}
	parent := filepath.Dir(abs)
	return filepath.Join(parent, ".berth-worktrees", projectID)
}

func effectivePortStride(globalCfg config.EffectiveWorktreePolicy, projCfg config.ProjectWorktreeSpec) int {
	if projCfg.PortStride > 0 {
		return projCfg.PortStride
	}
	if globalCfg.PortStride > 0 {
		return globalCfg.PortStride
	}
	return 100
}

func effectiveCopyFiles(globalCfg config.EffectiveWorktreePolicy, projCfg config.ProjectWorktreeSpec) []string {
	if len(projCfg.CopyFiles) > 0 {
		return projCfg.CopyFiles
	}
	if len(globalCfg.CopyFiles) > 0 {
		return globalCfg.CopyFiles
	}
	return []string{".env", ".env.local", ".env.*.local"}
}

func effectiveLinkFiles(globalCfg config.EffectiveWorktreePolicy, projCfg config.ProjectWorktreeSpec) []string {
	if len(projCfg.LinkFiles) > 0 {
		return projCfg.LinkFiles
	}
	return globalCfg.LinkFiles
}

func effectiveLockfiles(projCfg config.ProjectWorktreeSpec) []string {
	if len(projCfg.Lockfiles) > 0 {
		return projCfg.Lockfiles
	}
	return defaultLockfiles
}

func slotStorePath(managedRoot string) string {
	return filepath.Join(managedRoot, ".berth-slots.json")
}

func loadWorktreeSlots(managedRoot string) map[string]int {
	raw, err := os.ReadFile(slotStorePath(managedRoot))
	if err != nil {
		return map[string]int{}
	}
	var st worktreeSlotStore
	if json.Unmarshal(raw, &st) != nil || st.Slots == nil {
		return map[string]int{}
	}
	return st.Slots
}

func saveWorktreeSlots(managedRoot string, slots map[string]int) error {
	if err := os.MkdirAll(managedRoot, 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(worktreeSlotStore{Slots: slots}, "", "  ")
	if err != nil {
		return err
	}
	return safety.WriteFileAtomic(slotStorePath(managedRoot), raw, 0o644)
}

func allocateSlot(slots map[string]int, slug string) int {
	if existing, ok := slots[slug]; ok && existing > 0 {
		return existing
	}
	used := map[int]bool{}
	for _, s := range slots {
		if s > 0 {
			used[s] = true
		}
	}
	for i := 1; i < 1000; i++ {
		if !used[i] {
			slots[slug] = i
			return i
		}
	}
	return 1
}

func renderWorktreeEnv(projectID, slug, branch string, slot int, projCfg config.ProjectWorktreeSpec) map[string]string {
	if slot <= 0 {
		return nil
	}
	env := map[string]string{
		"BERTH_WORKTREE_ID":    slug,
		"BERTH_WORKTREE_SLOT":  strconv.Itoa(slot),
		"COMPOSE_PROJECT_NAME": sanitizeWorktreeSlug(projectID + "-" + slug),
	}
	replacer := strings.NewReplacer(
		"{{project}}", projectID,
		"{{slug}}", slug,
		"{{slot}}", strconv.Itoa(slot),
		"{{branch}}", branch,
	)
	for k, v := range projCfg.Env {
		key := strings.TrimSpace(k)
		if key == "" {
			continue
		}
		env[key] = replacer.Replace(v)
	}
	return env
}

func fileSHA256(path string) (string, bool) {
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, io.LimitReader(f, 8<<20)); err != nil {
		return "", false
	}
	return hex.EncodeToString(h.Sum(nil)), true
}

func detectLockfileDrift(mainDir, wtDir string, lockfiles []string) (bool, string) {
	for _, lf := range lockfiles {
		mainHash, ok1 := fileSHA256(filepath.Join(mainDir, filepath.FromSlash(lf)))
		wtHash, ok2 := fileSHA256(filepath.Join(wtDir, filepath.FromSlash(lf)))
		if ok1 && ok2 && mainHash != wtHash {
			return true, lf + " 与主工作区不一致"
		}
	}
	return false, ""
}

func worktreeIDForPath(path string) string {
	sum := sha256.Sum256([]byte(normalizeKey(path)))
	return hex.EncodeToString(sum[:12])
}

func isPathUnder(child, parent string) bool {
	cAbs, err1 := filepath.Abs(child)
	pAbs, err2 := filepath.Abs(parent)
	if err1 != nil || err2 != nil {
		return false
	}
	cKey := normalizeKey(cAbs)
	pKey := normalizeKey(pAbs)
	if !strings.HasSuffix(pKey, string(filepath.Separator)) {
		pKey += string(filepath.Separator)
	}
	return strings.HasPrefix(cKey, pKey)
}

func (m *Manager) ListWorktrees(
	ctx context.Context,
	projectID, projectDir string,
	globalCfg config.EffectiveWorktreePolicy,
	projCfg config.ProjectWorktreeSpec,
) ([]WorktreeInfo, error) {
	absMain, err := filepath.Abs(projectDir)
	if err != nil {
		return nil, safety.NewInvalidError(err.Error())
	}
	raw, err := runGitOut(ctx, absMain, 6*time.Second, "worktree", "list", "--porcelain")
	if err != nil {
		return []WorktreeInfo{}, nil
	}

	managedRoot := ResolveWorktreeRoot(projectID, absMain, globalCfg, projCfg)
	slots := loadWorktreeSlots(managedRoot)
	stride := effectivePortStride(globalCfg, projCfg)
	lockfiles := effectiveLockfiles(projCfg)

	var list []WorktreeInfo
	var cur *WorktreeInfo
	flush := func() {
		if cur == nil || cur.Path == "" {
			return
		}
		cur.Path = filepath.Clean(cur.Path)
		cur.ID = worktreeIDForPath(cur.Path)
		cur.IsMain = normalizeKey(cur.Path) == normalizeKey(absMain)
		if cur.IsMain {
			cur.Slug = "main"
			cur.Managed = true
		} else {
			cur.Slug = filepath.Base(cur.Path)
			cur.Managed = isPathUnder(cur.Path, managedRoot)
			if cur.Managed {
				cur.Slot = slots[cur.Slug]
				if cur.Slot > 0 {
					cur.PortOffset = cur.Slot * stride
					cur.Env = renderWorktreeEnv(projectID, cur.Slug, cur.Branch, cur.Slot, projCfg)
				}
			}
		}
		if !cur.Prunable {
			if st, serr := safety.InspectGitRepo(ctx, cur.Path); serr == nil && st.IsGitRepo {
				cur.DirtyCount = st.DirtyCount
				cur.UnpushedCount = st.UnpushedCount
				if cur.Branch == "" {
					cur.Branch = st.Branch
				}
			}
			if !cur.IsMain && len(projCfg.SharedDirs) > 0 {
				drifted, detail := detectLockfileDrift(absMain, cur.Path, lockfiles)
				for _, relDir := range projCfg.SharedDirs {
					full := filepath.Join(cur.Path, filepath.FromSlash(relDir))
					linked := isDirLink(full)
					target := ""
					if linked {
						if t, terr := filepath.EvalSymlinks(full); terr == nil {
							target = t
						}
					}
					itemDrifted := linked && drifted
					if itemDrifted {
						cur.LockfileDrifted = true
					}
					cur.SharedDirs = append(cur.SharedDirs, WorktreeSharedDirStatus{
						Dir:             relDir,
						Linked:          linked,
						Target:          target,
						LockfileDrifted: itemDrifted,
						DriftDetail:     detail,
					})
				}
			}
		}
		list = append(list, *cur)
		cur = nil
	}

	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			flush()
			continue
		}
		switch {
		case strings.HasPrefix(trimmed, "worktree "):
			flush()
			cur = &WorktreeInfo{Path: strings.TrimSpace(strings.TrimPrefix(trimmed, "worktree "))}
		case cur == nil:
			continue
		case strings.HasPrefix(trimmed, "HEAD "):
			h := strings.TrimSpace(strings.TrimPrefix(trimmed, "HEAD "))
			if len(h) > 8 {
				h = h[:8]
			}
			cur.Head = h
		case strings.HasPrefix(trimmed, "branch "):
			ref := strings.TrimSpace(strings.TrimPrefix(trimmed, "branch "))
			cur.Branch = strings.TrimPrefix(ref, "refs/heads/")
		case trimmed == "detached":
			if cur.Branch == "" {
				cur.Branch = "(detached)"
			}
		case strings.HasPrefix(trimmed, "locked"):
			cur.Locked = true
		case strings.HasPrefix(trimmed, "prunable"):
			cur.Prunable = true
		}
	}
	flush()

	sort.SliceStable(list, func(i, j int) bool {
		if list[i].IsMain != list[j].IsMain {
			return list[i].IsMain
		}
		if list[i].Managed != list[j].Managed {
			return list[i].Managed
		}
		return list[i].Slot < list[j].Slot
	})
	return list, nil
}

func matchInheritedFiles(mainDir string, patterns []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, pat := range patterns {
		pat = strings.TrimSpace(pat)
		if pat == "" {
			continue
		}
		matches, err := filepath.Glob(filepath.Join(mainDir, filepath.FromSlash(pat)))
		if err != nil {
			continue
		}
		for _, full := range matches {
			info, serr := os.Stat(full)
			if serr != nil || info.IsDir() {
				continue
			}
			rel, rerr := filepath.Rel(mainDir, full)
			if rerr != nil || strings.HasPrefix(rel, "..") {
				continue
			}
			rel = filepath.ToSlash(rel)
			if !seen[rel] {
				seen[rel] = true
				out = append(out, rel)
			}
		}
	}
	sort.Strings(out)
	return out
}

func copySingleFile(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode())
	if err != nil {
		return err
	}
	defer out.Close()
	_, err = io.Copy(out, in)
	return err
}

var worktreeInProcessLocks sync.Map // normalized dataDir -> *sync.Mutex

func lockWorktreeDataDir(dataDir string) func() {
	key := normalizeKey(dataDir)
	v, _ := worktreeInProcessLocks.LoadOrStore(key, &sync.Mutex{})
	mu := v.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

func (m *Manager) CreateWorktree(
	ctx context.Context,
	projectID, projectDir string,
	opts CreateWorktreeOptions,
	globalCfg config.EffectiveWorktreePolicy,
	projCfg config.ProjectWorktreeSpec,
	tok safety.ConfirmToken,
) (WorktreeInfo, error) {
	if err := safety.RequireConfirmed(tok, "创建受管 Worktree"); err != nil {
		return WorktreeInfo{}, err
	}
	absMain, err := filepath.Abs(projectDir)
	if err != nil {
		return WorktreeInfo{}, safety.NewInvalidError(err.Error())
	}
	branch := strings.TrimSpace(opts.Branch)
	if branch == "" || strings.HasPrefix(branch, "-") {
		return WorktreeInfo{}, safety.NewInvalidError("请填写有效的分支名")
	}
	slug := sanitizeWorktreeSlug(opts.Slug)
	if slug == "" {
		slug = sanitizeWorktreeSlug(branch)
	}
	if slug == "" || slug == "main" {
		return WorktreeInfo{}, safety.NewInvalidError("Worktree 名称无效")
	}

	unlockInProc := lockWorktreeDataDir(m.dataDir)
	defer unlockInProc()

	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		return WorktreeInfo{}, err
	}
	defer lock.Release()

	managedRoot := ResolveWorktreeRoot(projectID, absMain, globalCfg, projCfg)
	wtPath := filepath.Join(managedRoot, slug)
	if _, err := os.Lstat(wtPath); err == nil {
		return WorktreeInfo{}, safety.NewBlockedError("worktree_exists", "目标 Worktree 目录已存在: "+wtPath)
	} else if !os.IsNotExist(err) {
		return WorktreeInfo{}, err
	}

	existingTrees, err := m.ListWorktrees(ctx, projectID, absMain, globalCfg, projCfg)
	if err != nil {
		return WorktreeInfo{}, err
	}
	for _, t := range existingTrees {
		if !t.Prunable && normalizeKey(t.Path) == normalizeKey(wtPath) {
			return WorktreeInfo{}, safety.NewBlockedError("worktree_exists", "目标 Worktree 目录已登记: "+wtPath)
		}
		if !opts.CreateBranch && !t.Prunable && t.Branch == branch {
			return WorktreeInfo{}, safety.NewBlockedError("worktree_branch_in_use", "分支 "+branch+" 已在其他工作树检出")
		}
	}

	if opts.CreateBranch {
		if _, err := runGitOut(ctx, absMain, 5*time.Second, "rev-parse", "--verify", "--quiet", "refs/heads/"+branch); err == nil {
			return WorktreeInfo{}, safety.NewBlockedError("branch_exists", "目标分支已存在: "+branch)
		}
	} else {
		if _, err := runGitOut(ctx, absMain, 5*time.Second, "rev-parse", "--verify", "--quiet", "refs/heads/"+branch); err != nil {
			return WorktreeInfo{}, safety.NewInvalidError("目标分支不存在: " + branch)
		}
	}

	slots := loadWorktreeSlots(managedRoot)
	priorSlot, hadPriorSlot := slots[slug]
	slot := allocateSlot(slots, slug)
	wtEnv := renderWorktreeEnv(projectID, slug, branch, slot, projCfg)

	addPayload := gitWorktreeAddPayload{
		MainDir:     absMain,
		Path:        wtPath,
		ManagedRoot: managedRoot,
		Slug:        slug,
		Branch:      branch,
		SharedDirs:  append([]string(nil), projCfg.SharedDirs...),
		ProjectID:   projectID,
	}
	var steps []safety.TxStep
	steps = append(steps, safety.TxStep{
		Kind:               "git_worktree_add",
		Target:             wtPath,
		Payload:            addPayload,
		RollbackOnApplyErr: true,
		UpdatePayload: func() any {
			return addPayload
		},
		Summary: fmt.Sprintf("创建受管 Worktree %s (分支 %s)", slug, branch),
		Apply: func(c context.Context) error {
			if err := os.MkdirAll(managedRoot, 0o755); err != nil {
				return err
			}
			args := []string{"worktree", "add"}
			if opts.CreateBranch {
				args = append(args, "-b", branch, wtPath)
				if base := strings.TrimSpace(opts.BaseRef); base != "" {
					args = append(args, base)
				}
			} else {
				args = append(args, wtPath, branch)
			}
			if _, err := runGitOut(c, absMain, 30*time.Second, args...); err != nil {
				return err
			}
			if opts.CreateBranch {
				addPayload.CreatedBranch = true
				shaOut, shaErr := runGitOut(c, absMain, 5*time.Second, "rev-parse", "--verify", "refs/heads/"+branch)
				if shaErr != nil {
					return shaErr
				}
				addPayload.ExpectedHeadSHA = strings.TrimSpace(shaOut)
			}
			return saveWorktreeSlots(managedRoot, slots)
		},
		Rollback: func(c context.Context) error {
			if err := removeWorktreeGuarded(c, removeWorktreeOptions{
				MainDir:                absMain,
				WorktreePath:           wtPath,
				ManagedRoot:            managedRoot,
				Slug:                   slug,
				SharedDirs:             projCfg.SharedDirs,
				AllowDirtyCompensation: true,
				RestoreSlot:            hadPriorSlot,
				PriorSlot:              priorSlot,
			}); err != nil {
				return err
			}
			deleteCreatedWorktreeBranchIfAtTip(c, absMain, branch, addPayload.CreatedBranch, addPayload.ExpectedHeadSHA)
			return nil
		},
	})

	// 继承未跟踪本地文件（默认复制 .env / .env.local / .env.*.local）
	copyFiles := matchInheritedFiles(absMain, effectiveCopyFiles(globalCfg, projCfg))
	linkFiles := matchInheritedFiles(absMain, effectiveLinkFiles(globalCfg, projCfg))
	if len(copyFiles) > 0 || len(linkFiles) > 0 {
		steps = append(steps, safety.TxStep{
			Kind:    "worktree_inherit_files",
			Target:  wtPath,
			Summary: fmt.Sprintf("继承 %d 个本地环境文件", len(copyFiles)+len(linkFiles)),
			Apply: func(_ context.Context) error {
				for _, rel := range copyFiles {
					src := filepath.Join(absMain, filepath.FromSlash(rel))
					dst := filepath.Join(wtPath, filepath.FromSlash(rel))
					if _, err := os.Lstat(dst); err == nil {
						continue
					}
					if err := copySingleFile(src, dst); err != nil {
						return err
					}
				}
				for _, rel := range linkFiles {
					src := filepath.Join(absMain, filepath.FromSlash(rel))
					dst := filepath.Join(wtPath, filepath.FromSlash(rel))
					if _, err := os.Lstat(dst); err == nil {
						continue
					}
					_ = os.MkdirAll(filepath.Dir(dst), 0o755)
					if err := os.Symlink(src, dst); err != nil {
						// Windows 无符号链接权限时安全退回复制
						if cerr := copySingleFile(src, dst); cerr != nil {
							return cerr
						}
					}
				}
				return nil
			},
		})
	}

	// 共享依赖目录（同盘 Junction / 软链）
	if len(projCfg.SharedDirs) > 0 {
		steps = append(steps, safety.TxStep{
			Kind:    "worktree_shared_dirs",
			Target:  wtPath,
			Summary: fmt.Sprintf("挂载 %d 个共享依赖目录", len(projCfg.SharedDirs)),
			Apply: func(c context.Context) error {
				return attachWorktreeSharedDirs(c, absMain, wtPath, projCfg.SharedDirs)
			},
			Rollback: func(_ context.Context) error {
				return detachWorktreeSharedDirs(wtPath, projCfg.SharedDirs)
			},
		})
	}

	// 执行声明式 post_create 钩子
	for _, hookCmd := range projCfg.PostCreate {
		cmdStr := strings.TrimSpace(hookCmd)
		if cmdStr == "" {
			continue
		}
		steps = append(steps, safety.TxStep{
			Kind:    "worktree_post_create",
			Target:  wtPath,
			Summary: "执行 post_create: " + cmdStr,
			Apply: func(c context.Context) error {
				return runWorktreeHook(c, wtPath, cmdStr, wtEnv)
			},
		})
	}

	if _, err := safety.RunJournaledLocked(ctx, m.dataDir, "创建受管 Worktree "+slug, telemetry.TraceIDFromContext(ctx), steps); err != nil {
		return WorktreeInfo{}, err
	}

	list, err := m.ListWorktrees(ctx, projectID, absMain, globalCfg, projCfg)
	if err == nil {
		for _, item := range list {
			if normalizeKey(item.Path) == normalizeKey(wtPath) {
				return item, nil
			}
		}
	}
	return WorktreeInfo{
		ID:         worktreeIDForPath(wtPath),
		Path:       wtPath,
		Slug:       slug,
		Branch:     branch,
		Managed:    true,
		Slot:       slot,
		PortOffset: slot * effectivePortStride(globalCfg, projCfg),
		Env:        wtEnv,
	}, nil
}

func runWorktreeHook(ctx context.Context, dir, command string, extraEnv map[string]string) error {
	cctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(cctx, "cmd", "/c", command)
	} else {
		cmd = exec.CommandContext(cctx, "sh", "-lc", command)
	}
	cmd.Dir = dir
	env := safety.CleanGitEnv()
	for k, v := range extraEnv {
		env = append(env, k+"="+v)
	}
	cmd.Env = env
	safety.HideChildWindow(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg != "" {
			return fmt.Errorf("%w: %s", err, msg)
		}
		return err
	}
	return nil
}

func (m *Manager) RemoveWorktree(
	ctx context.Context,
	projectID, projectDir, worktreePath string,
	deleteBranch, force bool,
	globalCfg config.EffectiveWorktreePolicy,
	projCfg config.ProjectWorktreeSpec,
	tok safety.ConfirmToken,
) error {
	if err := safety.RequireConfirmed(tok, "删除 Git Worktree"); err != nil {
		return err
	}
	absMain, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	absWt, err := filepath.Abs(worktreePath)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	if normalizeKey(absMain) == normalizeKey(absWt) {
		return safety.NewBlockedError("worktree_main_protected", "不能删除项目主工作区")
	}

	unlockInProc := lockWorktreeDataDir(m.dataDir)
	defer unlockInProc()

	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		return err
	}
	defer lock.Release()

	list, err := m.ListWorktrees(ctx, projectID, absMain, globalCfg, projCfg)
	if err != nil {
		return err
	}
	var target *WorktreeInfo
	for i := range list {
		if normalizeKey(list[i].Path) == normalizeKey(absWt) {
			target = &list[i]
			break
		}
	}
	if target == nil {
		return safety.NewInvalidError("未找到指定的 Worktree: " + absWt)
	}
	if target.Locked {
		return safety.NewBlockedError("worktree_locked", "Worktree "+target.Slug+" 已被锁定，已拦截删除")
	}

	_, wtStatErr := os.Lstat(absWt)
	if wtStatErr == nil {
		status, err := safety.InspectGitRepo(ctx, absWt)
		if err != nil {
			return safety.NewBlockedError("worktree_dirty", fmt.Sprintf("无法检查 Worktree %s 状态，已拦截删除: %v", target.Slug, err))
		}
		if status.DirtyCount > 0 || status.UnpushedCount > 0 {
			return safety.NewBlockedError(
				"worktree_dirty",
				fmt.Sprintf("Worktree %s 存在 %d 个未提交改动、%d 个未推送提交，已拦截删除", target.Slug, status.DirtyCount, status.UnpushedCount),
			)
		}
	} else if !os.IsNotExist(wtStatErr) {
		return wtStatErr
	}
	if target.DirtyCount > 0 || target.UnpushedCount > 0 {
		return safety.NewBlockedError(
			"worktree_dirty",
			fmt.Sprintf("Worktree %s 存在 %d 个未提交改动、%d 个未推送提交，已拦截删除", target.Slug, target.DirtyCount, target.UnpushedCount),
		)
	}

	detached := target.Branch == "" || target.Branch == "(detached)"
	headSHA := target.Head
	if wtStatErr == nil {
		if shaOut, shaErr := runGitOut(ctx, absWt, 5*time.Second, "rev-parse", "--verify", "HEAD"); shaErr == nil {
			headSHA = strings.TrimSpace(shaOut)
		}
		if _, symErr := runGitOut(ctx, absWt, 4*time.Second, "symbolic-ref", "-q", "HEAD"); symErr != nil {
			detached = true
		}
	}
	branchSHA := headSHA
	var upstreamRemote, upstreamMerge string
	if !detached && target.Branch != "" && target.Branch != "(detached)" {
		if shaOut, shaErr := runGitOut(ctx, absMain, 5*time.Second, "rev-parse", "--verify", "refs/heads/"+target.Branch); shaErr == nil {
			branchSHA = strings.TrimSpace(shaOut)
		}
		if remOut, remErr := runGitOut(ctx, absMain, 4*time.Second, "config", "--get", "branch."+target.Branch+".remote"); remErr == nil {
			upstreamRemote = strings.TrimSpace(remOut)
		}
		if mergeOut, mergeErr := runGitOut(ctx, absMain, 4*time.Second, "config", "--get", "branch."+target.Branch+".merge"); mergeErr == nil {
			upstreamMerge = strings.TrimSpace(mergeOut)
		}
	}

	var snapshotFiles []gitWorktreeSnapshotFile
	if wtStatErr == nil {
		patterns := append([]string{}, effectiveCopyFiles(globalCfg, projCfg)...)
		patterns = append(patterns, effectiveLinkFiles(globalCfg, projCfg)...)
		snapshotFiles = snapshotWorktreeInheritedFiles(absWt, patterns, projCfg.SharedDirs)
	}

	managedRoot := ""
	hadSlot := false
	oldSlot := 0
	if target.Managed {
		managedRoot = ResolveWorktreeRoot(projectID, absMain, globalCfg, projCfg)
		slots := loadWorktreeSlots(managedRoot)
		oldSlot, hadSlot = slots[target.Slug]
	}

	removePayload := gitWorktreeRemovePayload{
		MainDir:       absMain,
		Path:          absWt,
		ManagedRoot:   managedRoot,
		Slug:          target.Slug,
		ExpectedSlot:  oldSlot,
		Branch:        target.Branch,
		DeleteBranch:  deleteBranch,
		HeadSHA:       headSHA,
		Detached:      detached,
		SharedDirs:    append([]string(nil), projCfg.SharedDirs...),
		SnapshotFiles: snapshotFiles,
	}

	steps := []safety.TxStep{
		{
			Kind:               "git_worktree_remove",
			Target:             absWt,
			Summary:            "移除 Worktree " + target.Slug,
			Payload:            removePayload,
			RollbackOnApplyErr: true,
			UpdatePayload: func() any {
				return removePayload
			},
			Apply: func(c context.Context) error {
				if _, stErr := os.Lstat(absWt); stErr == nil {
					status, err := safety.InspectGitRepo(c, absWt)
					if err != nil {
						return safety.NewBlockedError("worktree_dirty", fmt.Sprintf("无法检查 Worktree %s 状态，已拦截删除: %v", target.Slug, err))
					}
					if status.DirtyCount > 0 || status.UnpushedCount > 0 {
						return safety.NewBlockedError(
							"worktree_dirty",
							fmt.Sprintf("Worktree %s 存在 %d 个未提交改动、%d 个未推送提交，已拦截删除", target.Slug, status.DirtyCount, status.UnpushedCount),
						)
					}
					for _, hookCmd := range projCfg.PreRemove {
						if cmdStr := strings.TrimSpace(hookCmd); cmdStr != "" {
							_ = runWorktreeHook(c, absWt, cmdStr, target.Env)
						}
					}
					if err := detachWorktreeSharedDirs(absWt, projCfg.SharedDirs); err != nil {
						return err
					}
					if err := safety.MoveToTrash(absWt, tok); err != nil {
						_ = attachWorktreeSharedDirs(c, absMain, absWt, projCfg.SharedDirs)
						return err
					}
					removePayload.TrashedWorktree = true
				} else if !os.IsNotExist(stErr) {
					return stErr
				}
				_, err := runGitOut(c, absMain, 10*time.Second, "worktree", "prune")
				return err
			},
			Rollback: func(c context.Context) error {
				if !removePayload.TrashedWorktree {
					return nil
				}
				return restoreRemovedWorktree(c, removePayload)
			},
		},
	}

	if managedRoot != "" && target.Slug != "" && hadSlot && oldSlot > 0 {
		slotPayload := worktreeSlotReleasePayload{
			ManagedRoot: managedRoot,
			Slug:        target.Slug,
			Slot:        oldSlot,
		}
		steps = append(steps, safety.TxStep{
			Kind:    "worktree_slot_release",
			Target:  slotStorePath(managedRoot),
			Summary: "释放 Worktree 槽位 " + target.Slug,
			Payload: slotPayload,
			Apply: func(_ context.Context) error {
				slots := loadWorktreeSlots(managedRoot)
				if _, exists := slots[target.Slug]; exists {
					delete(slots, target.Slug)
					return saveWorktreeSlots(managedRoot, slots)
				}
				return nil
			},
			Rollback: func(c context.Context) error {
				raw, err := json.Marshal(slotPayload)
				if err != nil {
					return err
				}
				return replayWorktreeSlotRelease(c, raw)
			},
		})
	}

	if deleteBranch && !detached && target.Branch != "" && target.Branch != "(detached)" && branchSHA != "" {
		flag := "-d"
		if force {
			flag = "-D"
		}
		branchPayload := gitBranchDeletePayload{
			Dir:            absMain,
			Branch:         target.Branch,
			SHA:            branchSHA,
			UpstreamRemote: upstreamRemote,
			UpstreamMerge:  upstreamMerge,
		}
		steps = append(steps, safety.TxStep{
			Kind:    "git_branch_delete",
			Target:  target.Branch,
			Summary: "删除 Git 分支 " + target.Branch,
			Payload: branchPayload,
			Apply: func(c context.Context) error {
				_, err := runGitOut(c, absMain, 10*time.Second, "branch", flag, target.Branch)
				return err
			},
			Rollback: func(c context.Context) error {
				raw, err := json.Marshal(branchPayload)
				if err != nil {
					return err
				}
				return replayGitBranchDelete(c, raw)
			},
		})
	}

	_, err = safety.RunJournaledLocked(ctx, m.dataDir, "删除 Worktree "+target.Slug, telemetry.TraceIDFromContext(ctx), steps)
	return err
}

func (m *Manager) DetachWorktreeSharedDir(ctx context.Context, worktreePath, relDir string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "脱离共享依赖目录"); err != nil {
		return err
	}
	clean, err := sanitizeRelGitPath(relDir)
	if err != nil {
		return err
	}
	absWt, err := filepath.Abs(worktreePath)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	target := filepath.Join(absWt, filepath.FromSlash(clean))
	if !isDirLink(target) {
		return safety.NewInvalidError("目标路径不是共享目录链接: " + clean)
	}
	return removeDirLink(target)
}

func (m *Manager) PruneWorktrees(ctx context.Context, projectDir string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "清理失效 Worktree 记录"); err != nil {
		return err
	}
	absMain, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	_, err = runGitOut(ctx, absMain, 10*time.Second, "worktree", "prune")
	return err
}

// Worktree 描述 ActionRun / 备份视图所使用的工作树条目。
type Worktree struct {
	ID          string `json:"id"`
	Path        string `json:"path"`
	Head        string `json:"head,omitempty"`
	Branch      string `json:"branch,omitempty"`
	Main        bool   `json:"main"`
	Locked      bool   `json:"locked"`
	Prunable    bool   `json:"prunable"`
	Dirty       bool   `json:"dirty"`
	Unpushed    int    `json:"unpushed"`
	StatusKnown bool   `json:"status_known"`
}

func ListWorktrees(ctx context.Context, root string, includeStatus bool) ([]Worktree, error) {
	out, err := runGitOut(ctx, root, 8*time.Second, "worktree", "list", "--porcelain", "-z")
	if err != nil {
		return nil, err
	}
	trees := []Worktree{}
	var tree *Worktree
	for _, row := range strings.Split(out, "\x00") {
		key, value, _ := strings.Cut(row, " ")
		if key == "worktree" {
			trees = append(trees, Worktree{ID: worktreeIDForPath(value), Path: filepath.Clean(value), Main: len(trees) == 0})
			tree = &trees[len(trees)-1]
			continue
		}
		if tree == nil {
			continue
		}
		switch key {
		case "HEAD":
			tree.Head = value
		case "branch":
			tree.Branch = strings.TrimPrefix(value, "refs/heads/")
		case "locked":
			tree.Locked = true
		case "prunable":
			tree.Prunable = true
		}
	}
	if includeStatus {
		for i := range trees {
			entry := &trees[i]
			if entry.Prunable {
				continue
			}
			status, err := safety.InspectGitRepo(ctx, entry.Path)
			if err == nil {
				entry.Dirty = status.DirtyCount > 0
				entry.Unpushed = status.UnpushedCount
				entry.StatusKnown = true
			}
		}
	}
	return trees, nil
}

func ResolveWorktree(ctx context.Context, root, id string) (Worktree, error) {
	trees, err := ListWorktrees(ctx, root, false)
	if err != nil {
		if id == "" {
			return Worktree{Path: root}, nil
		}
		return Worktree{}, fmt.Errorf("读取工作树: %w", err)
	}
	for _, tree := range trees {
		if !tree.Prunable && (tree.ID == id || (id != "" && normalizeKey(tree.Path) == normalizeKey(id)) || (id == "" && normalizeKey(tree.Path) == normalizeKey(root))) {
			return tree, nil
		}
	}
	return Worktree{}, safety.NewInvalidError("工作树不存在或目录已失效")
}

type gitWorktreeAddPayload struct {
	MainDir         string   `json:"main_dir,omitempty"`
	Path            string   `json:"path,omitempty"`
	ManagedRoot     string   `json:"managed_root,omitempty"`
	Slug            string   `json:"slug,omitempty"`
	Branch          string   `json:"branch,omitempty"`
	CreatedBranch   bool     `json:"created_branch,omitempty"`
	ExpectedHeadSHA string   `json:"expected_head_sha,omitempty"`
	SharedDirs      []string `json:"shared_dirs,omitempty"`
	ProjectID       string   `json:"project_id,omitempty"`
}

type gitWorktreeSnapshotFile struct {
	RelPath    string      `json:"rel_path"`
	Base64     string      `json:"base64,omitempty"`
	Mode       os.FileMode `json:"mode,omitempty"`
	LinkTarget string      `json:"link_target,omitempty"`
}

type worktreeFileLinkOps struct {
	lstat    func(string) (os.FileInfo, error)
	stat     func(string) (os.FileInfo, error)
	readlink func(string) (string, error)
	symlink  func(string, string) error
}

func defaultWorktreeFileLinkOps() worktreeFileLinkOps {
	return worktreeFileLinkOps{
		lstat:    os.Lstat,
		stat:     os.Stat,
		readlink: os.Readlink,
		symlink:  os.Symlink,
	}
}

type gitWorktreeRemovePayload struct {
	MainDir         string                    `json:"main_dir"`
	Path            string                    `json:"path"`
	ManagedRoot     string                    `json:"managed_root,omitempty"`
	Slug            string                    `json:"slug,omitempty"`
	ExpectedSlot    int                       `json:"expected_slot,omitempty"`
	Branch          string                    `json:"branch,omitempty"`
	DeleteBranch    bool                      `json:"delete_branch,omitempty"`
	HeadSHA         string                    `json:"head_sha,omitempty"`
	Detached        bool                      `json:"detached,omitempty"`
	SharedDirs      []string                  `json:"shared_dirs,omitempty"`
	SnapshotFiles   []gitWorktreeSnapshotFile `json:"snapshot_files,omitempty"`
	TrashedWorktree bool                      `json:"trashed_worktree,omitempty"`
}

type worktreeSlotReleasePayload struct {
	ManagedRoot string `json:"managed_root"`
	Slug        string `json:"slug"`
	Slot        int    `json:"slot"`
}

type removeWorktreeOptions struct {
	MainDir                string
	WorktreePath           string
	ManagedRoot            string
	Slug                   string
	Branch                 string
	SharedDirs             []string
	PreRemove              []string
	Env                    map[string]string
	DeleteBranch           bool
	Force                  bool
	AllowDirtyCompensation bool
	RestoreSlot            bool
	PriorSlot              int
}

func attachWorktreeSharedDirs(ctx context.Context, mainDir, wtPath string, sharedDirs []string) error {
	for _, relDir := range sharedDirs {
		relDir = strings.TrimSpace(relDir)
		if relDir == "" {
			continue
		}
		src := filepath.Join(mainDir, filepath.FromSlash(relDir))
		info, err := os.Stat(src)
		if err != nil || !info.IsDir() {
			continue
		}
		dst := filepath.Join(wtPath, filepath.FromSlash(relDir))
		if _, err := os.Lstat(dst); err == nil {
			continue
		}
		if err := createDirLink(ctx, dst, src); err != nil {
			return err
		}
	}
	return nil
}

func detachWorktreeSharedDirs(wtPath string, sharedDirs []string) error {
	for _, relDir := range sharedDirs {
		relDir = strings.TrimSpace(relDir)
		if relDir == "" {
			continue
		}
		dst := filepath.Join(wtPath, filepath.FromSlash(relDir))
		if isDirLink(dst) {
			if err := removeDirLink(dst); err != nil {
				return err
			}
		}
	}
	return nil
}

func matchSnapshotInheritedFiles(wtDir string, patterns []string, lstat, stat func(string) (os.FileInfo, error)) []string {
	seen := map[string]bool{}
	var out []string
	for _, pat := range patterns {
		pat = strings.TrimSpace(pat)
		if pat == "" {
			continue
		}
		matches, err := filepath.Glob(filepath.Join(wtDir, filepath.FromSlash(pat)))
		if err != nil {
			continue
		}
		for _, full := range matches {
			info, lerr := lstat(full)
			if lerr != nil {
				continue
			}
			isSym := info.Mode()&os.ModeSymlink != 0
			if !isSym && info.IsDir() {
				continue
			}
			if isSym {
				if targetInfo, serr := stat(full); serr == nil && targetInfo.IsDir() {
					continue
				}
			}
			rel, rerr := filepath.Rel(wtDir, full)
			if rerr != nil || strings.HasPrefix(rel, "..") {
				continue
			}
			rel = filepath.ToSlash(rel)
			if !seen[rel] {
				seen[rel] = true
				out = append(out, rel)
			}
		}
	}
	sort.Strings(out)
	return out
}

func snapshotWorktreeInheritedFiles(wtDir string, patterns, sharedDirs []string) []gitWorktreeSnapshotFile {
	return snapshotWorktreeInheritedFilesWithOps(wtDir, patterns, sharedDirs, defaultWorktreeFileLinkOps())
}

func snapshotWorktreeInheritedFilesWithOps(wtDir string, patterns, sharedDirs []string, ops worktreeFileLinkOps) []gitWorktreeSnapshotFile {
	const maxTotal = 4 * 1024 * 1024
	const maxFile = 2 * 1024 * 1024
	rels := matchSnapshotInheritedFiles(wtDir, patterns, ops.lstat, ops.stat)
	var out []gitWorktreeSnapshotFile
	var total int64
	for _, rel := range rels {
		skip := false
		for _, sd := range sharedDirs {
			sd = strings.Trim(strings.TrimSpace(filepath.ToSlash(sd)), "/")
			if sd != "" && (rel == sd || strings.HasPrefix(rel, sd+"/")) {
				skip = true
				break
			}
		}
		if skip {
			continue
		}
		full := filepath.Join(wtDir, filepath.FromSlash(rel))
		info, err := ops.lstat(full)
		if err != nil {
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 {
			if targetInfo, tErr := ops.stat(full); tErr == nil && targetInfo.IsDir() {
				continue
			}
			linkTarget, lErr := ops.readlink(full)
			if lErr != nil || strings.TrimSpace(linkTarget) == "" {
				continue
			}
			out = append(out, gitWorktreeSnapshotFile{
				RelPath:    rel,
				LinkTarget: linkTarget,
			})
			continue
		}
		if !info.Mode().IsRegular() || info.Size() > maxFile || total+info.Size() > maxTotal {
			continue
		}
		raw, err := os.ReadFile(full)
		if err != nil {
			continue
		}
		total += int64(len(raw))
		out = append(out, gitWorktreeSnapshotFile{
			RelPath: rel,
			Base64:  base64.StdEncoding.EncodeToString(raw),
			Mode:    info.Mode().Perm(),
		})
	}
	return out
}

func deleteCreatedWorktreeBranchIfAtTip(ctx context.Context, mainDir, branch string, createdBranch bool, expectedHeadSHA string) {
	if !createdBranch || strings.TrimSpace(branch) == "" || strings.TrimSpace(expectedHeadSHA) == "" {
		return
	}
	curOut, err := runGitOut(ctx, mainDir, 5*time.Second, "rev-parse", "--verify", "refs/heads/"+branch)
	if err != nil {
		return
	}
	if strings.EqualFold(strings.TrimSpace(curOut), strings.TrimSpace(expectedHeadSHA)) {
		_, _ = runGitOut(ctx, mainDir, 10*time.Second, "branch", "-D", branch)
	}
}

func isWorktreeLockedInGit(ctx context.Context, mainDir, wtPath string) bool {
	trees, err := ListWorktrees(ctx, mainDir, false)
	if err != nil {
		return false
	}
	targetKey := normalizeKey(wtPath)
	for _, t := range trees {
		if normalizeKey(t.Path) == targetKey {
			return t.Locked
		}
	}
	return false
}

func removeWorktreeGuarded(ctx context.Context, opts removeWorktreeOptions) error {
	absMain, err := filepath.Abs(opts.MainDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	absWt, err := filepath.Abs(opts.WorktreePath)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	if normalizeKey(absMain) == normalizeKey(absWt) {
		return safety.NewBlockedError("worktree_main_protected", "不能删除项目主工作区")
	}
	slug := strings.TrimSpace(opts.Slug)
	if slug == "" {
		slug = filepath.Base(absWt)
	}

	if !opts.AllowDirtyCompensation && isWorktreeLockedInGit(ctx, absMain, absWt) {
		return safety.NewBlockedError("worktree_locked", "Worktree "+slug+" 已被锁定，已拦截删除")
	}

	_, statErr := os.Lstat(absWt)
	if statErr == nil {
		if !opts.AllowDirtyCompensation {
			status, err := safety.InspectGitRepo(ctx, absWt)
			if err != nil {
				return safety.NewBlockedError("worktree_dirty", fmt.Sprintf("无法检查 Worktree %s 状态，已拦截删除: %v", slug, err))
			}
			if status.DirtyCount > 0 || status.UnpushedCount > 0 {
				return safety.NewBlockedError(
					"worktree_dirty",
					fmt.Sprintf("Worktree %s 存在 %d 个未提交改动、%d 个未推送提交，已拦截删除", slug, status.DirtyCount, status.UnpushedCount),
				)
			}
		}
		for _, hookCmd := range opts.PreRemove {
			if cmdStr := strings.TrimSpace(hookCmd); cmdStr != "" {
				_ = runWorktreeHook(ctx, absWt, cmdStr, opts.Env)
			}
		}
		if err := detachWorktreeSharedDirs(absWt, opts.SharedDirs); err != nil {
			return err
		}
		if err := safety.MoveToTrash(absWt, safety.ConfirmToken{Confirmed: true}); err != nil {
			_ = attachWorktreeSharedDirs(ctx, absMain, absWt, opts.SharedDirs)
			return err
		}
	} else if !os.IsNotExist(statErr) {
		return statErr
	}

	if _, err := runGitOut(ctx, absMain, 10*time.Second, "worktree", "prune"); err != nil {
		return err
	}
	if opts.ManagedRoot != "" && opts.Slug != "" {
		slots := loadWorktreeSlots(opts.ManagedRoot)
		if opts.RestoreSlot && opts.PriorSlot > 0 {
			slots[opts.Slug] = opts.PriorSlot
			if err := saveWorktreeSlots(opts.ManagedRoot, slots); err != nil {
				return err
			}
		} else if _, exists := slots[opts.Slug]; exists {
			delete(slots, opts.Slug)
			if err := saveWorktreeSlots(opts.ManagedRoot, slots); err != nil {
				return err
			}
		}
	}
	if opts.DeleteBranch && opts.Branch != "" && opts.Branch != "(detached)" {
		flag := "-d"
		if opts.Force {
			flag = "-D"
		}
		if _, err := runGitOut(ctx, absMain, 10*time.Second, "branch", flag, opts.Branch); err != nil {
			return err
		}
	}
	return nil
}

func restoreRemovedWorktree(ctx context.Context, p gitWorktreeRemovePayload) error {
	return restoreRemovedWorktreeWithOps(ctx, p, defaultWorktreeFileLinkOps())
}

func restoreRemovedWorktreeWithOps(ctx context.Context, p gitWorktreeRemovePayload, ops worktreeFileLinkOps) error {
	if p.MainDir == "" || p.Path == "" {
		return nil
	}
	if _, err := os.Lstat(p.Path); err == nil {
		return safety.NewBlockedError("worktree_exists", "目标 Worktree 目录已存在，无法回滚恢复: "+p.Path)
	} else if !os.IsNotExist(err) {
		return err
	}
	if p.ManagedRoot != "" && p.Slug != "" && p.ExpectedSlot > 0 {
		slots := loadWorktreeSlots(p.ManagedRoot)
		if curSlot := slots[p.Slug]; curSlot != p.ExpectedSlot {
			return safety.NewBlockedError("worktree_slot_conflict", fmt.Sprintf("工作树 %s 预期槽位 %d 尚未恢复 (当前=%d)，已暂停重建目录", p.Slug, p.ExpectedSlot, curSlot))
		}
	}

	useBranch := false
	if !p.Detached && p.Branch != "" && p.Branch != "(detached)" {
		branchSHAOut, err := runGitOut(ctx, p.MainDir, 5*time.Second, "rev-parse", "--verify", "--quiet", "refs/heads/"+p.Branch)
		if err != nil {
			return safety.NewBlockedError("worktree_branch_missing", fmt.Sprintf("分支 %s 尚未恢复，已暂停重建 Worktree 目录", p.Branch))
		}
		if p.DeleteBranch && p.HeadSHA != "" && !strings.EqualFold(strings.TrimSpace(branchSHAOut), p.HeadSHA) {
			return safety.NewBlockedError("worktree_branch_conflict", fmt.Sprintf("分支 %s 指向已变化 (%s != %s)，已拦截重建 Worktree 目录", p.Branch, strings.TrimSpace(branchSHAOut), p.HeadSHA))
		}
		useBranch = true
	}

	if err := os.MkdirAll(filepath.Dir(p.Path), 0o755); err != nil {
		return err
	}

	if useBranch {
		if _, wErr := runGitOut(ctx, p.MainDir, 30*time.Second, "worktree", "add", p.Path, p.Branch); wErr != nil {
			return wErr
		}
	} else {
		if p.HeadSHA == "" {
			return safety.NewInvalidError("缺少可恢复的工作树提交哈希")
		}
		if _, wErr := runGitOut(ctx, p.MainDir, 30*time.Second, "worktree", "add", "--detach", p.Path, p.HeadSHA); wErr != nil {
			return wErr
		}
	}

	for _, sf := range p.SnapshotFiles {
		cleanRel, rErr := sanitizeRelGitPath(sf.RelPath)
		if rErr != nil {
			return rErr
		}
		full := filepath.Join(p.Path, filepath.FromSlash(cleanRel))
		if sf.LinkTarget != "" {
			if _, lErr := ops.lstat(full); lErr == nil {
				continue
			} else if !os.IsNotExist(lErr) {
				return lErr
			}
			if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
				return err
			}
			if err := ops.symlink(sf.LinkTarget, full); err != nil {
				return err
			}
			continue
		}
		data, err := base64.StdEncoding.DecodeString(sf.Base64)
		if err != nil {
			return err
		}
		mode := sf.Mode
		if mode == 0 {
			mode = 0o644
		}
		if err := safety.WriteFileAtomic(full, data, mode); err != nil {
			return err
		}
	}
	return attachWorktreeSharedDirs(ctx, p.MainDir, p.Path, p.SharedDirs)
}

func replayWorktreeSlotRelease(_ context.Context, raw json.RawMessage) error {
	var p worktreeSlotReleasePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return err
	}
	if p.ManagedRoot == "" || p.Slug == "" || p.Slot <= 0 {
		return nil
	}
	slots := loadWorktreeSlots(p.ManagedRoot)
	for slug, slot := range slots {
		if slug != p.Slug && slot == p.Slot {
			return safety.NewBlockedError("worktree_slot_conflict", fmt.Sprintf("槽位 %d 已被工作树 %s 占用，无法回滚", p.Slot, slug))
		}
	}
	if cur, exists := slots[p.Slug]; exists && cur != p.Slot {
		return safety.NewBlockedError("worktree_slot_conflict", fmt.Sprintf("工作树 %s 槽位已变更为 %d，无法回滚", p.Slug, cur))
	}
	slots[p.Slug] = p.Slot
	return saveWorktreeSlots(p.ManagedRoot, slots)
}

func init() {
	safety.RegisterReplayer("worktree_inherit_files", func(context.Context, json.RawMessage) error {
		return nil
	})
	safety.RegisterReplayer("worktree_shared_dirs", func(context.Context, json.RawMessage) error {
		return nil
	})
	safety.RegisterReplayer("worktree_post_create", func(context.Context, json.RawMessage) error {
		return nil
	})
	safety.RegisterReplayer("git_worktree_add", func(ctx context.Context, raw json.RawMessage) error {
		var p gitWorktreeAddPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		if p.MainDir == "" || p.Path == "" {
			return nil
		}
		if err := removeWorktreeGuarded(ctx, removeWorktreeOptions{
			MainDir:      p.MainDir,
			WorktreePath: p.Path,
			ManagedRoot:  p.ManagedRoot,
			Slug:         p.Slug,
			SharedDirs:   p.SharedDirs,
		}); err != nil {
			return err
		}
		deleteCreatedWorktreeBranchIfAtTip(ctx, p.MainDir, p.Branch, p.CreatedBranch, p.ExpectedHeadSHA)
		return nil
	})
	safety.RegisterReplayer("git_worktree_remove", func(ctx context.Context, raw json.RawMessage) error {
		var p gitWorktreeRemovePayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		if !p.TrashedWorktree {
			return nil
		}
		return restoreRemovedWorktree(ctx, p)
	})
	safety.RegisterReplayer("worktree_slot_release", replayWorktreeSlotRelease)
}
