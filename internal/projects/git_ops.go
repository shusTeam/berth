package projects

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type GitChangedFile struct {
	OriginalPath   string `json:"original_path,omitempty"`
	IndexStatus    string `json:"index_status"`
	WorktreeStatus string `json:"worktree_status"`
	Path           string `json:"path"`
	Status         string `json:"status"` // M | A | D | ?? | R
	Staged         bool   `json:"staged"`
	CRLFPhantom    bool   `json:"crlf_phantom"`
}

type GitWindowsByteHealth struct {
	IsGitRepo        bool             `json:"is_git_repo"`
	Branch           string           `json:"branch"`
	Ahead            int              `json:"ahead"`
	Behind           int              `json:"behind"`
	AutoCRLF         string           `json:"auto_crlf"`
	QuotePath        string           `json:"quote_path"`
	IgnoreCase       string           `json:"ignore_case"`
	HasGitAttributes bool             `json:"has_gitattributes"`
	BOMFiles         []string         `json:"bom_files"`
	CaseConflicts    []string         `json:"case_conflicts"`
	CRLFPhantomFiles []string         `json:"crlf_phantom_files"`
	ChangedFiles     []GitChangedFile `json:"changed_files"`
	HasByteIssues    bool             `json:"has_byte_issues"`
}

var textExtCheck = map[string]bool{
	".go": true, ".ts": true, ".tsx": true, ".js": true, ".jsx": true, ".mjs": true,
	".json": true, ".toml": true, ".yaml": true, ".yml": true, ".md": true,
	".py": true, ".rs": true, ".css": true, ".html": true, ".sh": true, ".ps1": true,
	".sql": true, ".env": true,
}

func hideGitWindow(cmd *exec.Cmd) {
	safety.HideChildWindow(cmd)
}

func runGitOut(ctx context.Context, dir string, timeout time.Duration, args ...string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, "git", args...)
	cmd.Dir = dir
	env := safety.CleanGitEnv()
	clean := env[:0]
	for _, item := range env {
		key, _, _ := strings.Cut(item, "=")
		switch strings.ToUpper(key) {
		case "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS", "GIT_OPTIONAL_LOCKS":
			continue
		}
		clean = append(clean, item)
	}
	cmd.Env = append(clean, "GIT_OPTIONAL_LOCKS=0")
	hideGitWindow(cmd)
	var out bytes.Buffer
	cmd.Stdout = &out
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	return out.String(), err
}

