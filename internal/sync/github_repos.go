package sync

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type StarredRepoItem struct {
	FullName      string   `json:"full_name"`
	Description   string   `json:"description,omitempty"`
	Language      string   `json:"language,omitempty"`
	Stars         int      `json:"stars"`
	Forks         int      `json:"forks,omitempty"`
	Archived      bool     `json:"archived,omitempty"`
	Topics        []string `json:"topics,omitempty"`
	HomepageURL   string   `json:"homepage_url,omitempty"`
	License       string   `json:"license,omitempty"`
	DefaultBranch string   `json:"default_branch,omitempty"`
	PushedAt      string   `json:"pushed_at,omitempty"`
	HTMLURL       string   `json:"html_url,omitempty"`
}

type GitHubRepoReadme struct {
	Repo      string `json:"repo"`
	Path      string `json:"path,omitempty"`
	HTMLURL   string `json:"html_url,omitempty"`
	Content   string `json:"content"`
	Truncated bool   `json:"truncated,omitempty"`
	Missing   bool   `json:"missing,omitempty"`
}

type readmeCacheEntry struct {
	readme    GitHubRepoReadme
	expiresAt time.Time
}

const (
	readmeCacheTTL   = 5 * time.Minute
	readmeMaxBytes   = 160 * 1024
)

func checkDeleteRepoScope(ctx context.Context, exe string) bool {
	out, err := ghRun(ctx, exe, "auth", "status", "--hostname", "github.com")
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(string(out)), "delete_repo")
}

// gh 读取与写操作失败的分类码，写在错误信息开头的方括号内，前端据此区分提示与入口。
const (
	GHMissing            = "gh_missing"
	GHUnauthenticated    = "gh_unauthenticated"
	GHMissingDeleteScope = "gh_missing_delete_scope"
	GHTimeout            = "gh_timeout"
	GHFailed             = "gh_failed"
	GHParse              = "gh_parse"
)

// ghLookPath 与 ghRun 是 gh 调用的注入点，测试时替换。
var (
	ghLookPath = exec.LookPath
	ghRun      = ghOutput
)

func newGHError(code, msg string, cause error) error {
	return &safety.CodedError{Code: safety.ExitBlocked, Reason: code, Message: "[" + code + "] " + msg, Err: cause}
}

// classifyGHRunError 把 gh 执行失败归类为 gh_timeout、gh_unauthenticated 或 gh_failed。
func classifyGHRunError(err error, what string) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return newGHError(GHTimeout, what+"超时，请检查网络后重试", err)
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		detail := strings.ToLower(string(exit.Stderr))
		if strings.Contains(detail, "delete_repo") || strings.Contains(detail, "gh auth refresh") {
			return newGHError(GHMissingDeleteScope, "当前 GitHub 授权缺少 delete_repo 删除权限，请先追加授权", err)
		}
		if strings.Contains(detail, "gh auth login") || strings.Contains(detail, "http 401") ||
			strings.Contains(detail, "bad credentials") || strings.Contains(detail, "not logged in") {
			return newGHError(GHUnauthenticated, "GitHub 未登录或授权已过期，请先到账号授权重新登录", err)
		}
		if msg := strings.TrimSpace(string(exit.Stderr)); msg != "" {
			return newGHError(GHFailed, what+"失败："+msg, err)
		}
	}
	return newGHError(GHFailed, what+"失败", err)
}

