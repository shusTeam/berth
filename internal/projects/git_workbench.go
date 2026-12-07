package projects

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type GitFileDiffResult struct {
	Path      string `json:"path"`
	Staged    bool   `json:"staged"`
	Untracked bool   `json:"untracked,omitempty"`
	Binary    bool   `json:"binary,omitempty"`
	Patch     string `json:"patch"`
	Truncated bool   `json:"truncated,omitempty"`
}

type GitBranchInfo struct {
	Name      string `json:"name"`
	IsCurrent bool   `json:"is_current"`
	IsRemote  bool   `json:"is_remote"`
	Upstream  string `json:"upstream,omitempty"`
	Track     string `json:"track,omitempty"`
	Subject   string `json:"subject,omitempty"`
	ShortHash string `json:"short_hash,omitempty"`
}

type GitStashEntry struct {
	Ref       string `json:"ref"`
	Branch    string `json:"branch,omitempty"`
	Message   string `json:"message"`
	Timestamp string `json:"timestamp,omitempty"`
}

const maxGitDiffBytes = 256 * 1024

func sanitizeRelGitPath(rel string) (string, error) {
	clean := strings.TrimSpace(strings.ReplaceAll(rel, "\\", "/"))
	if clean == "" || strings.HasPrefix(clean, "/") || strings.Contains(clean, "..") {
		return "", safety.NewInvalidError("Git 文件路径无效")
	}
	if strings.EqualFold(strings.Split(clean, "/")[0], ".git") {
		return "", safety.NewInvalidError("不允许操作 .git 内部路径")
	}
	return clean, nil
}

func (m *Manager) GetGitFileDiff(ctx context.Context, projectDir, relPath string, staged bool) (GitFileDiffResult, error) {
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return GitFileDiffResult{}, safety.NewInvalidError(err.Error())
	}
	clean, err := sanitizeRelGitPath(relPath)
	if err != nil {
		return GitFileDiffResult{}, err
	}

	args := []string{"--literal-pathspecs", "diff", "--no-color", "--unified=3"}
	if staged {
		args = append(args, "--cached")
	}
	args = append(args, "--", clean)
	patch, err := runGitOut(ctx, abs, 8*time.Second, args...)
	if err != nil {
		return GitFileDiffResult{}, safety.NewInvalidError("读取文件 Diff 失败: " + err.Error())
	}

	untracked := false
	binary := strings.Contains(patch, "Binary files ") && strings.Contains(patch, " differ")
	if strings.TrimSpace(patch) == "" && !staged {
		// 检查是否为未跟踪新文件：直接读取内容拼成 unified diff 展示
		st, _ := runGitOut(ctx, abs, 4*time.Second, "status", "--porcelain=v1", "--", clean)
		if strings.HasPrefix(st, "??") {
			untracked = true
			full := filepath.Join(abs, filepath.FromSlash(clean))
			raw, rerr := os.ReadFile(full)
			if rerr == nil {
				if !utf8.Valid(raw) || strings.ContainsRune(string(raw), '\x00') {
					return GitFileDiffResult{Path: clean, Staged: false, Untracked: true, Binary: true}, nil
				}
				truncated := false
				if len(raw) > maxGitDiffBytes {
					raw = raw[:maxGitDiffBytes]
					truncated = true
				}
				lines := strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")
				var sb strings.Builder
				fmt.Fprintf(&sb, "--- /dev/null\n+++ b/%s\n@@ -0,0 +1,%d @@\n", clean, len(lines))
				for _, ln := range lines {
					sb.WriteByte('+')
					sb.WriteString(ln)
					sb.WriteByte('\n')
				}
				return GitFileDiffResult{
					Path:      clean,
					Staged:    false,
					Untracked: true,
					Patch:     sb.String(),
					Truncated: truncated,
				}, nil
			}
		}
	}

	truncated := false
	if len(patch) > maxGitDiffBytes {
		patch = strings.ToValidUTF8(patch[:maxGitDiffBytes], "")
		truncated = true
	}
	return GitFileDiffResult{
		Path:      clean,
		Staged:    staged,
		Untracked: untracked,
		Binary:    binary,
		Patch:     patch,
		Truncated: truncated,
	}, nil
}

func (m *Manager) StageGitFiles(ctx context.Context, projectDir string, paths []string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "暂存 Git 文件"); err != nil {
		return err
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	if len(paths) == 0 {
		_, err = runGitOut(ctx, abs, 10*time.Second, "add", "-A")
		return err
	}
	cleaned := make([]string, 0, len(paths))
	for _, p := range paths {
		c, cerr := sanitizeRelGitPath(p)
		if cerr != nil {
			return cerr
		}
		cleaned = append(cleaned, c)
	}
	args := append([]string{"--literal-pathspecs", "add", "--"}, cleaned...)
	_, err = runGitOut(ctx, abs, 10*time.Second, args...)
	return err
}

func (m *Manager) UnstageGitFiles(ctx context.Context, projectDir string, paths []string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "取消暂存 Git 文件"); err != nil {
		return err
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	if len(paths) == 0 {
		if _, err = runGitOut(ctx, abs, 10*time.Second, "reset", "HEAD", "--"); err != nil {
			// 尚无任何提交的新仓库用 rm --cached -r .
			_, err = runGitOut(ctx, abs, 10*time.Second, "rm", "--cached", "-r", "--quiet", ".")
		}
		return err
	}
	cleaned := make([]string, 0, len(paths))
	for _, p := range paths {
		c, cerr := sanitizeRelGitPath(p)
		if cerr != nil {
			return cerr
		}
		cleaned = append(cleaned, c)
	}
	args := append([]string{"--literal-pathspecs", "reset", "HEAD", "--"}, cleaned...)
	if _, err = runGitOut(ctx, abs, 10*time.Second, args...); err != nil {
		args2 := append([]string{"--literal-pathspecs", "rm", "--cached", "-f", "--"}, cleaned...)
		_, err = runGitOut(ctx, abs, 10*time.Second, args2...)
	}
	return err
}

