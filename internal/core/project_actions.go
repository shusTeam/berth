package core

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"

	"berth/internal/actionrun"
	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
	"github.com/shirou/gopsutil/v4/process"
)

type ProjectExtensionRequest struct {
	ProjectID string              `json:"project_id"`
	Kind      string              `json:"kind"`
	ID        string              `json:"id,omitempty"`
	TOML      string              `json:"toml"`
	Confirm   safety.ConfirmToken `json:"confirm"`
}

func activityCategory(method string, raw json.RawMessage) string {
	switch method {
	case "projects.git":
		var request struct {
			Mode string `json:"action"`
		}
		_ = json.Unmarshal(raw, &request)
		if request.Mode != "" && request.Mode != "inspect" {
			return "git"
		}
	case "projects.clone", "project.worktree.add", "project.worktree.archive":
		return "git"
	case "ssh.exec":
		return "remote"
	case "journal.rollback", "placement.trash_backup", "placement.relocate", "projects.clean_artifacts", "cache.apply", "docker.apply", "projects.trash":
		return "backup"
	case "service.start", "service.start_overrides", "service.stop", "service.stop_project", "service.restart", "service.adopt_and_restart", "docker.control":
		return "service"
	case "project.extension.import", "projects.import", "gate.adopt", "rules.import", "service.save", "service.delete":
		return "config"
	case "gate.check", "project.extension.check":
		return "diagnostic"
	}
	return ""
}

func activityTitle(method string) string {
	switch method {
	case "projects.git":
		return "操作 Git 仓库"
	case "project.worktree.add":
		return "新建工作树"
	case "project.worktree.archive":
		return "归档工作树"
	case "projects.clone":
		return "克隆仓库"
	case "ssh.exec":
		return "执行远程命令"
	case "journal.rollback":
		return "回滚操作"
	case "placement.trash_backup":
		return "回收备份"
	case "placement.relocate":
		return "迁移目录"
	case "projects.clean_artifacts":
		return "清理构建产物"
	case "cache.apply":
		return "清理工具缓存"
	case "docker.apply":
		return "清理 Docker 资源"
	case "projects.trash":
		return "回收项目目录"
	case "service.start":
		return "启动服务"
	case "service.start_overrides":
		return "覆盖端口启动服务"
	case "service.adopt_and_restart":
		return "停止并接管服务"
	case "service.save":
		return "保存服务配置"
	case "service.delete":
		return "删除服务配置"
	case "service.stop", "service.stop_project":
		return "停止服务"
	case "service.restart":
		return "重启服务"
	case "docker.control":
		return "操作容器"
	case "project.extension.import", "projects.import":
		return "导入项目配置"
	case "gate.adopt":
		return "保存门禁契约"
	case "rules.import":
		return "导入环境规则"
	case "gate.check":
		return "检查项目门禁"
	case "project.extension.check":
		return "校验项目配置"
	default:
		return method
	}
}

func (e *Engine) handleProjectActionRPC(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "project.extension.read", "project.attribution.preview":
		var request ProjectExtensionRequest
		if err := dec(raw, &request); err != nil {
			return nil, err
		}
		if method == "project.attribution.preview" {
			return e.PreviewProjectAttribution(ctx, request.ProjectID, request.TOML)
		}
		return e.Config.ReadProjectExtension(request.ProjectID, request.Kind, request.ID)
	case "project.worktree.add", "project.worktree.archive":
		var request projects.WorktreeChange
		if err := dec(raw, &request); err != nil {
			return nil, err
		}
		return e.ChangeWorktree(ctx, request, method == "project.worktree.archive")
	case "project.action.preview", "project.action.start":
		var request actionrun.Request
		if err := dec(raw, &request); err != nil {
			return nil, err
		}
		if method == "project.action.preview" {
			return e.Actions.Preview(ctx, request)
		}
		if request.Source == "桌面" {
			request.Source = "IPC 调用"
		}
		return e.Actions.Start(ctx, request)
	case "project.extension.import", "project.extension.check":
		var request ProjectExtensionRequest
		if err := dec(raw, &request); err != nil {
			return nil, err
		}
		path, err := e.ImportProjectExtension(ctx, request.ProjectID, request.Kind, request.ID, []byte(request.TOML), method == "project.extension.check", request.Confirm)
		return map[string]string{"file": path}, err
	default:
		var req struct {
			ProjectID  string `json:"project_id"`
			RunID      string `json:"run_id"`
			WorktreeID string `json:"worktree_id"`
			Cursor     int64  `json:"cursor"`
			Limit      int    `json:"limit"`
		}
		if err := dec(raw, &req); err != nil {
			return nil, err
		}
		switch method {
		case "project.extension.list":
			return e.ProjectExtensions(ctx, req.ProjectID)
		case "project.action.runs":
			return e.Actions.List(req.ProjectID), nil
		case "project.action.get":
			return e.Actions.Get(req.RunID)
		case "project.action.logs":
			return e.Actions.Logs(req.RunID, req.Cursor, req.Limit)
		case "project.worktrees":
			return e.ProjectWorktrees(ctx, req.ProjectID)
		case "project.backups":
			return e.ProjectBackups(ctx, req.ProjectID, req.WorktreeID, req.RunID)
		}
	}
	return nil, safety.NewInvalidError("未知项目动作操作")
}