func (m *Manager) ListManagedRepos(ctx context.Context, owner string, limit int) ([]GitHubRepoItem, error) {
	exe, err := ghLookPath("gh")
	if err != nil {
		return nil, newGHError(GHMissing, "本机未安装 GitHub CLI (gh)", err)
	}
	if limit <= 0 || limit > 200 {
		limit = 80
	}
	args := []string{"repo", "list"}
	if strings.TrimSpace(owner) != "" && owner != "个人" {
		args = append(args, strings.TrimSpace(owner))
	}
	args = append(args, "--limit", strconv.Itoa(limit), "--json", "nameWithOwner,name,isPrivate,isArchived,primaryLanguage,stargazerCount,forkCount,description,homepageUrl,repositoryTopics,licenseInfo,defaultBranchRef,updatedAt,url")
	raw, err := ghRun(ctx, exe, args...)
	if err != nil {
		return nil, classifyGHRunError(err, "读取远端仓库")
	}
	var parsed []struct {
		NameWithOwner   string `json:"nameWithOwner"`
		Name            string `json:"name"`
		IsPrivate       bool   `json:"isPrivate"`
		IsArchived      bool   `json:"isArchived"`
		PrimaryLanguage *struct {
			Name string `json:"name"`
		} `json:"primaryLanguage"`
		StargazerCount   int    `json:"stargazerCount"`
		ForkCount        int    `json:"forkCount"`
		Description      string `json:"description"`
		HomepageURL      string `json:"homepageUrl"`
		RepositoryTopics []struct {
			Name string `json:"name"`
		} `json:"repositoryTopics"`
		LicenseInfo *struct {
			Key    string `json:"key"`
			Name   string `json:"name"`
			SpdxID string `json:"spdxId"`
		} `json:"licenseInfo"`
		DefaultBranchRef *struct {
			Name string `json:"name"`
		} `json:"defaultBranchRef"`
		UpdatedAt string `json:"updatedAt"`
		URL       string `json:"url"`
	}
	if jerr := json.Unmarshal(raw, &parsed); jerr != nil {
		return nil, newGHError(GHParse, "远端仓库数据解析失败", jerr)
	}
	out := make([]GitHubRepoItem, 0, len(parsed))
	for _, r := range parsed {
		own := ""
		if idx := strings.IndexByte(r.NameWithOwner, '/'); idx > 0 {
			own = r.NameWithOwner[:idx]
		}
		lang := ""
		if r.PrimaryLanguage != nil {
			lang = r.PrimaryLanguage.Name
		}
		var topics []string
		for _, t := range r.RepositoryTopics {
			if name := strings.TrimSpace(t.Name); name != "" {
				topics = append(topics, name)
			}
		}
		license := ""
		if r.LicenseInfo != nil {
			if r.LicenseInfo.SpdxID != "" && r.LicenseInfo.SpdxID != "NOASSERTION" {
				license = r.LicenseInfo.SpdxID
			} else if r.LicenseInfo.Name != "" && r.LicenseInfo.Name != "Other" {
				license = r.LicenseInfo.Name
			}
		}
		defaultBranch := ""
		if r.DefaultBranchRef != nil {
			defaultBranch = r.DefaultBranchRef.Name
		}
		out = append(out, GitHubRepoItem{
			NameWithOwner:   r.NameWithOwner,
			Owner:           own,
			Name:            r.Name,
			IsPrivate:       r.IsPrivate,
			IsArchived:      r.IsArchived,
			PrimaryLanguage: lang,
			StargazerCount:  r.StargazerCount,
			ForkCount:       r.ForkCount,
			Description:     r.Description,
			HomepageURL:     strings.TrimSpace(r.HomepageURL),
			Topics:          topics,
			License:         license,
			DefaultBranch:   defaultBranch,
			UpdatedAt:       r.UpdatedAt,
			URL:             r.URL,
		})
	}
	return out, nil
}