type gitDiscardRecord struct {
	Path            string      `json:"path"`
	IndexStatus     string      `json:"index_status,omitempty"`
	WorktreeStatus  string      `json:"worktree_status,omitempty"`
	IndexMode       string      `json:"index_mode,omitempty"`
	IndexSHA        string      `json:"index_sha,omitempty"`
	PreExists       bool        `json:"pre_exists"`
	PreSHA256       string      `json:"pre_sha256,omitempty"`
	PreIndexSHA     string      `json:"pre_index_sha,omitempty"`
	WorktreeExisted bool        `json:"worktree_existed"`
	WorktreeBase64  string      `json:"worktree_base64,omitempty"`
	Mode            os.FileMode `json:"mode,omitempty"`
	PostExists      bool        `json:"post_exists"`
	PostSHA256      string      `json:"post_sha256,omitempty"`
	PostMode        os.FileMode `json:"post_mode,omitempty"`
	PostIndexSHA    string      `json:"post_index_sha,omitempty"`
	PostIndexMode   string      `json:"post_index_mode,omitempty"`
}

type gitIndexEntry struct {
	Mode  string
	SHA   string
	Stage string
}

type gitDiscardPayload struct {
	Dir             string             `json:"dir"`
	ApplyIncomplete bool               `json:"apply_incomplete,omitempty"`
	Files           []gitDiscardRecord `json:"files"`
}

type gitBranchDeletePayload struct {
	Dir            string `json:"dir"`
	Branch         string `json:"branch"`
	SHA            string `json:"sha"`
	UpstreamRemote string `json:"upstream_remote,omitempty"`
	UpstreamMerge  string `json:"upstream_merge,omitempty"`
}

type gitStashDropPayload struct {
	Dir     string `json:"dir"`
	SHA     string `json:"sha"`
	Message string `json:"message,omitempty"`
}

func init() {
	safety.RegisterReplayer("git_discard_file", replayGitDiscardFiles)
	safety.RegisterReplayer("git_discard_files", replayGitDiscardFiles)
	safety.RegisterReplayer("git_branch_delete", replayGitBranchDelete)
	safety.RegisterReplayer("git_stash_drop", replayGitStashDrop)
}

func replayGitDiscardFiles(ctx context.Context, raw json.RawMessage) error {
	var p gitDiscardPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return err
	}
	if p.ApplyIncomplete {
		if p.Dir == "" || len(p.Files) == 0 {
			return nil
		}
		for _, f := range p.Files {
			if err := compensateGitDiscardRecord(ctx, p.Dir, f); err != nil {
				return err
			}
		}
		return nil
	}
	return restoreDiscardedGitFiles(ctx, p)
}

func sameWorktreePermForOS(goos string, got, want os.FileMode) bool {
	if want == 0 {
		return true
	}
	if goos == "windows" {
		return (got & 0o200) == (want & 0o200)
	}
	return got.Perm() == want.Perm()
}

func sameWorktreePerm(got, want os.FileMode) bool {
	return sameWorktreePermForOS(runtime.GOOS, got, want)
}

