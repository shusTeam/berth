package safety

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type GitRepoStatus struct {
	IsGitRepo        bool     `json:"is_git_repo"`
	Branch           string   `json:"branch,omitempty"`
	RemoteURL        string   `json:"remote_url,omitempty"`
	DirtyCount       int      `json:"dirty_count"`
	UntrackedCount   int      `json:"untracked_count"`
	AheadCount       int      `json:"ahead_count"`
	BehindCount      int      `json:"behind_count"`
	UnpushedCount    int      `json:"unpushed_count"`
	UnpushedBranches []string `json:"unpushed_branches,omitempty"`
	LastCommitAt     string   `json:"last_commit_at,omitempty"`
}

var blockedGitEnvKeys = map[string]bool{
	"GIT_DIR":                          true,
	"GIT_WORK_TREE":                    true,
	"GIT_INDEX_FILE":                   true,
	"GIT_OBJECT_DIRECTORY":             true,
	"GIT_ALTERNATE_OBJECT_DIRECTORIES": true,
	"GIT_COMMON_DIR":                   true,
	"GIT_NAMESPACE":                    true,
	"GIT_SUPER_PREFIX":                 true,
	"GIT_PREFIX":                       true,
	"GIT_CEILING_DIRECTORIES":          true,
	"GIT_DISCOVERY_ACROSS_FILESYSTEM":  true,
	"GIT_ASKPASS":                      true,
	"SSH_ASKPASS":                      true,
	"GIT_SSH":                          true,
	"GIT_SSH_COMMAND":                  true,
	"GCM_INTERACTIVE":                  true,
	"GIT_CONFIG_COUNT":                 true,
	"GIT_CONFIG_PARAMETERS":            true,
	"GIT_TERMINAL_PROMPT":              true,
	"LC_ALL":                           true,
}

func CleanGitEnv() []string {
	raw := os.Environ()
	out := make([]string, 0, len(raw)+8)
	for _, kv := range raw {
		key, _, _ := strings.Cut(kv, "=")
		upper := strings.ToUpper(key)
		if blockedGitEnvKeys[upper] ||
			strings.HasPrefix(upper, "GIT_CONFIG_KEY_") ||
			strings.HasPrefix(upper, "GIT_CONFIG_VALUE_") {
			continue
		}
		out = append(out, kv)
	}
	out = append(out,
		"GIT_TERMINAL_PROMPT=0",
		"LC_ALL=C",
		"GIT_CONFIG_COUNT=2",
		"GIT_CONFIG_KEY_0=core.fsmonitor",
		"GIT_CONFIG_VALUE_0=false",
		"GIT_CONFIG_KEY_1=core.fscache",
		"GIT_CONFIG_VALUE_1=true",
	)
	return out
}

func runGit(ctx context.Context, dir string, args ...string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = CleanGitEnv()
	hideCmdWindow(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("git %s: %w (%s)", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
}

func InspectGitRepo(ctx context.Context, dir string) (GitRepoStatus, error) {
	gitMarker := filepath.Join(dir, ".git")
	if _, err := os.Stat(gitMarker); err != nil {
		return GitRepoStatus{IsGitRepo: false}, nil
	}
	st := GitRepoStatus{IsGitRepo: true}
	if branch, err := runGit(ctx, dir, "rev-parse", "--abbrev-ref", "HEAD"); err == nil {
		st.Branch = strings.TrimSpace(branch)
	}
	if remote, err := runGit(ctx, dir, "config", "--get", "remote.origin.url"); err == nil {
		st.RemoteURL = strings.TrimSpace(remote)
	}
	if lastAt, err := runGit(ctx, dir, "log", "-1", "--format=%cI"); err == nil {
		st.LastCommitAt = strings.TrimSpace(lastAt)
	}

	porcelain, err := runGit(ctx, dir, "status", "--porcelain=v1")
	if err != nil {
		return st, err
	}
	for _, line := range strings.Split(porcelain, "\n") {
		if len(line) < 2 {
			continue
		}
		st.DirtyCount++
		if strings.HasPrefix(line, "??") {
			st.UntrackedCount++
		}
	}

	if ab, err := runGit(ctx, dir, "rev-list", "--left-right", "--count", "@{upstream}...HEAD"); err == nil {
		var behind, ahead int
		_, _ = fmt.Sscanf(strings.TrimSpace(ab), "%d\t%d", &behind, &ahead)
		if ahead == 0 && behind == 0 {
			_, _ = fmt.Sscanf(strings.TrimSpace(ab), "%d %d", &behind, &ahead)
		}
		st.BehindCount = behind
		st.AheadCount = ahead
	}

	remotes, _ := runGit(ctx, dir, "remote")
	if strings.TrimSpace(remotes) == "" {
		if logOut, err := runGit(ctx, dir, "rev-list", "--count", "--all"); err == nil {
			var cnt int
			_, _ = fmt.Sscanf(strings.TrimSpace(logOut), "%d", &cnt)
			st.UnpushedCount = cnt
			if cnt > 0 && st.Branch != "" {
				st.UnpushedBranches = []string{st.Branch}
			}
		}
	} else {
		if unpushedOut, err := runGit(ctx, dir, "log", "--branches", "--not", "--remotes", "--oneline"); err == nil {
			lines := nonEmptyLines(unpushedOut)
			st.UnpushedCount = len(lines)
		}
		if refsOut, err := runGit(ctx, dir, "for-each-ref", "--format=%(refname:short)|%(upstream:short)|%(upstream:track)", "refs/heads"); err == nil {
			for _, line := range nonEmptyLines(refsOut) {
				parts := strings.Split(line, "|")
				if len(parts) < 3 {
					continue
				}
				bName, up, track := parts[0], parts[1], parts[2]
				if up == "" || strings.Contains(track, "ahead") || strings.Contains(track, "gone") {
					st.UnpushedBranches = append(st.UnpushedBranches, bName)
				}
			}
		}
	}

	return st, nil
}

func AssertGitSafeToDelete(ctx context.Context, dir string) error {
	st, err := InspectGitRepo(ctx, dir)
	if err != nil {
		return NewBlockedError("git_inspect_failed", fmt.Sprintf("无法核验 Git 状态，拒绝移入回收站: %v", err))
	}
	if !st.IsGitRepo {
		return nil
	}
	if st.DirtyCount > 0 {
		return NewBlockedError("git_dirty", fmt.Sprintf("仓库存在 %d 处未提交或未跟踪改动，已拦截移入回收站", st.DirtyCount))
	}
	if st.UnpushedCount > 0 || len(st.UnpushedBranches) > 0 {
		return NewBlockedError("git_unpushed", fmt.Sprintf("仓库存在未推送提交（%d 条，分支：%s），已拦截移入回收站", st.UnpushedCount, strings.Join(st.UnpushedBranches, ", ")))
	}
	return nil
}

func nonEmptyLines(s string) []string {
	raw := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	out := make([]string, 0, len(raw))
	for _, l := range raw {
		if strings.TrimSpace(l) != "" {
			out = append(out, l)
		}
	}
	return out
}
