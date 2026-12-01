package desktop

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"berth/internal/actionrun"
	"berth/internal/config"
	"berth/internal/core"
	"berth/internal/projects"
	"berth/internal/safety"
)

func (s *Service) actionChanged(r actionrun.Run) {
	s.emitAlways("job:changed", r)
	s.activityMu.Lock()
	if r.Status != "running" {
		delete(s.activityNotified, r.ID)
		s.activityMu.Unlock()
		return
	}
	if s.activityNotified == nil {
		s.activityNotified = map[string]bool{}
	}
	if s.activityNotified[r.ID] {
		s.activityMu.Unlock()
		return
	}
	s.activityNotified[r.ID] = true
	s.activityMu.Unlock()
	kind := r.Category
	switch r.ActionID {
	case "recycle":
		kind = "clean"
	case "relocate":
		kind = "relocate"
	case "deep_scan":
		kind = "deep_scan"
	case "sync_pull", "sync_push", "restore":
		kind = "sync"
	}
	modes := s.GetActivityPolicy().PopupByKind
	mode := modes[kind]
	if mode == "" && r.Source != "桌面" {
		mode = modes["agent_run"]
	}
	switch mode {
	case "merged":
		go s.openActivity("", true)
	case "separate":
		go s.openActivity(r.ID, true)
	}
}

func (s *Service) OpenAgentActivity(id string) error {
	if id != "" {
		if _, err := s.engine.Actions.Get(id); err != nil {
			return err
		}
	}
	s.openActivity(id, false)
	return nil
}

func (s *Service) openActivity(id string, automatic bool) {
	key, title := "activity", "Berth 活动"
	if id != "" {
		key += "-" + id
		title = "运行日志"
	}
	suffix := ""
	if id != "" {
		suffix = "&pop=1"
	}
	_ = s.OpenToolWindow(key, "/?view=activity&run="+url.QueryEscape(id)+suffix, title, 855, 633, !automatic)
}

func (s *Service) OpenServiceLogWindow(project, name, container string, sinceStart bool) error {
	if name == "" || (project == "" && container == "") {
		return safety.NewInvalidError("请指定服务或容器")
	}
	query := url.Values{"view": {"service-log"}, "project": {project}, "name": {name}, "container": {container}, "since_start": {fmt.Sprint(sinceStart)}}
	key := sha256.Sum256([]byte(query.Encode()))
	return s.OpenToolWindow(fmt.Sprintf("service-log-%x", key[:12]), "/?"+query.Encode(), "实时日志 · "+name, 855, 633, true)
}

func (s *Service) GetProjectExtensions(id string) (config.ProjectExtensions, error) {
	return s.engine.ProjectExtensions(context.Background(), id)
}

func (s *Service) ReadProjectExtension(id, kind, extension string) (string, error) {
	return s.engine.Config.ReadProjectExtension(id, kind, extension)
}

func (s *Service) PreviewProjectAttribution(id, raw string) (core.AttributionPreview, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	return s.engine.PreviewProjectAttribution(ctx, id, raw)
}
func (s *Service) SaveProjectExtension(r core.ProjectExtensionRequest) (string, error) {
	r.Confirm.Confirmed = true
	return s.engine.ImportProjectExtension(context.Background(), r.ProjectID, r.Kind, r.ID, []byte(r.TOML), false, r.Confirm)
}
func (s *Service) GetProjectActionRuns(id string) []actionrun.Run    { return s.engine.Actions.List(id) }
func (s *Service) GetProjectAction(id string) (actionrun.Run, error) { return s.engine.Actions.Get(id) }
func (s *Service) GetProjectActionLogs(id string, cursor int64, limit int) (actionrun.LogPage, error) {
	return s.engine.Actions.Logs(id, cursor, limit)
}
func (s *Service) PreviewProjectAction(r actionrun.Request) (actionrun.Preview, error) {
	return s.engine.Actions.Preview(context.Background(), r)
}
func (s *Service) StartProjectAction(r actionrun.Request) (actionrun.Run, error) {
	r.Source = "桌面"
	return s.engine.Actions.Start(context.Background(), r)
}
func (s *Service) GetProjectWorktrees(id string) ([]projects.Worktree, error) {
	return s.engine.ProjectWorktrees(context.Background(), id)
}

func (s *Service) ChangeProjectWorktree(request projects.WorktreeChange, archive bool) ([]projects.Worktree, error) {
	return s.engine.ChangeWorktree(context.Background(), request, archive)
}
func (s *Service) GetProjectBackups(id, tree string) ([]core.ProjectBackup, error) {
	return s.engine.ProjectBackups(context.Background(), id, tree, "")
}

func (s *Service) OpenProjectBackup(project, tree, id string) error {
	entries, err := s.GetProjectBackups(project, tree)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.ID != id {
			continue
		}
		info, err := os.Stat(entry.Path)
		if err != nil {
			return err
		}
		if info.IsDir() {
			return s.OpenDirectory(entry.Path)
		}
		return s.OpenDirectory(filepath.Dir(entry.Path))
	}
	return safety.NewInvalidError("找不到对应的项目备份")
}
func (s *Service) OpenActionLogPlugin(id, plugin, action string) error {
	file, err := s.engine.Actions.LogPath(id)
	if err != nil {
		return err
	}
	return s.engine.ExtPlugins.InvokeAction(context.Background(), plugin, action, map[string]string{"file": file, "target": file})
}