func (e *Engine) ProjectExtensions(ctx context.Context, id string) (config.ProjectExtensions, error) {
	snap, _ := e.Config.Snapshot()
	if snap != nil {
		if _, ok := snap.Projects[id]; ok {
			return e.Config.ProjectExtensions(id)
		}
	}
	dir := e.Projects.ResolveLocalPathByID(ctx, id)
	return e.Config.ProjectExtensionsForDir(id, dir)
}

func (e *Engine) ImportProjectExtension(ctx context.Context, projectID, kind, id string, raw []byte, validateOnly bool, tok safety.ConfirmToken) (string, error) {
	if !validateOnly {
		if err := safety.RequireConfirmed(tok, "导入项目扩展"); err != nil {
			return "", err
		}
		if _, err := e.Projects.EnsureRegistered(ctx, projectID, "", tok); err != nil {
			return "", err
		}
	}
	return e.Config.ImportProjectExtension(ctx, projectID, kind, id, raw, validateOnly, tok)
}

func (e *Engine) ChangeWorktree(ctx context.Context, request projects.WorktreeChange, archive bool) ([]projects.Worktree, error) {
	if err := safety.RequireConfirmed(request.Confirm, "变更 Git 工作树"); err != nil {
		return nil, err
	}
	if _, err := e.Projects.EnsureRegistered(ctx, request.ProjectID, "", request.Confirm); err != nil {
		return nil, err
	}
	return e.Projects.ChangeWorktree(ctx, request, archive)
}

func (e *Engine) ProjectWorktrees(ctx context.Context, id string) ([]projects.Worktree, error) {
	localPath := ""
	snap, _ := e.Config.Snapshot()
	if snap != nil {
		if project, ok := snap.Projects[id]; ok {
			localPath = project.Project.LocalPath
		}
	}
	if localPath == "" {
		localPath = e.Projects.ResolveLocalPathByID(ctx, id)
	}
	if localPath == "" {
		return nil, safety.NewInvalidError("项目未登记本机目录")
	}
	return projects.ListWorktrees(ctx, localPath, true)
}

type AttributionPreview struct {
	Matches   []string `json:"matches"`
	Conflicts []string `json:"conflicts"`
}

func (e *Engine) PreviewProjectAttribution(ctx context.Context, id, raw string) (AttributionPreview, error) {
	preview := AttributionPreview{Matches: []string{}, Conflicts: []string{}}
	proposed, err := e.Config.PreviewAttribution(id, []byte(raw))
	if err != nil {
		return preview, err
	}
	snapshot, _ := e.Config.Snapshot()
	merged := *snapshot
	merged.ProjectExtensions = make(map[string]config.ProjectExtensions, len(snapshot.ProjectExtensions))
	for project, extensions := range snapshot.ProjectExtensions {
		merged.ProjectExtensions[project] = extensions
	}
	merged.ProjectExtensions[id] = config.ProjectExtensions{Attribution: proposed}
	rules := projects.AttributionRules(&merged, "")
	classify := func(label string, hit projects.ResolvedAttribution) {
		if hit.Conflict {
			preview.Conflicts = append(preview.Conflicts, label)
		} else if hit.ProjectID == id {
			preview.Matches = append(preview.Matches, label)
		}
	}
	for _, rule := range rules {
		if rule.ProjectID == id && rule.Kind != "process" {
			if _, err := os.Stat(rule.Path); err == nil {
				classify(rule.Path, projects.MatchDirectoryRules(rules, rule.Path))
			}
		}
	}
	processRules := projects.AttributionRules(&merged, "process")
	if len(processRules) > 0 && len(proposed) > 0 {
		items, err := process.ProcessesWithContext(ctx)
		if err != nil {
			return preview, err
		}
		for _, proc := range items {
			if ctx.Err() != nil {
				return preview, ctx.Err()
			}
			cwd, _ := proc.CwdWithContext(ctx)
			exe, _ := proc.ExeWithContext(ctx)
			args, _ := proc.CmdlineWithContext(ctx)
			hit := projects.MatchProcessRules(processRules, cwd, exe, args)
			if hit.ProjectID != id && !hit.Conflict {
				continue
			}
			name, _ := proc.NameWithContext(ctx)
			classify(fmt.Sprintf("%s · PID %d", name, proc.Pid), hit)
		}
	}
	sort.Strings(preview.Matches)
	sort.Strings(preview.Conflicts)
	return preview, nil
}