func restoreDiscardedGitFiles(ctx context.Context, p gitDiscardPayload) error {
	if p.Dir == "" || len(p.Files) == 0 {
		return nil
	}
	paths := make([]string, 0, len(p.Files))
	for _, f := range p.Files {
		paths = append(paths, f.Path)
	}
	curIdxEntries, err := inspectGitIndexEntriesChecked(ctx, p.Dir, paths)
	if err != nil {
		return err
	}

	type preparedRestore struct {
		rec             gitDiscardRecord
		restoredData    []byte
		wantIdxMode     string
		wantIdxSHA      string
		needIndexUpdate bool
		needDiskRestore bool
	}
	plans := make([]preparedRestore, 0, len(p.Files))

	for _, f := range p.Files {
		var restoredData []byte
		restoredSHA256 := ""
		if f.WorktreeExisted {
			decoded, dErr := base64.StdEncoding.DecodeString(f.WorktreeBase64)
			if dErr != nil {
				return dErr
			}
			restoredData = decoded
			rSum := sha256.Sum256(decoded)
			restoredSHA256 = hex.EncodeToString(rSum[:])
		}

		full := filepath.Join(p.Dir, filepath.FromSlash(f.Path))
		info, statErr := os.Lstat(full)
		if statErr != nil && !os.IsNotExist(statErr) {
			return statErr
		}
		curExists := statErr == nil
		curIsRegular := curExists && info.Mode().IsRegular()
		curDiskSHA := ""
		if curIsRegular {
			raw, rErr := os.ReadFile(full)
			if rErr != nil {
				return rErr
			}
			sum := sha256.Sum256(raw)
			curDiskSHA = hex.EncodeToString(sum[:])
		}

		var diskMatchesPost bool
		if f.PostExists {
			diskMatchesPost = curIsRegular && strings.EqualFold(curDiskSHA, f.PostSHA256) && sameWorktreePerm(info.Mode().Perm(), f.PostMode)
		} else {
			diskMatchesPost = !curExists
		}
		var diskMatchesRestored bool
		if f.WorktreeExisted {
			diskMatchesRestored = curIsRegular && strings.EqualFold(curDiskSHA, restoredSHA256) && sameWorktreePerm(info.Mode().Perm(), f.Mode)
		} else {
			diskMatchesRestored = !curExists
		}
		if !diskMatchesPost && !diskMatchesRestored {
			if curExists && !curIsRegular {
				return safety.NewBlockedError("git_discard_diverged", fmt.Sprintf("丢弃后的文件 %s 类型已变化，已拦截回滚", f.Path))
			}
			if f.PostExists && !curExists {
				return safety.NewBlockedError("git_discard_diverged", fmt.Sprintf("丢弃后的文件 %s 已被删除或移动，已拦截回滚", f.Path))
			}
			if !f.PostExists && curExists {
				return safety.NewBlockedError("git_discard_diverged", fmt.Sprintf("丢弃后的文件 %s 已被重新创建，已拦截回滚", f.Path))
			}
			return safety.NewBlockedError("git_discard_diverged", fmt.Sprintf("丢弃后的文件 %s 已被修改，已拦截回滚", f.Path))
		}

		curEntries := curIdxEntries[filepath.ToSlash(f.Path)]
		for _, e := range curEntries {
			if e.Stage == "1" || e.Stage == "2" || e.Stage == "3" || e.Stage != "0" {
				return safety.NewBlockedError("git_discard_diverged", fmt.Sprintf("丢弃后的文件 %s 处于未解决合并冲突状态，已拦截回滚", f.Path))
			}
		}
		curIndexMode, curIndexSHA := "", ""
		if len(curEntries) > 0 {
			curIndexMode, curIndexSHA = curEntries[0].Mode, curEntries[0].SHA
		}
		wantIdxMode, wantIdxSHA := "", ""
		if f.IndexSHA != "" && f.IndexMode != "" {
			wantIdxMode, wantIdxSHA = f.IndexMode, f.IndexSHA
		}
		idxMatchesPost := strings.EqualFold(curIndexSHA, f.PostIndexSHA) &&
			(f.PostIndexSHA == "" || f.PostIndexMode == "" || curIndexMode == f.PostIndexMode)
		idxMatchesRestored := strings.EqualFold(curIndexSHA, wantIdxSHA) &&
			(wantIdxSHA == "" || wantIdxMode == "" || curIndexMode == wantIdxMode)
		if !idxMatchesPost && !idxMatchesRestored {
			return safety.NewBlockedError("git_discard_diverged", fmt.Sprintf("丢弃后的文件 %s 暂存区状态已变化，已拦截回滚", f.Path))
		}

		plans = append(plans, preparedRestore{
			rec:             f,
			restoredData:    restoredData,
			wantIdxMode:     wantIdxMode,
			wantIdxSHA:      wantIdxSHA,
			needIndexUpdate: !idxMatchesRestored,
			needDiskRestore: !diskMatchesRestored,
		})
	}

	// 先恢复 Git 暂存区，再恢复磁盘工作区：若遇到 index.lock 失败，磁盘不会进入“只恢复了一半”且难以续做的分歧状态；
	// 即使先前已部分写入磁盘，重试时也能识别 Restored 磁盘状态并继续补齐暂存区。
	for _, pl := range plans {
		if !pl.needIndexUpdate {
			continue
		}
		if pl.wantIdxSHA != "" && pl.wantIdxMode != "" {
			if _, err := runGitOut(ctx, p.Dir, 10*time.Second, "update-index", "--add", "--cacheinfo", pl.wantIdxMode+","+pl.wantIdxSHA+","+pl.rec.Path); err != nil {
				return err
			}
		} else {
			if _, err := runGitOut(ctx, p.Dir, 10*time.Second, "--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "-f", "--", pl.rec.Path); err != nil {
				return err
			}
		}
	}

	for _, pl := range plans {
		if !pl.needDiskRestore {
			continue
		}
		full := filepath.Join(p.Dir, filepath.FromSlash(pl.rec.Path))
		if pl.rec.WorktreeExisted {
			if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
				return err
			}
			mode := pl.rec.Mode
			if mode == 0 {
				mode = 0o644
			}
			if err := safety.WriteFileAtomic(full, pl.restoredData, mode); err != nil {
				return err
			}
			if err := os.Chmod(full, mode); err != nil {
				return err
			}
		} else {
			if rmErr := os.Remove(full); rmErr != nil && !os.IsNotExist(rmErr) {
				return rmErr
			}
		}
	}
	return nil
}

func isRegularGitMode(mode string) bool {
	return mode == "100644" || mode == "100755"
}

func inspectGitTreeEntryMode(ctx context.Context, abs, treeish, relPath string) (string, bool, error) {
	out, err := runGitOut(ctx, abs, 5*time.Second, "--literal-pathspecs", "ls-tree", "-z", treeish, "--", relPath)
	if err != nil {
		return "", false, err
	}
	for _, row := range strings.Split(out, "\x00") {
		if strings.TrimSpace(row) == "" {
			continue
		}
		meta, _, ok := strings.Cut(row, "\t")
		if !ok {
			continue
		}
		fields := strings.Fields(meta)
		if len(fields) >= 3 {
			return fields[0], true, nil
		}
	}
	return "", false, nil
}

