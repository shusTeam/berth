package projects

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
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
	health, err := m.InspectGitWorkspace(ctx, abs)
	if err != nil || !health.IsGitRepo {
		return safety.NewInvalidError("无效 Git 仓库")
	}
	statusByPath := map[string]GitChangedFile{}
	for _, f := range health.ChangedFiles {
		statusByPath[f.Path] = f
	}
	var tracked []string
	var untracked []string
	for _, p := range paths {
		c, cerr := sanitizeRelGitPath(p)
		if cerr != nil {
			return cerr
		}
		if f, ok := statusByPath[c]; ok && (f.IndexStatus == "?" || f.WorktreeStatus == "?") {
			untracked = append(untracked, c)
		} else {
			tracked = append(tracked, c)
		}
	}
	if len(tracked) > 0 {
		args := append([]string{"--literal-pathspecs", "checkout", "--"}, tracked...)
		if _, err := runGitOut(ctx, abs, 10*time.Second, args...); err != nil {
			return err
		}
	}
	for _, rel := range untracked {
		full := filepath.Join(abs, filepath.FromSlash(rel))
		if _, statErr := os.Lstat(full); statErr == nil {
			if err := safety.MoveToTrash(full, tok); err != nil {
				return err
			}
		}
	}
	return nil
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
	flag := "-d"
	if force {
		flag = "-D"
	}
	_, err = runGitOut(ctx, abs, 10*time.Second, "branch", flag, branch)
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

func (m *Manager) ApplyGitStash(ctx context.Context, projectDir, ref, op string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "操作 Git 贮藏"); err != nil {
		return err
	}
	ref = strings.TrimSpace(ref)
	if !strings.HasPrefix(ref, "stash@{") || !strings.HasSuffix(ref, "}") {
		return safety.NewInvalidError("无效的贮藏引用")
	}
	if _, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(ref, "stash@{"), "}")); err != nil {
		return safety.NewInvalidError("无效的贮藏索引")
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return safety.NewInvalidError(err.Error())
	}
	switch op {
	case "apply", "pop", "drop":
		_, err = runGitOut(ctx, abs, 12*time.Second, "stash", op, ref)
		return err
	default:
		return safety.NewInvalidError("不支持的贮藏操作: " + op)
	}
}