func (m *Manager) ListStarredRepos(ctx context.Context, limit int) ([]StarredRepoItem, error) {
	exe, err := ghLookPath("gh")
	if err != nil {
		return nil, newGHError(GHMissing, "本机未安装 GitHub CLI (gh)", err)
	}
	if limit <= 0 || limit > 200 {
		limit = 80
	}
	raw, err := ghRun(ctx, exe, "api", "--hostname", "github.com", "user/starred?per_page="+strconv.Itoa(min(100, limit)))
	if err != nil {
		return nil, classifyGHRunError(err, "读取星标仓库")
	}
	var parsed []struct {
		FullName        string   `json:"full_name"`
		Description     string   `json:"description"`
		Language        string   `json:"language"`
		StargazersCount int      `json:"stargazers_count"`
		ForksCount      int      `json:"forks_count"`
		Archived        bool     `json:"archived"`
		Topics          []string `json:"topics"`
		Homepage        string   `json:"homepage"`
		DefaultBranch   string   `json:"default_branch"`
		License         *struct {
			SpdxID string `json:"spdx_id"`
			Name   string `json:"name"`
		} `json:"license"`
		PushedAt string `json:"pushed_at"`
		HTMLURL  string `json:"html_url"`
	}
	if jerr := json.Unmarshal(raw, &parsed); jerr != nil {
		return nil, newGHError(GHParse, "星标仓库数据解析失败", jerr)
	}
	out := make([]StarredRepoItem, 0, len(parsed))
	for _, s := range parsed {
		license := ""
		if s.License != nil {
			if s.License.SpdxID != "" && s.License.SpdxID != "NOASSERTION" {
				license = s.License.SpdxID
			} else if s.License.Name != "" && s.License.Name != "Other" {
				license = s.License.Name
			}
		}
		out = append(out, StarredRepoItem{
			FullName:      s.FullName,
			Description:   s.Description,
			Language:      s.Language,
			Stars:         s.StargazersCount,
			Forks:         s.ForksCount,
			Archived:      s.Archived,
			Topics:        s.Topics,
			HomepageURL:   strings.TrimSpace(s.Homepage),
			License:       license,
			DefaultBranch: s.DefaultBranch,
			PushedAt:      s.PushedAt,
			HTMLURL:       s.HTMLURL,
		})
	}
	return out, nil
}

func (m *Manager) GetRepoReadme(ctx context.Context, repo string) (GitHubRepoReadme, error) {
	repo = strings.TrimSpace(repo)
	if !repoName.MatchString(repo) {
		return GitHubRepoReadme{}, safety.NewInvalidError("仓库格式无效，需为 owner/name")
	}
	now := time.Now()
	m.readmeMu.Lock()
	if m.readmeCache != nil {
		if entry, ok := m.readmeCache[repo]; ok && now.Before(entry.expiresAt) {
			m.readmeMu.Unlock()
			return entry.readme, nil
		}
	}
	m.readmeMu.Unlock()

	exe, err := ghLookPath("gh")
	if err != nil {
		return GitHubRepoReadme{}, newGHError(GHMissing, "本机未安装 GitHub CLI (gh)", err)
	}
	raw, err := ghRun(ctx, exe, "api", "--hostname", "github.com", "repos/"+repo+"/readme")
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && strings.Contains(string(exit.Stderr), "HTTP 404") {
			res := GitHubRepoReadme{Repo: repo, Missing: true}
			m.cacheReadme(repo, res, now)
			return res, nil
		}
		return GitHubRepoReadme{}, classifyGHRunError(err, "读取仓库 README")
	}
	var payload struct {
		Path     string `json:"path"`
		HTMLURL  string `json:"html_url"`
		Content  string `json:"content"`
		Encoding string `json:"encoding"`
	}
	if jerr := json.Unmarshal(raw, &payload); jerr != nil {
		return GitHubRepoReadme{}, newGHError(GHParse, "README 数据解析失败", jerr)
	}
	content := payload.Content
	if strings.EqualFold(payload.Encoding, "base64") {
		cleaned := strings.ReplaceAll(strings.ReplaceAll(payload.Content, "\n", ""), "\r", "")
		decoded, derr := base64.StdEncoding.DecodeString(cleaned)
		if derr != nil {
			return GitHubRepoReadme{}, newGHError(GHParse, "README 内容解码失败", derr)
		}
		content = string(decoded)
	}
	truncated := false
	if len(content) > readmeMaxBytes {
		content = strings.ToValidUTF8(content[:readmeMaxBytes], "")
		truncated = true
	}
	res := GitHubRepoReadme{
		Repo:      repo,
		Path:      payload.Path,
		HTMLURL:   payload.HTMLURL,
		Content:   content,
		Truncated: truncated,
	}
	m.cacheReadme(repo, res, now)
	return res, nil
}

