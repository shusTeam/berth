package projects

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"berth/internal/safety"
)

// asyncSizeSem 限制后台完整测量产物目录的全局并发。
var asyncSizeSem = make(chan struct{}, 3)

// gitStatusTTL 是扫描用 git 状态缓存的硬过期时间。
// 工作区文件改动不一定会改 index 的 mtime，所以失效键之外还要有时间兜底。
const gitStatusTTL = 30 * time.Second

// inspectGitRepo 可在测试中替换。
var inspectGitRepo = safety.InspectGitRepo

type gitCacheKey struct {
	head       int64
	index      int64
	logsHead   int64
	packedRefs int64
	refs       int64
	refsHeads  int64
	fetchHead  int64
}

type gitCacheEntry struct {
	key    gitCacheKey
	at     time.Time
	status safety.GitRepoStatus
}

// inspectGitCached 只给 ScanFleet → summarizeOne 用。
// 删除保护、同步、流水线等调用方必须继续直接用 safety.InspectGitRepo 拿实时结果。
func (m *Manager) inspectGitCached(ctx context.Context, dir string) safety.GitRepoStatus {
	gitDir, commonDir, ok := resolveGitDirs(dir)
	if !ok {
		st, _ := inspectGitRepo(ctx, dir)
		return st
	}
	key := gitStatusKey(gitDir, commonDir)
	ck := normalizeKey(dir)
	now := time.Now()
	if hit, found := m.gitCache.Load(ck); found {
		e := hit.(gitCacheEntry)
		if e.key == key && now.Sub(e.at) < gitStatusTTL {
			return e.status
		}
	}
	st, err := inspectGitRepo(ctx, dir)
	if err == nil {
		m.gitCache.Store(ck, gitCacheEntry{key: key, at: now, status: st})
	} else {
		m.gitCache.Delete(ck)
	}
	return st
}

// resolveGitDirs 解析仓库的 git 目录和公共目录。
// .git 是文件（worktree / submodule）时读取其中的 gitdir:；
// git 目录下有 commondir 时，refs、packed-refs 等以公共目录为准。
func resolveGitDirs(dir string) (gitDir, commonDir string, ok bool) {
	marker := filepath.Join(dir, ".git")
	st, err := os.Stat(marker)
	if err != nil {
		return "", "", false
	}
	gitDir = marker
	if !st.IsDir() {
		raw, err := os.ReadFile(marker)
		if err != nil {
			return "", "", false
		}
		line := strings.TrimSpace(string(raw))
		if !strings.HasPrefix(line, "gitdir:") {
			return "", "", false
		}
		p := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
		if p == "" {
			return "", "", false
		}
		if !filepath.IsAbs(p) {
			p = filepath.Join(dir, p)
		}
		gitDir = filepath.Clean(p)
	}
	commonDir = gitDir
	if raw, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		if p := strings.TrimSpace(string(raw)); p != "" {
			if !filepath.IsAbs(p) {
				p = filepath.Join(gitDir, p)
			}
			commonDir = filepath.Clean(p)
		}
	}
	return gitDir, commonDir, true
}

func gitStatusKey(gitDir, commonDir string) gitCacheKey {
	return gitCacheKey{
		head:       mtimeNano(filepath.Join(gitDir, "HEAD")),
		index:      mtimeNano(filepath.Join(gitDir, "index")),
		logsHead:   mtimeNano(filepath.Join(gitDir, "logs", "HEAD")),
		packedRefs: mtimeNano(filepath.Join(commonDir, "packed-refs")),
		refs:       mtimeNano(filepath.Join(commonDir, "refs")),
		refsHeads:  mtimeNano(filepath.Join(commonDir, "refs", "heads")),
		fetchHead:  mtimeNano(filepath.Join(commonDir, "FETCH_HEAD")),
	}
}

func mtimeNano(path string) int64 {
	st, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return st.ModTime().UnixNano()
}