func (m *Manager) InspectGitWorkspace(ctx context.Context, projectDir string) (GitWindowsByteHealth, error) {
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return GitWindowsByteHealth{}, safety.NewInvalidError(err.Error())
	}
	gitSt, err := safety.InspectGitRepo(ctx, abs)
	if err != nil || !gitSt.IsGitRepo {
		return GitWindowsByteHealth{IsGitRepo: false}, nil
	}

	autoCRLF, _ := runGitOut(ctx, abs, 3*time.Second, "config", "--get", "core.autocrlf")
	quotePath, _ := runGitOut(ctx, abs, 3*time.Second, "config", "--get", "core.quotepath")
	ignoreCase, _ := runGitOut(ctx, abs, 3*time.Second, "config", "--get", "core.ignorecase")
	autoCRLF = strings.TrimSpace(autoCRLF)
	quotePath = strings.TrimSpace(quotePath)
	ignoreCase = strings.TrimSpace(ignoreCase)

	_, attrErr := os.Stat(filepath.Join(abs, ".gitattributes"))
	hasAttr := attrErr == nil

	// 识别仅因 CRLF/LF 行尾不同而产生的 Windows 假脏文件
	phantomSet := map[string]bool{}
	rawDiff, _ := runGitOut(ctx, abs, 5*time.Second, "diff", "--name-only", "-z")
	ignoreCRDiff, _ := runGitOut(ctx, abs, 5*time.Second, "diff", "--ignore-cr-at-eol", "--name-only", "-z")
	realDiffSet := map[string]bool{}
	for _, path := range strings.Split(ignoreCRDiff, "\x00") {
		realDiffSet[path] = true
	}
	var phantomFiles []string
	for _, path := range strings.Split(rawDiff, "\x00") {
		if path != "" && !realDiffSet[path] {
			phantomSet[path] = true
			phantomFiles = append(phantomFiles, path)
		}
	}
	sort.Strings(phantomFiles)
	tracked, err := runGitOut(ctx, abs, 8*time.Second, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	if err != nil {
		return GitWindowsByteHealth{}, safety.NewInvalidError("无法读取索引")
	}
	folded := map[string]string{}
	var caseConflicts []string
	for _, path := range strings.Split(tracked, "\x00") {
		key := strings.ToLower(path)
		if prev := folded[key]; prev != "" && prev != path {
			caseConflicts = append(caseConflicts, prev+" / "+path)
		}
		folded[key] = path
	}

	// 使用 -z 避免 Windows 下中文路径变成 \345\272\224 八进制转义
	porcelain, err := runGitOut(ctx, abs, 5*time.Second, "status", "--porcelain=v1", "-z", "-uall")
	if err != nil {
		return GitWindowsByteHealth{}, safety.NewInvalidError("无法读取 Git 状态")
	}
	entries := strings.Split(porcelain, "\x00")
	var changed []GitChangedFile
	for i := 0; i < len(entries); i++ {
		e := entries[i]
		if len(e) < 4 {
			continue
		}
		xy := e[:2]
		rel := e[3:]
		original := ""
		if strings.ContainsAny(xy, "RC") && i+1 < len(entries) {
			i++
			original = entries[i]
		}
		staged := xy[0] != ' ' && xy[0] != '?'
		status := strings.TrimSpace(xy)
		if status == "" {
			status = "M"
		}
		changed = append(changed, GitChangedFile{
			Path: rel, OriginalPath: original, IndexStatus: strings.TrimSpace(xy[:1]), WorktreeStatus: strings.TrimSpace(xy[1:]),
			Status:      status,
			Staged:      staged,
			CRLFPhantom: phantomSet[rel],
		})
	}

	bomFiles := scanUTF8BOMFiles(abs, strings.Split(tracked, "\x00"), 2500)
	hasIssues := len(bomFiles) > 0 || len(phantomFiles) > 0 || len(caseConflicts) > 0

	return GitWindowsByteHealth{
		IsGitRepo:        true,
		Branch:           gitSt.Branch,
		Ahead:            gitSt.AheadCount,
		Behind:           gitSt.BehindCount,
		AutoCRLF:         autoCRLF,
		QuotePath:        quotePath,
		IgnoreCase:       ignoreCase,
		HasGitAttributes: hasAttr,
		BOMFiles:         bomFiles,
		CaseConflicts:    caseConflicts,
		CRLFPhantomFiles: phantomFiles,
		ChangedFiles:     changed,
		HasByteIssues:    hasIssues,
	}, nil
}

func scanUTF8BOMFiles(root string, paths []string, limit int) []string {
	var hits []string
	for index, rel := range paths {
		if index >= limit {
			break
		}
		if !textExtCheck[strings.ToLower(filepath.Ext(rel))] {
			continue
		}
		path, _, err := writableGitPath(root, rel)
		if err != nil {
			continue
		}
		file, err := os.Open(path)
		if err != nil {
			continue
		}
		var header [3]byte
		count, _ := file.Read(header[:])
		_ = file.Close()
		if count == 3 && header == [3]byte{0xef, 0xbb, 0xbf} {
			hits = append(hits, rel)
		}
	}
	sort.Strings(hits)
	return hits
}

type gitByteBackup struct {
	Root   string
	Path   string
	Before []byte
	After  []byte
	Mode   os.FileMode
}

type gitIntentPayload struct {
	Dir   string   `json:"dir"`
	Paths []string `json:"paths"`
}

type gitCommitPayload struct {
	Dir        string `json:"dir"`
	BeforeHead string `json:"before_head,omitempty"`
}

