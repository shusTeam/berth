package desktop

import (
	"fmt"
	"hash/fnv"
	"net/url"
	"strings"

	"berth/internal/i18n"
	"berth/internal/safety"
)

func sanitizeToolKeyPart(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "default"
	}
	var b strings.Builder
	for _, r := range trimmed {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() > 0 && b.Len() <= 48 {
		return b.String()
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(trimmed))
	return fmt.Sprintf("h%08x", h.Sum32())
}

func buildProjectWindowURL(projectID, tab, title string) string {
	q := url.Values{}
	q.Set("view", "project")
	q.Set("id", strings.TrimSpace(projectID))
	if t := strings.TrimSpace(tab); t != "" {
		q.Set("tab", t)
	}
	if n := strings.TrimSpace(title); n != "" {
		q.Set("title", n)
	}
	return "/?" + q.Encode()
}

func buildGitWorkbenchWindowURL(projectID, projectDir, branch, title string) string {
	q := url.Values{}
	q.Set("view", "git-workbench")
	if id := strings.TrimSpace(projectID); id != "" {
		q.Set("id", id)
	}
	q.Set("dir", strings.TrimSpace(projectDir))
	if br := strings.TrimSpace(branch); br != "" {
		q.Set("branch", br)
	}
	if n := strings.TrimSpace(title); n != "" {
		q.Set("title", n)
	}
	return "/?" + q.Encode()
}

func buildProjectDBWindowURL(projectID, projectDir, title string) string {
	q := url.Values{}
	q.Set("view", "project-db")
	if id := strings.TrimSpace(projectID); id != "" {
		q.Set("id", id)
	}
	q.Set("dir", strings.TrimSpace(projectDir))
	if n := strings.TrimSpace(title); n != "" {
		q.Set("title", n)
	}
	return "/?" + q.Encode()
}

// OpenProjectWindow opens or focuses a dedicated project workbench window.
func (s *Service) OpenProjectWindow(projectID, title, tab string) error {
	pid := strings.TrimSpace(projectID)
	if pid == "" {
		return safety.NewInvalidError("请提供项目编号")
	}
	winTitle := strings.TrimSpace(title)
	if winTitle == "" {
		winTitle = pid
	}
	return s.OpenToolWindow(
		"project-"+sanitizeToolKeyPart(pid),
		buildProjectWindowURL(pid, tab, winTitle),
		i18n.T("win.project", winTitle),
		1181,
		781,
		true,
	)
}

// OpenGitWorkbenchWindow opens or focuses a dedicated Git & Worktree workbench window.
func (s *Service) OpenGitWorkbenchWindow(projectID, projectDir, branch, title string) error {
	dir := strings.TrimSpace(projectDir)
	if dir == "" {
		return safety.NewInvalidError("请提供项目目录")
	}
	keySource := strings.TrimSpace(projectID)
	if keySource == "" {
		keySource = dir
	}
	winTitle := strings.TrimSpace(title)
	if winTitle == "" {
		winTitle = keySource
	}
	return s.OpenToolWindow(
		"git-wb-"+sanitizeToolKeyPart(keySource),
		buildGitWorkbenchWindowURL(projectID, dir, branch, winTitle),
		i18n.T("win.git_wb", winTitle),
		1261,
		821,
		true,
	)
}

// OpenProjectDBWindow opens or focuses a dedicated project database preview window.
func (s *Service) OpenProjectDBWindow(projectID, projectDir, title string) error {
	if err := s.engine.RequireExtPluginEnabled("dbview"); err != nil {
		return err
	}
	dir := strings.TrimSpace(projectDir)
	if dir == "" {
		return safety.NewInvalidError("请提供项目目录")
	}
	keySource := strings.TrimSpace(projectID)
	if keySource == "" {
		keySource = dir
	}
	winTitle := strings.TrimSpace(title)
	if winTitle == "" {
		winTitle = keySource
	}
	return s.OpenToolWindow(
		"project-db-"+sanitizeToolKeyPart(keySource),
		buildProjectDBWindowURL(projectID, dir, winTitle),
		i18n.T("win.project_db", winTitle),
		1121,
		741,
		true,
	)
}

func buildHostWindowURL(hostID, tab, title string) string {
	q := url.Values{}
	q.Set("view", "host")
	q.Set("id", strings.TrimSpace(hostID))
	if t := strings.TrimSpace(tab); t != "" {
		q.Set("tab", t)
	}
	if n := strings.TrimSpace(title); n != "" {
		q.Set("title", n)
	}
	return "/?" + q.Encode()
}

func buildSSHBackupWindowURL(hostID string) string {
	q := url.Values{}
	q.Set("view", "ssh-backup")
	if id := strings.TrimSpace(hostID); id != "" {
		q.Set("host", id)
	}
	return "/?" + q.Encode()
}

func buildSSHNetworkWindowURL(hostID string) string {
	q := url.Values{}
	q.Set("view", "ssh-network")
	if id := strings.TrimSpace(hostID); id != "" {
		q.Set("host", id)
	}
	return "/?" + q.Encode()
}

func buildSpaceWindowURL(tab string) string {
	q := url.Values{}
	q.Set("view", "space")
	if t := strings.TrimSpace(tab); t != "" {
		q.Set("tab", t)
	}
	return "/?" + q.Encode()
}

// OpenSSHHostWindow opens or focuses a dedicated single-host full-stack operations window.
func (s *Service) OpenSSHHostWindow(hostID, title, tab string) error {
	id := strings.TrimSpace(hostID)
	if id == "" {
		return safety.NewInvalidError("请提供远程主机编号")
	}
	winTitle := strings.TrimSpace(title)
	if winTitle == "" {
		winTitle = id
	}
	return s.OpenToolWindow(
		"host-"+sanitizeToolKeyPart(id),
		buildHostWindowURL(id, tab, winTitle),
		i18n.T("win.host", winTitle),
		1241,
		821,
		true,
	)
}

// OpenSSHBackupWindow opens or focuses the backup & zero-downtime migration tool window.
func (s *Service) OpenSSHBackupWindow(hostID string) error {
	return s.OpenToolWindow(
		"ssh-backup",
		buildSSHBackupWindowURL(hostID),
		i18n.T("win.ssh_backup"),
		1181,
		781,
		true,
	)
}

// OpenSSHNetworkWindow opens or focuses the SSH keys, bastion & port tunnels tool window.
func (s *Service) OpenSSHNetworkWindow(hostID string) error {
	return s.OpenToolWindow(
		"ssh-network",
		buildSSHNetworkWindowURL(hostID),
		i18n.T("win.ssh_network"),
		1081,
		741,
		true,
	)
}

// OpenSpaceWindow opens or focuses the standalone disk & recycle explorer window.
func (s *Service) OpenSpaceWindow(tab string) error {
	return s.OpenToolWindow(
		"space-explorer",
		buildSpaceWindowURL(tab),
		i18n.T("win.space"),
		1181,
		781,
		true,
	)
}

// OpenPortsWindow opens or focuses the standalone listening ports inspector window.
func (s *Service) OpenPortsWindow() error {
	return s.OpenToolWindow(
		"machine-ports",
		"/?view=ports",
		i18n.T("win.ports"),
		1041,
		721,
		true,
	)
}

// OpenDockerWindow opens or focuses the standalone local Docker engine window.
func (s *Service) OpenDockerWindow() error {
	return s.OpenToolWindow(
		"machine-docker",
		"/?view=docker",
		i18n.T("win.docker"),
		1121,
		761,
		true,
	)
}
