package projects

import (
	"context"
	"crypto/sha256"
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
	wtSlugSanitizer = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)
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

	managedRoot := ResolveWorktreeRoot(projectID, absMain, globalCfg, projCfg)
	wtPath := filepath.Join(managedRoot, slug)
	if _, err := os.Lstat(wtPath); err == nil {
		return WorktreeInfo{}, safety.NewBlockedError("worktree_exists", "目标 Worktree 目录已存在: "+wtPath)
	}

	slots := loadWorktreeSlots(managedRoot)
	slot := allocateSlot(slots, slug)
	wtEnv := renderWorktreeEnv(projectID, slug, branch, slot, projCfg)

	var steps []safety.TxStep
	steps = append(steps, safety.TxStep{
		Kind:    "git_worktree_add",
		Target:  wtPath,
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
			return saveWorktreeSlots(managedRoot, slots)
		},
		Rollback: func(c context.Context) error {
			_, _ = runGitOut(c, absMain, 15*time.Second, "worktree", "remove", "--force", wtPath)
			delete(slots, slug)
			_ = saveWorktreeSlots(managedRoot, slots)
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
				for _, relDir := range projCfg.SharedDirs {
					relDir = strings.TrimSpace(relDir)
					if relDir == "" {
						continue
					}
					src := filepath.Join(absMain, filepath.FromSlash(relDir))
					info, err := os.Stat(src)
					if err != nil || !info.IsDir() {
						continue
					}
					dst := filepath.Join(wtPath, filepath.FromSlash(relDir))
					if _, err := os.Lstat(dst); err == nil {
						continue
					}
					if err := createDirLink(c, dst, src); err != nil {
						return err
					}
				}
				return nil
			},
			Rollback: func(_ context.Context) error {
				for _, relDir := range projCfg.SharedDirs {
					dst := filepath.Join(wtPath, filepath.FromSlash(relDir))
					if isDirLink(dst) {
						_ = removeDirLink(dst)
					}
				}
				return nil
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

	if _, err := safety.RunJournaled(ctx, m.dataDir, "创建受管 Worktree "+slug, telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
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
	env := os.Environ()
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
	if !force && (target.DirtyCount > 0 || target.UnpushedCount > 0) {
		return safety.NewBlockedError(
			"worktree_dirty",
			fmt.Sprintf("Worktree %s 存在 %d 个未提交改动、%d 个未推送提交，已拦截删除", target.Slug, target.DirtyCount, target.UnpushedCount),
		)
	}

	managedRoot := ResolveWorktreeRoot(projectID, absMain, globalCfg, projCfg)
	step := safety.TxStep{
		Kind:    "git_worktree_remove",
		Target:  absWt,
		Summary: "移除 Worktree " + target.Slug,
		Apply: func(c context.Context) error {
			// 先执行 pre_remove 钩子
			for _, hookCmd := range projCfg.PreRemove {
				if cmdStr := strings.TrimSpace(hookCmd); cmdStr != "" {
					_ = runWorktreeHook(c, absWt, cmdStr, target.Env)
				}
			}
			// 必须先解除共享目录联接/软链，避免误删主工作区依赖目录
			for _, relDir := range projCfg.SharedDirs {
				dst := filepath.Join(absWt, filepath.FromSlash(relDir))
				if isDirLink(dst) {
					if err := removeDirLink(dst); err != nil {
						return err
					}
				}
			}
			args := []string{"worktree", "remove"}
			if force {
				args = append(args, "--force")
			}
			args = append(args, absWt)
			if _, err := runGitOut(c, absMain, 20*time.Second, args...); err != nil {
				// 目录可能已丢失或无法直接 remove，尝试移入回收站后 prune
				if _, serr := os.Lstat(absWt); serr == nil {
					if terr := safety.MoveToTrash(absWt, tok); terr != nil {
						return err
					}
				}
			}
			_, _ = runGitOut(c, absMain, 10*time.Second, "worktree", "prune")
			if target.Managed {
				slots := loadWorktreeSlots(managedRoot)
				delete(slots, target.Slug)
				_ = saveWorktreeSlots(managedRoot, slots)
			}
			if deleteBranch && target.Branch != "" && target.Branch != "(detached)" {
				flag := "-d"
				if force {
					flag = "-D"
				}
				_, _ = runGitOut(c, absMain, 10*time.Second, "branch", flag, target.Branch)
			}
			return nil
		},
	}
	_, err = safety.RunJournaled(ctx, m.dataDir, "删除 Worktree "+target.Slug, telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{step})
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