func compensateGitDiscardRecord(ctx context.Context, dir string, rec gitDiscardRecord) error {
	// 先恢复 Git 暂存区，再恢复磁盘文件与权限：遇到 index.lock 时可在释放锁后无分歧重放本步骤。
	if rec.IndexSHA != "" && rec.IndexMode != "" {
		if _, err := runGitOut(ctx, dir, 10*time.Second, "update-index", "--add", "--cacheinfo", rec.IndexMode+","+rec.IndexSHA+","+rec.Path); err != nil {
			return err
		}
	} else {
		if _, err := runGitOut(ctx, dir, 10*time.Second, "--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "-f", "--", rec.Path); err != nil {
			return err
		}
	}
	full := filepath.Join(dir, filepath.FromSlash(rec.Path))
	if rec.WorktreeExisted {
		data, err := base64.StdEncoding.DecodeString(rec.WorktreeBase64)
		if err != nil {
			return err
		}
		if info, stErr := os.Lstat(full); stErr == nil && !info.Mode().IsRegular() {
			if rmErr := os.Remove(full); rmErr != nil {
				return rmErr
			}
		}
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return err
		}
		mode := rec.Mode
		if mode == 0 {
			mode = 0o644
		}
		if err := safety.WriteFileAtomic(full, data, mode); err != nil {
			return err
		}
		if err := os.Chmod(full, mode); err != nil {
			return err
		}
	} else {
		if rmErr := os.Remove(full); rmErr != nil && !os.IsNotExist(rmErr) {
			return rmErr
		}
	}
	return nil
}

var testGitDiscardAfterApplyHook func(relPath string) error

func replayGitBranchDelete(ctx context.Context, raw json.RawMessage) error {
	var p gitBranchDeletePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return err
	}
	if p.Dir == "" || p.Branch == "" || p.SHA == "" {
		return nil
	}
	if _, err := runGitOut(ctx, p.Dir, 10*time.Second, "branch", "--", p.Branch, p.SHA); err != nil {
		return err
	}
	if p.UpstreamRemote != "" {
		_, _ = runGitOut(ctx, p.Dir, 5*time.Second, "config", "branch."+p.Branch+".remote", p.UpstreamRemote)
	}
	if p.UpstreamMerge != "" {
		_, _ = runGitOut(ctx, p.Dir, 5*time.Second, "config", "branch."+p.Branch+".merge", p.UpstreamMerge)
	}
	return nil
}

func replayGitStashDrop(ctx context.Context, raw json.RawMessage) error {
	var p gitStashDropPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return err
	}
	if p.Dir == "" || p.SHA == "" {
		return nil
	}
	args := []string{"stash", "store"}
	if msg := strings.TrimSpace(p.Message); msg != "" {
		args = append(args, "-m", msg)
	}
	args = append(args, p.SHA)
	_, err := runGitOut(ctx, p.Dir, 10*time.Second, args...)
	return err
}

func inspectGitIndexEntriesChecked(ctx context.Context, abs string, paths []string) (map[string][]gitIndexEntry, error) {
	entries := map[string][]gitIndexEntry{}
	if len(paths) == 0 {
		return entries, nil
	}
	args := append([]string{"--literal-pathspecs", "ls-files", "-s", "-z", "--"}, paths...)
	out, err := runGitOut(ctx, abs, 8*time.Second, args...)
	if err != nil {
		return nil, err
	}
	for _, row := range strings.Split(out, "\x00") {
		if strings.TrimSpace(row) == "" {
			continue
		}
		meta, rel, ok := strings.Cut(row, "\t")
		if !ok {
			continue
		}
		parts := strings.Fields(meta)
		if len(parts) >= 3 {
			key := filepath.ToSlash(rel)
			entries[key] = append(entries[key], gitIndexEntry{
				Mode:  parts[0],
				SHA:   parts[1],
				Stage: parts[2],
			})
		}
	}
	return entries, nil
}

func computeHeadDiscardExpectation(ctx context.Context, abs, relPath string) (postExists bool, postSHA256, postIndexSHA, postIndexMode string, err error) {
	out, lsErr := runGitOut(ctx, abs, 5*time.Second, "--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", relPath)
	if lsErr != nil || strings.TrimSpace(out) == "" {
		return false, "", "", "", nil
	}
	for _, row := range strings.Split(out, "\x00") {
		if strings.TrimSpace(row) == "" {
			continue
		}
		meta, _, ok := strings.Cut(row, "\t")
		if !ok {
			continue
		}
		fields := strings.Fields(meta)
		if len(fields) < 3 || fields[1] != "blob" {
			continue
		}
		catOut, catErr := runGitOut(ctx, abs, 8*time.Second, "cat-file", "-p", "HEAD:"+relPath)
		if catErr != nil {
			return false, "", "", "", catErr
		}
		sum := sha256.Sum256([]byte(catOut))
		return true, hex.EncodeToString(sum[:]), fields[2], fields[0], nil
	}
	return false, "", "", "", nil
}