func init() {
	safety.RegisterReplayer("git_file_bytes", func(_ context.Context, raw json.RawMessage) error {
		var backup gitByteBackup
		if err := json.Unmarshal(raw, &backup); err != nil {
			return err
		}
		return writeGitBytes(backup, backup.After, backup.Before)
	})
	safety.RegisterReplayer("git_intent_to_add", func(ctx context.Context, raw json.RawMessage) error {
		var p gitIntentPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		if p.Dir == "" || len(p.Paths) == 0 {
			return nil
		}
		args := append([]string{"--literal-pathspecs", "rm", "--cached", "-f", "--"}, p.Paths...)
		_, err := runGitOut(ctx, p.Dir, 12*time.Second, args...)
		return err
	})
	safety.RegisterReplayer("git_commit", func(ctx context.Context, raw json.RawMessage) error {
		var p gitCommitPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		if p.Dir == "" || p.BeforeHead == "" {
			return safety.NewBlockedError("git_commit_no_parent", "无法回滚无前置提交记录的 Git 提交")
		}
		head, err := runGitOut(ctx, p.Dir, 5*time.Second, "rev-parse", "HEAD")
		if err != nil {
			return err
		}
		if strings.TrimSpace(head) == p.BeforeHead {
			return nil
		}
		parent, err := runGitOut(ctx, p.Dir, 5*time.Second, "rev-parse", "HEAD^")
		if err != nil || strings.TrimSpace(parent) != p.BeforeHead {
			return safety.NewBlockedError("git_head_moved", "仓库 HEAD 已发生后续变更，拒绝回滚该提交")
		}
		dirty, err := runGitOut(ctx, p.Dir, 5*time.Second, "status", "--porcelain=v1", "-z")
		if err != nil {
			return err
		}
		if dirty != "" {
			return safety.NewBlockedError("git_dirty", "工作区存在未提交改动，拒绝回滚提交")
		}
		_, err = runGitOut(ctx, p.Dir, 12*time.Second, "reset", "--soft", p.BeforeHead)
		return err
	})
}

func writableGitPath(root, rel string) (string, os.FileInfo, error) {
	path, err := filepath.Localize(rel)
	if err != nil || path == "." || strings.EqualFold(strings.Split(rel, "/")[0], ".git") {
		return "", nil, safety.NewInvalidError("Git 文件路径无效")
	}
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", nil, err
	}
	expected := filepath.Join(rootReal, path)
	real, err := filepath.EvalSymlinks(expected)
	if err != nil {
		return "", nil, err
	}
	if normalizeKey(expected) != normalizeKey(real) {
		return "", nil, safety.NewInvalidError("Git 文件经过链接")
	}
	info, err := os.Lstat(expected)
	if err != nil {
		return "", nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 2<<20 {
		return "", nil, safety.NewInvalidError("只支持 2 MiB 以内的普通文本")
	}
	return expected, info, nil
}

func writeGitBytes(backup gitByteBackup, expected, replacement []byte) error {
	file, _, err := writableGitPath(backup.Root, backup.Path)
	if err != nil {
		return err
	}
	current, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	if bytes.Equal(current, replacement) {
		return nil
	}
	if !bytes.Equal(current, expected) {
		return safety.NewBlockedError("git_file_changed", "文件已变化，请重新检查")
	}
	return safety.WriteFileAtomic(file, replacement, backup.Mode)
}

func (m *Manager) FixWindowsGitIssues(ctx context.Context, projectDir string, paths []string, tok safety.ConfirmToken) (GitWindowsByteHealth, error) {
	if err := safety.RequireConfirmed(tok, "修复所选 Git 文件"); err != nil {
		return GitWindowsByteHealth{}, err
	}
	root, err := filepath.EvalSymlinks(projectDir)
	if err != nil {
		return GitWindowsByteHealth{}, err
	}
	health, err := m.InspectGitWorkspace(ctx, root)
	if err != nil || !health.IsGitRepo || len(paths) == 0 {
		return GitWindowsByteHealth{}, safety.NewInvalidError("请选择有效仓库中的文件")
	}
	var steps []safety.TxStep
	for _, rel := range paths {
		bom := containsGitPath(health.BOMFiles, rel)
		eol := containsGitPath(health.CRLFPhantomFiles, rel)
		if !bom && !eol {
			return GitWindowsByteHealth{}, safety.NewInvalidError("所选问题已变化，请刷新")
		}
		file, info, err := writableGitPath(root, rel)
		if err != nil {
			return GitWindowsByteHealth{}, err
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			return GitWindowsByteHealth{}, err
		}
		if !utf8.Valid(raw) || bytes.IndexByte(raw, 0) >= 0 {
			return GitWindowsByteHealth{}, safety.NewInvalidError("只能修复有效 UTF-8 文本")
		}
		next := raw
		if bom {
			next = bytes.TrimPrefix(next, []byte{0xef, 0xbb, 0xbf})
		}
		if eol || bom {
			attrsRaw, err := runGitOut(ctx, root, 5*time.Second, "check-attr", "-z", "text", "working-tree-encoding", "--", rel)
			if err != nil {
				return GitWindowsByteHealth{}, err
			}
			attributes := strings.Split(attrsRaw, "\x00")
			if len(attributes) >= 7 && (attributes[2] == "unset" || (attributes[5] != "unspecified" && attributes[5] != "unset" && !strings.EqualFold(attributes[5], "utf-8"))) {
				return GitWindowsByteHealth{}, safety.NewBlockedError("repo_attributes", "仓库文件属性指定了二进制或专用编码")
			}
		}
		if eol {
			rules, err := runGitOut(ctx, root, 5*time.Second, "--literal-pathspecs", "ls-files", "--eol", "--", rel)
			if err != nil {
				return GitWindowsByteHealth{}, err
			}
			attrs, _, _ := strings.Cut(rules, "	")
			switch {
			case strings.Contains(attrs, "attr/-text"):
			case strings.Contains(attrs, "eol=crlf"):
				next = bytes.ReplaceAll(bytes.ReplaceAll(next, []byte("\r\n"), []byte("\n")), []byte("\n"), []byte("\r\n"))
			case strings.Contains(attrs, "eol=lf") || strings.Contains(attrs, "i/lf"):
				next = bytes.ReplaceAll(next, []byte("\r\n"), []byte("\n"))
			}
		}
		if bytes.Equal(raw, next) {
			continue
		}
		backup := gitByteBackup{Root: root, Path: rel, Before: raw, After: next, Mode: info.Mode().Perm()}
		steps = append(steps, safety.TxStep{Kind: "git_file_bytes", Target: file, Summary: "修复文件字节", Payload: backup,
			Apply:    func(context.Context) error { return writeGitBytes(backup, raw, next) },
			Rollback: func(context.Context) error { return writeGitBytes(backup, next, raw) }})
	}
	if _, err := safety.RunJournaled(ctx, m.dataDir, "修复 Git 文件字节", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
		return GitWindowsByteHealth{}, err
	}
	return m.InspectGitWorkspace(ctx, root)
}