type ProjectBackup struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Path     string `json:"path"`
	Source   string `json:"source"`
	Original string `json:"original,omitempty"`
	Exists   bool   `json:"exists"`
}

func (e *Engine) ProjectBackups(ctx context.Context, id, worktreeID, runID string) ([]ProjectBackup, error) {
	var runTree projects.Worktree
	if runID != "" {
		run, err := e.Actions.Get(runID)
		if err != nil {
			return nil, err
		}
		if id != "" && id != run.ProjectID {
			return nil, safety.NewInvalidError("运行记录与项目不匹配")
		}
		id, worktreeID = run.ProjectID, run.Worktree.ID
		runTree = run.Worktree
	}
	localPath := ""
	snap, _ := e.Config.Snapshot()
	if snap != nil {
		if rp, ok := snap.Projects[id]; ok {
			localPath = rp.Project.LocalPath
		}
	}
	if localPath == "" {
		localPath = e.Projects.ResolveLocalPathByID(ctx, id)
	}
	ext, err := e.Config.ProjectExtensionsForDir(id, localPath)
	if err != nil {
		return nil, err
	}
	tree := runTree
	if tree.Path == "" {
		if localPath == "" {
			return []ProjectBackup{}, nil
		}
		tree, err = projects.ResolveWorktree(ctx, localPath, worktreeID)
		if err != nil {
			return nil, err
		}
	}
	out := []ProjectBackup{}
	for _, source := range ext.BackupSources {
		path := source.Path
		if !filepath.IsAbs(path) {
			path = filepath.Join(tree.Path, path)
		}
		_, err := os.Stat(path)
		out = append(out, ProjectBackup{ID: source.ID, Label: source.Label, Path: path, Source: source.Source.File, Exists: err == nil})
	}
	records, _ := safety.ListJournals(e.DataDir, 100)
	for _, entry := range records {
		for _, step := range entry.Steps {
			if step.Kind == "git_worktree_archive" {
				var move struct{ Root, From, To string }
				if json.Unmarshal(step.Payload, &move) == nil && localPath != "" && sameProjectPath(move.Root, localPath) && (worktreeID == "" || sameProjectPath(tree.Path, move.From) || sameProjectPath(tree.Path, move.To)) {
					_, err := os.Stat(move.To)
					out = append(out, ProjectBackup{ID: entry.OperationID, Label: step.Summary, Path: move.To, Source: entry.OperationID, Original: move.From, Exists: err == nil})
				}
				continue
			}
			if step.Kind != "gate_replace_file" {
				continue
			}
			var payload struct {
				Original string `json:"dst_path"`
				Backup   string `json:"backup_path"`
			}
			if json.Unmarshal(step.Payload, &payload) != nil || payload.Backup == "" {
				continue
			}
			rel, err := filepath.Rel(tree.Path, payload.Original)
			if err != nil || !filepath.IsLocal(rel) {
				continue
			}
			_, err = os.Stat(payload.Backup)
			out = append(out, ProjectBackup{ID: entry.OperationID, Label: step.Summary, Path: payload.Backup, Source: entry.OperationID, Original: payload.Original, Exists: err == nil})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func sameProjectPath(a, b string) bool {
	rel, err := filepath.Rel(a, b)
	return err == nil && rel == "."
}