func (m *Manager) DiscardGitFiles(ctx context.Context, projectDir string, paths []string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "丢弃工作区改动"); err != nil {
		return err
	}
	if len(paths) == 0 {
		return safety.NewInvalidError("请指定要丢弃改动的文件")
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}

	lock, err := safety.AcquireLock(m.dataDir)
	if err != nil {
		return err
	}
	defer lock.Release()

	health, err := m.InspectGitWorkspace(ctx, abs)
	if err != nil || !health.IsGitRepo {
		return safety.NewInvalidError("无效 Git 仓库")
	}
	statusByPath := map[string]GitChangedFile{}
	for _, f := range health.ChangedFiles {
		statusByPath[f.Path] = f
	}

	var cleanPaths []string
	seen := map[string]bool{}
	for _, p := range paths {
		c, cerr := sanitizeRelGitPath(p)
		if cerr != nil {
			return cerr
		}
		if !seen[c] {
			seen[c] = true
			cleanPaths = append(cleanPaths, c)
		}
	}
	idxEntries, err := inspectGitIndexEntriesChecked(ctx, abs, cleanPaths)
	if err != nil {
		return err
	}

	for _, c := range cleanPaths {
		for _, e := range idxEntries[c] {
			if e.Stage == "1" || e.Stage == "2" || e.Stage == "3" || e.Stage != "0" {
				return safety.NewBlockedError("git_conflict_unresolved", "存在未解决合并冲突的文件不支持直接丢弃，请先解决冲突")
			}
		}
		if st, ok := statusByPath[c]; ok && (st.IndexStatus == "U" || st.WorktreeStatus == "U") {
			return safety.NewBlockedError("git_conflict_unresolved", "存在未解决合并冲突的文件不支持直接丢弃，请先解决冲突")
		}
	}

	const maxSnapshotBytes = 4 * 1024 * 1024
	var totalSnap int64
	steps := make([]safety.TxStep, 0, len(cleanPaths))

	for _, c := range cleanPaths {
		f := statusByPath[c]
		rec := gitDiscardRecord{
			Path:           c,
			IndexStatus:    f.IndexStatus,
			WorktreeStatus: f.WorktreeStatus,
		}
		if entries := idxEntries[c]; len(entries) > 0 {
			rec.IndexMode = entries[0].Mode
			rec.IndexSHA = entries[0].SHA
			rec.PreIndexSHA = entries[0].SHA
		}
		full := filepath.Join(abs, filepath.FromSlash(c))
		if info, stErr := os.Lstat(full); stErr == nil {
			if !info.Mode().IsRegular() {
				return safety.NewInvalidError("暂不支持对非常规文件执行可回滚丢弃: " + c)
			}
			if info.Size() > 2*1024*1024 || totalSnap+info.Size() > maxSnapshotBytes {
				return safety.NewInvalidError("所选文件超出可回滚丢弃快照上限 (4 MiB)")
			}
			raw, rErr := os.ReadFile(full)
			if rErr != nil {
				return rErr
			}
			totalSnap += int64(len(raw))
			sum := sha256.Sum256(raw)
			rec.PreExists = true
			rec.PreSHA256 = hex.EncodeToString(sum[:])
			rec.WorktreeExisted = true
			rec.WorktreeBase64 = base64.StdEncoding.EncodeToString(raw)
			rec.Mode = info.Mode().Perm()
		} else if !os.IsNotExist(stErr) {
			return stErr
		}

		isUntracked := f.IndexStatus == "?" || f.WorktreeStatus == "?"
		isStagedAdded := f.IndexStatus == "A"
		isStagedTracked := !isUntracked && !isStagedAdded && f.IndexStatus != "" && f.IndexStatus != " "

		if isStagedTracked {
			headMode, headExists, hErr := inspectGitTreeEntryMode(ctx, abs, "HEAD", c)
			if hErr != nil {
				return hErr
			}
			if !headExists || !isRegularGitMode(headMode) {
				return safety.NewInvalidError("暂不支持丢弃目标版本为非常规文件的路径: " + c)
			}
		} else if !isUntracked && !isStagedAdded && rec.PreIndexSHA != "" && !isRegularGitMode(rec.IndexMode) {
			return safety.NewInvalidError("暂不支持丢弃目标版本为非常规文件的路径: " + c)
		}

		rel := c
		capturedRec := rec
		appliedPayload := gitDiscardPayload{Dir: abs, Files: []gitDiscardRecord{rec}}
		mutated := false
		postRecorded := false
		steps = append(steps, safety.TxStep{
			Kind:               "git_discard_file",
			Target:             rel,
			Summary:            "丢弃工作区改动 " + rel,
			Payload:            appliedPayload,
			RollbackOnApplyErr: true,
			UpdatePayload: func() any {
				return appliedPayload
			},
			Apply: func(cctx context.Context) error {
				curInfo, curStatErr := os.Lstat(full)
				if capturedRec.PreExists {
					if curStatErr != nil {
						if os.IsNotExist(curStatErr) {
							return safety.NewBlockedError("git_discard_changed", fmt.Sprintf("丢弃前文件 %s 已被删除，已拦截丢弃", rel))
						}
						return curStatErr
					}
					if !curInfo.Mode().IsRegular() {
						return safety.NewBlockedError("git_discard_changed", fmt.Sprintf("丢弃前文件 %s 类型已变化，已拦截丢弃", rel))
					}
					curRaw, rErr := os.ReadFile(full)
					if rErr != nil {
						return rErr
					}
					curSum := sha256.Sum256(curRaw)
					if !strings.EqualFold(hex.EncodeToString(curSum[:]), capturedRec.PreSHA256) {
						return safety.NewBlockedError("git_discard_changed", fmt.Sprintf("丢弃前文件 %s 磁盘内容已变化，已拦截丢弃", rel))
					}
				} else {
					if curStatErr == nil {
						return safety.NewBlockedError("git_discard_changed", fmt.Sprintf("丢弃前文件 %s 已被重新创建，已拦截丢弃", rel))
					}
					if !os.IsNotExist(curStatErr) {
						return curStatErr
					}
				}

				curIdxMap, idxErr := inspectGitIndexEntriesChecked(cctx, abs, []string{rel})
				if idxErr != nil {
					return idxErr
				}
				curIdxMode, curIdxSHA := "", ""
				for _, e := range curIdxMap[rel] {
					if e.Stage == "1" || e.Stage == "2" || e.Stage == "3" || e.Stage != "0" {
						return safety.NewBlockedError("git_conflict_unresolved", "存在未解决合并冲突的文件不支持直接丢弃，请先解决冲突")
					}
					curIdxMode = e.Mode
					curIdxSHA = e.SHA
				}
				if !strings.EqualFold(curIdxSHA, capturedRec.PreIndexSHA) {
					return safety.NewBlockedError("git_discard_changed", fmt.Sprintf("丢弃前文件 %s 暂存区状态已变化，已拦截丢弃", rel))
				}
				if isStagedTracked {
					headMode, headExists, hErr := inspectGitTreeEntryMode(cctx, abs, "HEAD", rel)
					if hErr != nil {
						return hErr
					}
					if !headExists || !isRegularGitMode(headMode) {
						return safety.NewInvalidError("暂不支持丢弃目标版本为非常规文件的路径: " + rel)
					}
				} else if !isUntracked && !isStagedAdded && curIdxSHA != "" && !isRegularGitMode(curIdxMode) {
					return safety.NewInvalidError("暂不支持丢弃目标版本为非常规文件的路径: " + rel)
				}

				mutated = true
				appliedPayload.ApplyIncomplete = true
				switch {
				case isUntracked:
					if _, statErr := os.Lstat(full); statErr == nil {
						if err := safety.MoveToTrash(full, tok); err != nil {
							return err
						}
					}
				case isStagedAdded:
					if _, err := runGitOut(cctx, abs, 10*time.Second, "--literal-pathspecs", "rm", "--cached", "-f", "--", rel); err != nil {
						return err
					}
					if _, statErr := os.Lstat(full); statErr == nil {
						if err := safety.MoveToTrash(full, tok); err != nil {
							return err
						}
					}
				case isStagedTracked:
					if _, err := runGitOut(cctx, abs, 10*time.Second, "--literal-pathspecs", "checkout", "HEAD", "--", rel); err != nil {
						return err
					}
				default:
					if _, err := runGitOut(cctx, abs, 10*time.Second, "--literal-pathspecs", "checkout", "--", rel); err != nil {
						return err
					}
				}

				if testGitDiscardAfterApplyHook != nil {
					if hookErr := testGitDiscardAfterApplyHook(rel); hookErr != nil {
						return hookErr
					}
				}

				postExists := false
				postSHA256 := ""
				var postMode os.FileMode
				if postInfo, pStatErr := os.Lstat(full); pStatErr == nil {
					if !postInfo.Mode().IsRegular() {
						return safety.NewInvalidError("丢弃后文件不是常规文件: " + rel)
					}
					postRaw, rErr := os.ReadFile(full)
					if rErr != nil {
						return rErr
					}
					pSum := sha256.Sum256(postRaw)
					postExists = true
					postSHA256 = hex.EncodeToString(pSum[:])
					postMode = postInfo.Mode().Perm()
				} else if !os.IsNotExist(pStatErr) {
					return pStatErr
				}

				postIdxMap, pIdxErr := inspectGitIndexEntriesChecked(cctx, abs, []string{rel})
				if pIdxErr != nil {
					return pIdxErr
				}
				postIdxMode, postIdxSHA := "", ""
				for _, e := range postIdxMap[rel] {
					if e.Stage == "0" {
						postIdxMode = e.Mode
						postIdxSHA = e.SHA
						break
					}
				}

				appliedPayload.Files[0].PostExists = postExists
				appliedPayload.Files[0].PostSHA256 = postSHA256
				appliedPayload.Files[0].PostMode = postMode
				appliedPayload.Files[0].PostIndexMode = postIdxMode
				appliedPayload.Files[0].PostIndexSHA = postIdxSHA
				appliedPayload.ApplyIncomplete = false
				postRecorded = true
				return nil
			},
			Rollback: func(cctx context.Context) error {
				if !mutated {
					return nil
				}
				if !postRecorded {
					return compensateGitDiscardRecord(cctx, abs, capturedRec)
				}
				return restoreDiscardedGitFiles(cctx, appliedPayload)
			},
		})
	}

	_, err = safety.RunJournaledLocked(ctx, m.dataDir, fmt.Sprintf("丢弃 %d 个文件的工作区改动", len(steps)), telemetry.TraceIDFromContext(ctx), steps)
	return err
}