func containsGitPath(paths []string, target string) bool {
	for _, path := range paths {
		if path == target {
			return true
		}
	}
	return false
}

func (m *Manager) CommitGitChanges(ctx context.Context, dir string, paths []string, message string, tok safety.ConfirmToken) (string, error) {
	if err := safety.RequireConfirmed(tok, "提交所选文件"); err != nil {
		return "", err
	}
	if len(paths) == 0 || strings.TrimSpace(message) == "" || strings.ContainsRune(message, 0) {
		return "", safety.NewInvalidError("请选择文件并填写提交说明")
	}
	health, err := m.InspectGitWorkspace(ctx, dir)
	if err != nil || !health.IsGitRepo {
		return "", safety.NewInvalidError("无法读取 Git 工作区")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	index := map[string]GitChangedFile{}
	for _, file := range health.ChangedFiles {
		if strings.Contains(file.Status, "U") || file.Status == "AA" || file.Status == "DD" {
			return "", safety.NewBlockedError("git_conflict", "请先解决 Git 冲突")
		}
		index[file.Path] = file
	}
	var pathsToCommit, newPaths []string
	for _, path := range paths {
		file, ok := index[path]
		if !ok {
			return "", safety.NewBlockedError("git_file_changed", "所选文件状态已变化")
		}
		delete(index, path)
		pathsToCommit = append(pathsToCommit, path)
		if file.OriginalPath != "" && !strings.Contains(file.Status, "C") {
			pathsToCommit = append(pathsToCommit, file.OriginalPath)
		}
		if file.Status == "??" {
			newPaths = append(newPaths, path)
		}
	}
	ctx, span := m.tel.StartFlow(ctx, "提交项目改动")
	defer span.End()
	beforeHeadOut, _ := runGitOut(ctx, abs, 5*time.Second, "rev-parse", "--verify", "HEAD")
	beforeHead := strings.TrimSpace(beforeHeadOut)
	var steps []safety.TxStep
	if len(newPaths) > 0 {
		add := append([]string{"--literal-pathspecs", "add", "-N", "--"}, newPaths...)
		reset := append([]string{"--literal-pathspecs", "rm", "--cached", "-f", "--"}, newPaths...)
		steps = append(steps, safety.TxStep{
			Kind:    "git_intent_to_add",
			Target:  abs,
			Summary: "登记选中的新增文件",
			Payload: gitIntentPayload{Dir: abs, Paths: append([]string(nil), newPaths...)},
			Apply:   func(c context.Context) error { _, err := runGitOut(c, abs, 12*time.Second, add...); return err },
			Rollback: func(c context.Context) error {
				_, err := runGitOut(c, abs, 12*time.Second, reset...)
				return err
			},
		})
	}
	args := append([]string{"--literal-pathspecs", "commit", "--only", "-m", message, "--"}, pathsToCommit...)
	steps = append(steps, safety.TxStep{
		Kind:    "git_commit",
		Target:  abs,
		Summary: "提交所选文件",
		Payload: gitCommitPayload{Dir: abs, BeforeHead: beforeHead},
		Apply: func(c context.Context) error {
			if _, err := runGitOut(c, abs, 60*time.Second, args...); err != nil {
				return safety.NewInvalidError("Git 提交失败，请检查作者配置和仓库钩子")
			}
			return nil
		},
	})
	if _, err := safety.RunJournaled(ctx, m.dataDir, "提交项目改动", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
		return "", err
	}
	head, err := runGitOut(ctx, abs, 5*time.Second, "rev-parse", "HEAD")
	return strings.TrimSpace(head), err
}

func (m *Manager) SyncGitRemote(ctx context.Context, projectDir, mode string, tok safety.ConfirmToken) (string, error) {
	if err := safety.RequireConfirmed(tok, "执行 Git 远端同步"); err != nil {
		return "", err
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		return "", safety.NewInvalidError(err.Error())
	}
	var args []string
	if mode == "pull" {
		args = []string{"pull", "--ff-only"}
	} else if mode == "push" {
		args = []string{"push"}
	} else {
		return "", safety.NewInvalidError("未知 Git 同步操作")
	}
	if fi, err := os.Stat(filepath.Join(abs, ".git")); err != nil || fi == nil {
		return "", safety.NewInvalidError("请选择 Git 仓库根目录")
	}
	ctx, span := m.tel.StartFlow(ctx, "同步项目 Git 分支")
	defer span.End()
	count := func(c context.Context, revs string) int {
		out, countErr := runGitOut(c, abs, 5*time.Second, "rev-list", "--count", revs)
		n, convErr := strconv.Atoi(strings.TrimSpace(out))
		if countErr != nil || convErr != nil {
			return -1
		}
		return n
	}
	var result string
	_, err = safety.RunJournaled(ctx, m.dataDir, "同步项目 Git 分支", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{Kind: "git_" + mode, Target: abs, Summary: "Git " + mode, Apply: func(c context.Context) error {
		before, _ := runGitOut(c, abs, 5*time.Second, "rev-parse", "HEAD")
		before = strings.TrimSpace(before)
		ahead := count(c, "@{upstream}..HEAD")
		if _, runErr := runGitOut(c, abs, 45*time.Second, args...); runErr != nil {
			return safety.NewInvalidError("Git 远端操作失败，请核对工作区、上游分支与授权")
		}
		moved := ahead
		if mode == "pull" {
			moved = -1
			if before != "" {
				moved = count(c, before+"..HEAD")
			}
		}
		result = gitSyncSummary(mode, moved)
		return nil
	}}})
	return result, err
}

