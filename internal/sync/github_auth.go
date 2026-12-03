package sync

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"
)

var (
	repoName     = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+$")
	deviceCodeRe = regexp.MustCompile(`\b([A-Z0-9]{4}-[A-Z0-9]{4})\b`)
)

type DeviceFlowSession struct {
	Active          bool   `json:"active"`
	Purpose         string `json:"purpose,omitempty"` // login | delete_scope
	UserCode        string `json:"user_code,omitempty"`
	VerificationURI string `json:"verification_uri,omitempty"`
	Status          string `json:"status"` // waiting | authorized | failed | cancelled | expired
	Error           string `json:"error,omitempty"`
	StartedAt       string `json:"started_at,omitempty"`
	ExpiresAt       string `json:"expires_at,omitempty"`
}

type GitHubDeviceAuth struct {
	State           string             `json:"state"`
	Username        string             `json:"username,omitempty"`
	Repository      string             `json:"repository"`
	RepositoryState string             `json:"repository_state,omitempty"`
	HasDeleteScope  bool               `json:"has_delete_scope"`
	DeviceFlow      *DeviceFlowSession `json:"device_flow,omitempty"`
}

type GitHubRepoItem struct {
	NameWithOwner   string   `json:"name_with_owner"`
	Owner           string   `json:"owner,omitempty"`
	Name            string   `json:"name,omitempty"`
	IsPrivate       bool     `json:"is_private"`
	IsArchived      bool     `json:"is_archived"`
	PrimaryLanguage string   `json:"primary_language,omitempty"`
	StargazerCount  int      `json:"stargazer_count"`
	ForkCount       int      `json:"fork_count"`
	Description     string   `json:"description,omitempty"`
	HomepageURL     string   `json:"homepage_url,omitempty"`
	Topics          []string `json:"topics,omitempty"`
	License         string   `json:"license,omitempty"`
	DefaultBranch   string   `json:"default_branch,omitempty"`
	UpdatedAt       string   `json:"updated_at,omitempty"`
	URL             string   `json:"url,omitempty"`
}

func ghOutput(ctx context.Context, exe string, args ...string) ([]byte, error) {
	child, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(child, exe, args...)
	hideSyncWindow(cmd)
	var (
		out []byte
		err error
	)
	if len(args) >= 2 && args[0] == "auth" && args[1] == "status" {
		out, err = cmd.CombinedOutput()
	} else {
		out, err = cmd.Output()
	}
	if err != nil && errors.Is(child.Err(), context.DeadlineExceeded) {
		return out, context.DeadlineExceeded
	}
	return out, err
}

func (m *Manager) InspectGitHubAuth(ctx context.Context) GitHubDeviceAuth {
	result := GitHubDeviceAuth{Repository: DefaultRemoteRepo}
	m.flowMu.Lock()
	if m.flowState != nil {
		cp := *m.flowState
		result.DeviceFlow = &cp
	}
	m.flowMu.Unlock()

	exe, err := ghLookPath("gh")
	if err != nil {
		result.State = "missing"
		return result
	}
	raw, err := ghRun(ctx, exe, "api", "--hostname", "github.com", "user")
	if err != nil {
		result.State = "unreachable"
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			detail := strings.ToLower(string(exit.Stderr))
			switch {
			case strings.Contains(detail, "gh auth login") && !strings.Contains(detail, "http 401"):
				result.State = "signed_out"
			case strings.Contains(detail, "401"), strings.Contains(detail, "bad credentials"):
				result.State = "expired"
			}
		}
		return result
	}
	var user struct {
		Login string `json:"login"`
	}
	if json.Unmarshal(raw, &user) != nil || user.Login == "" {
		result.State = "unreachable"
		return result
	}
	result.Username = user.Login
	result.State = "authorized"
	result.Repository = user.Login + "/berth-state"
	result.RepositoryState = inspectPrivateRepo(ctx, exe, result.Repository)
	result.HasDeleteScope = checkDeleteRepoScope(ctx, exe)
	return result
}

func inspectPrivateRepo(ctx context.Context, exe, repo string) string {
	if !repoName.MatchString(repo) {
		return "invalid"
	}
	raw, err := ghRun(ctx, exe, "api", "--hostname", "github.com", "repos/"+repo)
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && strings.Contains(string(exit.Stderr), "HTTP 404") {
			return "missing_or_inaccessible"
		}
		return "unreachable"
	}
	var info struct {
		Private *bool `json:"private"`
	}
	if json.Unmarshal(raw, &info) != nil || info.Private == nil {
		return "unreachable"
	}
	if *info.Private {
		return "private"
	}
	return "public"
}

func openExternalURL(target string) {
	if !strings.HasPrefix(target, "https://github.com/") {
		return
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", target)
	case "darwin":
		cmd = exec.Command("open", target)
	default:
		cmd = exec.Command("xdg-open", target)
	}
	_ = cmd.Start()
}

// GitHubToken returns a cached/CLI GitHub token for raising API rate limits
// when fetching public releases, without popping any UI or console window.
func (m *Manager) GitHubToken(ctx context.Context) string {
	for _, envKey := range []string{"GITHUB_TOKEN", "GH_TOKEN"} {
		if tok := strings.TrimSpace(os.Getenv(envKey)); tok != "" {
			return tok
		}
	}
	exe, err := ghLookPath("gh")
	if err != nil {
		return ""
	}
	out, err := ghRun(ctx, exe, "auth", "token", "--hostname", "github.com")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