func (m *Manager) CommitStaged(ctx context.Context, projectDir, message string, amend bool, tok safety.ConfirmToken) (string, error) {
	if err := safety.RequireConfirmed(tok, "提交暂存改动"); err != nil {
		return "", err
	}
	message = strings.TrimSpace(message)
	if message == "" {
		return "", safety.NewInvalidError("提交说明不能为空")
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return "", safety.NewInvalidError(err.Error())
	}
	beforeHead, _ := runGitOut(ctx, abs, 4*time.Second, "rev-parse", "HEAD")
	beforeHead = strings.TrimSpace(beforeHead)
	payload, _ := json.Marshal(gitCommitPayload{Dir: abs, BeforeHead: beforeHead})
	var head string
	summary := "提交已暂存 Git 改动"
	if amend {
		summary = "修补最近一次 Git 提交"
	}
	step := safety.TxStep{
		Kind:    "git_commit",
		Target:  abs,
		Summary: summary,
		Payload: payload,
		Apply: func(c context.Context) error {
			args := []string{"commit", "-m", message}
			if amend {
				args = []string{"commit", "--amend", "-m", message}
			}
			if _, err := runGitOut(c, abs, 15*time.Second, args...); err != nil {
				return err
			}
			h, err := runGitOut(c, abs, 5*time.Second, "rev-parse", "HEAD")
			if err != nil {
				return err
			}
			head = strings.TrimSpace(h)
			return nil
		},
		Rollback: func(c context.Context) error {
			if beforeHead == "" {
				return nil
			}
			_, err := runGitOut(c, abs, 10*time.Second, "reset", "--soft", beforeHead)
			return err
		},
	}
	if _, err := safety.RunJournaled(ctx, m.dataDir, summary, telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{step}); err != nil {
		return "", err
	}
	return head, nil
}