func gitSyncSummary(mode string, commits int) string {
	switch {
	case mode == "pull" && commits == 0:
		return "已是最新，没有新提交"
	case mode == "pull" && commits > 0:
		return fmt.Sprintf("已快进 %d 个提交", commits)
	case mode == "pull":
		return "已快进拉取"
	case commits == 0:
		return "远端已是最新，没有需要推送的提交"
	case commits > 0:
		return fmt.Sprintf("已推送 %d 个提交", commits)
	}
	return "已推送"
}

// CloneRepository 支持 ADR 0003 ghq / gh / git 一键克隆仓库到本机工作区目录
func (m *Manager) CloneRepository(ctx context.Context, repoSpec, destRoot string, tok safety.ConfirmToken) (string, error) {
	ctx, span := m.tel.StartFlow(ctx, "克隆项目")
	defer span.End()
	var result string
	_, err := safety.RunJournaled(ctx, m.dataDir, "克隆项目", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind: "git_clone", Target: destRoot, Summary: "克隆项目到工作区", Apply: func(c context.Context) error {
			var err error
			result, err = m.cloneRepository(c, repoSpec, destRoot)
			return err
		},
	}})
	return result, err
}

func (m *Manager) cloneRepository(ctx context.Context, repoSpec, destRoot string) (string, error) {
	var retErr error
	repo := strings.TrimSpace(repoSpec)
	if repo == "" || strings.HasPrefix(repo, "-") || strings.ContainsAny(repo, "\r\n\x00") || strings.Contains(repo, "::") {
		retErr = safety.NewInvalidError("请输入仓库地址或 owner/repo")
		return "", retErr
	}

	snap, _ := m.cfg.Snapshot()
	if strings.TrimSpace(destRoot) == "" {
		roots := snap.Workspace.ScanRootsDarwin
		if runtime.GOOS == "windows" {
			roots = snap.Workspace.ScanRootsWindows
		}
		if len(roots) > 0 {
			destRoot = expandHomeAndEnv(roots[0])
		} else {
			home, _ := os.UserHomeDir()
			destRoot = filepath.Join(home, "develop")
		}
	}
	if !filepath.IsAbs(destRoot) {
		return "", safety.NewInvalidError("工作区目录应使用绝对路径")
	}
	if err := os.MkdirAll(destRoot, 0o755); err != nil {
		return "", err
	}

	if ghqExe, err := exec.LookPath("ghq"); err == nil && ghqExe != "" {
		cctx, cancel := context.WithTimeout(ctx, 120*time.Second)
		defer cancel()
		cmd := exec.CommandContext(cctx, ghqExe, "get", repo)
		cmd.Env = append(safety.CleanGitEnv(), "GHQ_ROOT="+destRoot)
		hideGitWindow(cmd)
		var out bytes.Buffer
		cmd.Stdout = &out
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			retErr = safety.NewInvalidError("ghq 克隆失败，请核对仓库地址和授权")
			return "", retErr
		}
		return destRoot, nil
	}

	baseName := filepath.Base(strings.TrimSuffix(repo, ".git"))
	if baseName == "." || baseName == ".." || baseName == "" {
		return "", safety.NewInvalidError("无效仓库名称")
	}
	target := filepath.Join(destRoot, baseName)
	if _, err := os.Stat(target); err == nil {
		retErr = safety.NewBlockedError("target_exists", "目标目录已存在: "+target)
		return "", retErr
	}

	cctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	if !strings.Contains(repo, "://") && !strings.HasPrefix(repo, "git@") {
		if ghExe, err := exec.LookPath("gh"); err == nil && ghExe != "" {
			cmd = exec.CommandContext(cctx, ghExe, "repo", "clone", repo, target)
		}
	}
	if cmd == nil {
		url := repo
		if !strings.Contains(url, "://") && !strings.HasPrefix(url, "git@") {
			url = "https://github.com/" + url + ".git"
		}
		cmd = exec.CommandContext(cctx, "git", "clone", url, target)
	}
	cmd.Env = safety.CleanGitEnv()
	hideGitWindow(cmd)
	var out bytes.Buffer
	cmd.Stdout = &out
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		retErr = safety.NewInvalidError("克隆仓库失败: " + strings.TrimSpace(out.String()))
		return "", retErr
	}
	return target, nil
}