func (m *Manager) cacheReadme(repo string, res GitHubRepoReadme, now time.Time) {
	m.readmeMu.Lock()
	defer m.readmeMu.Unlock()
	if m.readmeCache == nil {
		m.readmeCache = make(map[string]readmeCacheEntry)
	}
	m.readmeCache[repo] = readmeCacheEntry{
		readme:    res,
		expiresAt: now.Add(readmeCacheTTL),
	}
}

func (m *Manager) evictReadmeCache(repo string) {
	m.readmeMu.Lock()
	if m.readmeCache != nil {
		delete(m.readmeCache, repo)
	}
	m.readmeMu.Unlock()
}

func (m *Manager) MutateRemoteRepo(ctx context.Context, repo, op, value string, tok safety.ConfirmToken) (retErr error) {
	if m.tel != nil {
		subCtx, span := m.tel.StartFlow(ctx, "修改远端 GitHub 仓库")
		ctx = subCtx
		defer func() { telemetry.EndSpan(span, retErr) }()
	}
	if err := safety.RequireConfirmed(tok, "修改远端 GitHub 仓库 "+repo); err != nil {
		return err
	}
	if !repoName.MatchString(repo) {
		return safety.NewInvalidError("仓库格式无效，需为 owner/name")
	}
	exe, err := ghLookPath("gh")
	if err != nil {
		return newGHError(GHMissing, "本机未安装 GitHub CLI (gh)", err)
	}

	what := "修改远端仓库"
	switch op {
	case "archive":
		what = "归档远端仓库"
		_, err = ghRun(ctx, exe, "repo", "archive", repo, "--yes")
	case "unarchive":
		what = "取消归档远端仓库"
		_, err = ghRun(ctx, exe, "repo", "unarchive", repo, "--yes")
	case "visibility":
		what = "修改远端仓库可见性"
		if value != "private" && value != "public" {
			return safety.NewInvalidError("可见性仅支持 private 或 public")
		}
		_, err = ghRun(ctx, exe, "repo", "edit", repo, "--visibility", value, "--accept-visibility-change-consequences")
	case "rename":
		what = "重命名远端仓库"
		if strings.TrimSpace(value) == "" {
			return safety.NewInvalidError("新仓库名称不能为空")
		}
		_, err = ghRun(ctx, exe, "repo", "rename", strings.TrimSpace(value), "--repo", repo, "--yes")
		if err == nil {
			m.evictReadmeCache(repo)
		}
	case "delete":
		what = "删除远端仓库"
		if strings.TrimSpace(value) != repo {
			return safety.NewBlockedError("confirm_name_mismatch", "输入的确认名称与仓库全名不一致")
		}
		runDelete := func(stepCtx context.Context) error {
			_, runErr := ghRun(stepCtx, exe, "repo", "delete", repo, "--yes")
			if runErr != nil {
				return classifyGHRunError(runErr, what)
			}
			return nil
		}
		if m.dataDir != "" {
			_, err = safety.RunJournaled(
				ctx,
				m.dataDir,
				"删除远端 GitHub 仓库 "+repo,
				telemetry.TraceIDFromContext(ctx),
				tok,
				[]safety.TxStep{{
					Kind:    "delete_remote_github_repo",
					Target:  repo,
					Summary: "删除远端 GitHub 仓库 " + repo,
					Payload: map[string]string{"repo": repo},
					Apply:   runDelete,
				}},
			)
		} else {
			err = runDelete(ctx)
		}
		if err == nil {
			m.evictReadmeCache(repo)
		}
	case "unstar":
		what = "取消星标"
		_, err = ghRun(ctx, exe, "api", "--method", "DELETE", "--hostname", "github.com", "user/starred/"+repo)
	default:
		return safety.NewInvalidError("不支持的远端仓库操作: " + op)
	}
	if err != nil {
		var ce *safety.CodedError
		if !errors.As(err, &ce) {
			err = classifyGHRunError(err, what)
		}
		if errors.As(err, &ce) && (ce.Reason == GHMissingDeleteScope || ce.Reason == GHUnauthenticated) {
			go m.pushAuth()
		}
		return err
	}
	return nil
}