func (m *Manager) ListGitBranches(ctx context.Context, projectDir string) ([]GitBranchInfo, error) {
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return nil, safety.NewInvalidError(err.Error())
	}
	const sep = "\x1f"
	format := strings.Join([]string{"%(HEAD)", "%(refname:short)", "%(refname)", "%(upstream:short)", "%(upstream:track,nobracket)", "%(objectname:short)", "%(subject)"}, sep)
	raw, err := runGitOut(ctx, abs, 6*time.Second, "for-each-ref", "--sort=-committerdate", "--format="+format, "refs/heads", "refs/remotes")
	if err != nil {
		return nil, safety.NewInvalidError("读取分支列表失败")
	}
	out := []GitBranchInfo{}
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Split(line, sep)
		if len(parts) < 7 {
			continue
		}
		name := strings.TrimSpace(parts[1])
		fullRef := strings.TrimSpace(parts[2])
		if strings.HasSuffix(fullRef, "/HEAD") || strings.HasSuffix(name, "/HEAD") {
			continue
		}
		out = append(out, GitBranchInfo{
			Name:      name,
			IsCurrent: strings.TrimSpace(parts[0]) == "*",
			IsRemote:  strings.HasPrefix(fullRef, "refs/remotes/"),
			Upstream:  strings.TrimSpace(parts[3]),
			Track:     strings.TrimSpace(parts[4]),
			ShortHash: strings.TrimSpace(parts[5]),
			Subject:   strings.TrimSpace(parts[6]),
		})
	}
	return out, nil
}

func (m *Manager) CheckoutGitBranch(ctx context.Context, projectDir, branch string, create bool, startPoint string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "切换 Git 分支"); err != nil {
		return err
	}
	branch = strings.TrimSpace(branch)
	if branch == "" || strings.HasPrefix(branch, "-") {
		return safety.NewInvalidError("分支名无效")
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	args := []string{"checkout"}
	if create {
		args = append(args, "-b", branch)
		if sp := strings.TrimSpace(startPoint); sp != "" {
			args = append(args, sp)
		}
	} else {
		args = append(args, branch)
	}
	_, err = runGitOut(ctx, abs, 15*time.Second, args...)
	return err
}

func (m *Manager) DeleteGitBranch(ctx context.Context, projectDir, branch string, force bool, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "删除 Git 分支"); err != nil {
		return err
	}
	branch = strings.TrimSpace(branch)
	if branch == "" || strings.HasPrefix(branch, "-") {
		return safety.NewInvalidError("分支名无效")
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	shaOut, err := runGitOut(ctx, abs, 6*time.Second, "rev-parse", "--verify", "refs/heads/"+branch)
	if err != nil {
		return safety.NewInvalidError("本地分支不存在: " + branch)
	}
	sha := strings.TrimSpace(shaOut)
	remoteOut, _ := runGitOut(ctx, abs, 4*time.Second, "config", "--get", "branch."+branch+".remote")
	mergeOut, _ := runGitOut(ctx, abs, 4*time.Second, "config", "--get", "branch."+branch+".merge")

	flag := "-d"
	if force {
		flag = "-D"
	}
	payload := gitBranchDeletePayload{
		Dir:            abs,
		Branch:         branch,
		SHA:            sha,
		UpstreamRemote: strings.TrimSpace(remoteOut),
		UpstreamMerge:  strings.TrimSpace(mergeOut),
	}
	step := safety.TxStep{
		Kind:    "git_branch_delete",
		Target:  branch,
		Summary: "删除 Git 分支 " + branch,
		Payload: payload,
		Apply: func(c context.Context) error {
			_, err := runGitOut(c, abs, 10*time.Second, "branch", flag, branch)
			return err
		},
		Rollback: func(c context.Context) error {
			raw, _ := json.Marshal(payload)
			return replayGitBranchDelete(c, raw)
		},
	}
	_, err = safety.RunJournaled(ctx, m.dataDir, step.Summary, telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{step})
	return err
}