type GitCommitNode struct {
	Hash      string   `json:"hash"`
	ShortHash string   `json:"short_hash"`
	Parents   []string `json:"parents"`
	Refs      []string `json:"refs"`
	Subject   string   `json:"subject"`
	Author    string   `json:"author"`
	Email     string   `json:"email"`
	Timestamp string   `json:"timestamp"`
}

type GitCommitFileStat struct {
	Path      string `json:"path"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Status    string `json:"status"`
}

type GitCommitDetail struct {
	Hash      string              `json:"hash"`
	ShortHash string              `json:"short_hash"`
	Parents   []string            `json:"parents"`
	Refs      []string            `json:"refs"`
	Subject   string              `json:"subject"`
	Body      string              `json:"body,omitempty"`
	Author    string              `json:"author"`
	Email     string              `json:"email"`
	Timestamp string              `json:"timestamp"`
	Files     []GitCommitFileStat `json:"files"`
	Patch     string              `json:"patch"`
	Truncated bool                `json:"truncated,omitempty"`
}

const maxCommitPatchBytes = 256 * 1024

var validGitHashRe = regexp.MustCompile(`^[0-9a-fA-F]{4,40}$`)

// ValidateGitHash 校验提交哈希仅包含 4-40 位十六进制字符，防止 Git 参数注入。
func ValidateGitHash(hash string) bool {
	return validGitHashRe.MatchString(strings.TrimSpace(hash))
}

func hasControlRune(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func parseGitRefs(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return []string{}
	}
	parts := strings.Split(raw, ",")
	refs := make([]string, 0, len(parts))
	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			refs = append(refs, trimmed)
		}
	}
	return refs
}

func parseGitParents(raw string) []string {
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return []string{}
	}
	return fields
}

// InspectGitGraph 读取项目仓库拓扑提交列表，供提交图谱展示分支关系。
func (m *Manager) InspectGitGraph(ctx context.Context, projectDir, branch string, limit int) ([]GitCommitNode, error) {
	return m.InspectGitGraphPage(ctx, projectDir, branch, limit, 0)
}

// InspectGitGraphPage 支持按 skip 分页拉取提交拓扑，用于前端虚拟滚动与无限加载。
func (m *Manager) InspectGitGraphPage(ctx context.Context, projectDir, branch string, limit, skip int) (nodes []GitCommitNode, retErr error) {
	ctx, span := m.tel.StartFlow(ctx, "读取 Git 提交图谱")
	defer func() { telemetry.EndSpan(span, retErr) }()

	if strings.TrimSpace(projectDir) == "" {
		retErr = safety.NewInvalidError("请提供项目目录")
		return nil, retErr
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return nil, retErr
	}
	gitSt, err := safety.InspectGitRepo(ctx, abs)
	if err != nil || !gitSt.IsGitRepo {
		retErr = safety.NewInvalidError("请选择 Git 仓库目录")
		return nil, retErr
	}

	if limit <= 0 {
		limit = 80
	} else if limit > 200 {
		limit = 200
	}
	if skip < 0 {
		skip = 0
	}

	branch = strings.TrimSpace(branch)
	if branch != "" && branch != "--all" {
		if strings.HasPrefix(branch, "-") || hasControlRune(branch) {
			retErr = safety.NewInvalidError("Git 分支名称无效")
			return nil, retErr
		}
	}

	args := []string{
		"log",
		"--topo-order",
		"--date=iso-strict",
		fmt.Sprintf("--max-count=%d", limit),
		"--format=%H%x1f%h%x1f%P%x1f%D%x1f%s%x1f%an%x1f%ae%x1f%aI%x1e",
	}
	if skip > 0 {
		args = append(args, fmt.Sprintf("--skip=%d", skip))
	}
	if branch == "" || branch == "--all" {
		args = append(args, "--all")
	} else {
		args = append(args, branch)
	}

	out, err := runGitOut(ctx, abs, 10*time.Second, args...)
	if err != nil {
		// 空仓库尚未产生任何提交时返回空数组，避免误报异常。
		if _, headErr := runGitOut(ctx, abs, 3*time.Second, "rev-parse", "--verify", "--quiet", "HEAD"); headErr != nil && (branch == "" || branch == "--all") {
			return []GitCommitNode{}, nil
		}
		retErr = safety.NewInvalidError("读取 Git 提交图谱失败")
		return nil, retErr
	}

	records := strings.Split(out, "\x1e")
	nodes = make([]GitCommitNode, 0, len(records))
	for _, rec := range records {
		rec = strings.Trim(rec, "\r\n")
		if rec == "" {
			continue
		}
		cols := strings.Split(rec, "\x1f")
		if len(cols) < 8 {
			continue
		}
		nodes = append(nodes, GitCommitNode{
			Hash:      strings.TrimSpace(cols[0]),
			ShortHash: strings.TrimSpace(cols[1]),
			Parents:   parseGitParents(cols[2]),
			Refs:      parseGitRefs(cols[3]),
			Subject:   cols[4],
			Author:    cols[5],
			Email:     cols[6],
			Timestamp: strings.TrimSpace(cols[7]),
		})
	}
	return nodes, nil
}

// InspectGitCommit 读取单个提交的元信息、文件统计与安全截断后的 patch 内容。
func (m *Manager) InspectGitCommit(ctx context.Context, projectDir, hash string) (detail GitCommitDetail, retErr error) {
	ctx, span := m.tel.StartFlow(ctx, "读取 Git 提交详情")
	defer func() { telemetry.EndSpan(span, retErr) }()

	hash = strings.TrimSpace(hash)
	if !ValidateGitHash(hash) {
		retErr = safety.NewInvalidError("提交哈希格式无效")
		return GitCommitDetail{}, retErr
	}
	if strings.TrimSpace(projectDir) == "" {
		retErr = safety.NewInvalidError("请提供项目目录")
		return GitCommitDetail{}, retErr
	}
	abs, err := filepath.Abs(projectDir)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return GitCommitDetail{}, retErr
	}
	gitSt, err := safety.InspectGitRepo(ctx, abs)
	if err != nil || !gitSt.IsGitRepo {
		retErr = safety.NewInvalidError("请选择 Git 仓库目录")
		return GitCommitDetail{}, retErr
	}

	metaOut, err := runGitOut(
		ctx,
		abs,
		8*time.Second,
		"show",
		"--no-patch",
		"--date=iso-strict",
		"--format=%H%x1f%h%x1f%P%x1f%D%x1f%s%x1f%b%x1f%an%x1f%ae%x1f%aI",
		hash,
	)
	if err != nil {
		retErr = safety.NewInvalidError("未找到对应 Git 提交")
		return GitCommitDetail{}, retErr
	}
	cols := strings.Split(metaOut, "\x1f")
	if len(cols) < 9 {
		retErr = safety.NewInvalidError("解析 Git 提交信息失败")
		return GitCommitDetail{}, retErr
	}

	parents := parseGitParents(cols[2])
	detail = GitCommitDetail{
		Hash:      strings.TrimSpace(cols[0]),
		ShortHash: strings.TrimSpace(cols[1]),
		Parents:   parents,
		Refs:      parseGitRefs(cols[3]),
		Subject:   cols[4],
		Body:      strings.TrimSpace(cols[5]),
		Author:    cols[6],
		Email:     cols[7],
		Timestamp: strings.TrimSpace(cols[8]),
		Files:     []GitCommitFileStat{},
	}

	diffPrefix := []string{"show"}
	if len(parents) > 1 {
		diffPrefix = append(diffPrefix, "-m", "--first-parent")
	}

	statusArgs := append(append([]string(nil), diffPrefix...), "--name-status", "-z", "--format=", detail.Hash)
	statusOut, _ := runGitOut(ctx, abs, 8*time.Second, statusArgs...)
	statusByPath := parseGitNameStatusZ(statusOut)

	numstatArgs := append(append([]string(nil), diffPrefix...), "--numstat", "-z", "--format=", detail.Hash)
	numstatOut, err := runGitOut(ctx, abs, 8*time.Second, numstatArgs...)
	if err == nil {
		detail.Files = parseGitNumstatZ(numstatOut, statusByPath)
	}

	patchArgs := append(append([]string(nil), diffPrefix...), "--patch", "--format=", detail.Hash)
	patchOut, err := runGitOut(ctx, abs, 12*time.Second, patchArgs...)
	if err == nil {
		if len(patchOut) > maxCommitPatchBytes {
			cut := maxCommitPatchBytes
			for cut > 0 && cut > maxCommitPatchBytes-4 && !utf8.RuneStart(patchOut[cut]) {
				cut--
			}
			patchOut = patchOut[:cut]
			detail.Truncated = true
		}
		detail.Patch = patchOut
	}
	return detail, nil
}

func parseGitNameStatusZ(raw string) map[string]string {
	out := map[string]string{}
	tokens := strings.Split(raw, "\x00")
	for i := 0; i < len(tokens); i++ {
		st := strings.TrimSpace(tokens[i])
		if st == "" {
			continue
		}
		code := st[:1]
		if (code == "R" || code == "C") && i+2 < len(tokens) {
			newPath := tokens[i+2]
			if newPath != "" {
				out[newPath] = code
			}
			i += 2
			continue
		}
		if i+1 < len(tokens) {
			path := tokens[i+1]
			if path != "" {
				out[path] = code
			}
			i++
		}
	}
	return out
}

func parseGitNumstatZ(raw string, statusByPath map[string]string) []GitCommitFileStat {
	tokens := strings.Split(raw, "\x00")
	files := make([]GitCommitFileStat, 0)
	for i := 0; i < len(tokens); i++ {
		entry := tokens[i]
		if entry == "" {
			continue
		}
		parts := strings.SplitN(entry, "\t", 3)
		if len(parts) < 3 {
			continue
		}
		add, _ := strconv.Atoi(parts[0])
		del, _ := strconv.Atoi(parts[1])
		path := parts[2]
		if path == "" && i+2 < len(tokens) {
			// 重命名或复制在 -z 模式下路径置空，后随 old_path 与 new_path 两个 NUL 项
			path = tokens[i+2]
			i += 2
		}
		if path == "" {
			continue
		}
		status := statusByPath[path]
		if status == "" {
			status = "M"
		}
		files = append(files, GitCommitFileStat{
			Path:      path,
			Additions: add,
			Deletions: del,
			Status:    status,
		})
	}
	return files
}
