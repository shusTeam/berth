package core

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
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
	case "projects.clone", "worktree.create", "worktree.remove", "worktree.detach", "worktree.prune",
		"worktree.reap.execute", "worktree.lease.cleanup", "worktree.statefork.apply", "worktree.statefork.destroy",
		"github.repo.mutate":
		return "git"
	case "ssh.exec":
		return "remote"
	case "journal.rollback", "placement.trash_backup", "placement.relocate", "projects.clean_artifacts", "cache.apply", "docker.apply", "projects.trash":
		return "backup"
	case "service.start", "service.start_overrides", "service.stop", "service.stop_project", "service.restart", "service.adopt_and_restart", "docker.control":
		return "service"
	case "project.extension.import", "projects.import", "gate.adopt", "rules.import", "config.import_rules", "service.save", "service.delete":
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
	case "worktree.create":
		return "新建受管工作树"
	case "worktree.remove":
		return "删除工作树"
	case "worktree.detach":
		return "分离工作树共享目录"
	case "worktree.prune":
		return "清理失效工作树"
	case "worktree.reap.execute":
		return "收割受管工作树"
	case "worktree.lease.cleanup":
		return "清理工作树孤儿租约"
	case "worktree.statefork.apply":
		return "分叉工作树数据"
	case "worktree.statefork.destroy":
		return "销毁工作树分叉数据"
	case "github.repo.mutate":
		return "变更远端 GitHub 仓库"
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
	case "rules.import", "config.import_rules":
		return "导入环境规则"
	case "gate.check":
		return "检查项目门禁"
	case "project.extension.check":
		return "校验项目配置"
	default:
		return method
	}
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
		items, err := e.listProcesses(ctx)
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