func (m *Manager) ListGitStashes(ctx context.Context, projectDir string) ([]GitStashEntry, error) {
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return nil, safety.NewInvalidError(err.Error())
	}
	const sep = "\x1f"
	raw, err := runGitOut(ctx, abs, 5*time.Second, "stash", "list", "--format=%gd"+sep+"%gs"+sep+"%cI")
	if err != nil {
		return []GitStashEntry{}, nil
	}
	out := []GitStashEntry{}
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Split(line, sep)
		if len(parts) < 3 {
			continue
		}
		msg := strings.TrimSpace(parts[1])
		branch := ""
		if idx := strings.Index(msg, ": "); idx > 0 {
			prefix := msg[:idx]
			if strings.HasPrefix(prefix, "WIP on ") {
				branch = strings.TrimPrefix(prefix, "WIP on ")
			} else if strings.HasPrefix(prefix, "On ") {
				branch = strings.TrimPrefix(prefix, "On ")
			}
			msg = strings.TrimSpace(msg[idx+2:])
		}
		out = append(out, GitStashEntry{
			Ref:       strings.TrimSpace(parts[0]),
			Branch:    branch,
			Message:   msg,
			Timestamp: strings.TrimSpace(parts[2]),
		})
	}
	return out, nil
}

func (m *Manager) StashGitChanges(ctx context.Context, projectDir, message string, includeUntracked bool, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "贮藏当前工作区改动"); err != nil {
		return err
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	args := []string{"stash", "push"}
	if includeUntracked {
		args = append(args, "-u")
	}
	if msg := strings.TrimSpace(message); msg != "" {
		args = append(args, "-m", msg)
	}
	_, err = runGitOut(ctx, abs, 12*time.Second, args...)
	return err
}

func isValidStashHexSHA(s string) bool {
	if len(s) < 4 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func parseGitStashRef(rawRef string, allowExpectedSHA bool) (baseRef, expectedSHA string, err error) {
	ref := strings.TrimSpace(rawRef)
	if !strings.HasPrefix(ref, "stash@{") {
		return "", "", safety.NewInvalidError("无效的贮藏引用")
	}
	closeIdx := strings.IndexByte(ref, '}')
	if closeIdx <= len("stash@{") {
		return "", "", safety.NewInvalidError("无效的贮藏引用")
	}
	baseRef = ref[:closeIdx+1]
	idxStr := baseRef[len("stash@{") : len(baseRef)-1]
	for i := 0; i < len(idxStr); i++ {
		if idxStr[i] < '0' || idxStr[i] > '9' {
			return "", "", safety.NewInvalidError("无效的贮藏索引")
		}
	}
	rest := ref[closeIdx+1:]
	if rest == "" {
		return baseRef, "", nil
	}
	if !allowExpectedSHA || !strings.HasPrefix(rest, "@") {
		return "", "", safety.NewInvalidError("无效的贮藏引用")
	}
	expectedSHA = strings.TrimSpace(rest[1:])
	if !isValidStashHexSHA(expectedSHA) {
		return "", "", safety.NewInvalidError("无效的贮藏提交哈希")
	}
	return baseRef, expectedSHA, nil
}

func (m *Manager) ApplyGitStash(ctx context.Context, projectDir, ref, op string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "操作 Git 贮藏"); err != nil {
		return err
	}
	baseRef, expectedSHA, err := parseGitStashRef(ref, op == "drop")
	if err != nil {
		return err
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	switch op {
	case "apply", "pop":
		_, err = runGitOut(ctx, abs, 12*time.Second, "stash", op, baseRef)
		return err
	case "drop":
		lock, err := safety.AcquireLock(m.dataDir)
		if err != nil {
			return err
		}
		defer lock.Release()

		shaOut, err := runGitOut(ctx, abs, 6*time.Second, "rev-parse", "--verify", baseRef)
		if err != nil {
			return safety.NewInvalidError("未找到贮藏记录: " + baseRef)
		}
		sha := strings.TrimSpace(shaOut)
		if expectedSHA != "" && !strings.EqualFold(sha, expectedSHA) {
			return safety.NewBlockedError("stash_changed", fmt.Sprintf("贮藏 %s 已变化（期望 %s，当前 %s），已拦截丢弃", baseRef, expectedSHA, sha))
		}
		msgOut, _ := runGitOut(ctx, abs, 5*time.Second, "log", "-n", "1", "--format=%s", sha)
		payload := gitStashDropPayload{
			Dir:     abs,
			SHA:     sha,
			Message: strings.TrimSpace(msgOut),
		}
		step := safety.TxStep{
			Kind:    "git_stash_drop",
			Target:  baseRef,
			Summary: "丢弃 Git 贮藏 " + baseRef,
			Payload: payload,
			Apply: func(c context.Context) error {
				curOut, err := runGitOut(c, abs, 6*time.Second, "rev-parse", "--verify", baseRef)
				if err != nil {
					return safety.NewBlockedError("stash_changed", "贮藏记录已不存在或索引已变化: "+baseRef)
				}
				curSHA := strings.TrimSpace(curOut)
				if !strings.EqualFold(curSHA, sha) {
					return safety.NewBlockedError("stash_changed", fmt.Sprintf("贮藏 %s 已变化（期望 %s，当前 %s），已拦截丢弃", baseRef, sha, curSHA))
				}
				_, err = runGitOut(c, abs, 12*time.Second, "stash", "drop", baseRef)
				return err
			},
			Rollback: func(c context.Context) error {
				raw, _ := json.Marshal(payload)
				return replayGitStashDrop(c, raw)
			},
		}
		_, err = safety.RunJournaledLocked(ctx, m.dataDir, step.Summary, telemetry.TraceIDFromContext(ctx), []safety.TxStep{step})
		return err
	default:
		return safety.NewInvalidError("不支持的贮藏操作: " + op)
	}
}
