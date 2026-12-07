package desktop

import (
	"context"
	"net/url"
	"strings"

	"berth/internal/config"
	"berth/internal/core"
	"berth/internal/dbview"
	"berth/internal/i18n"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/supervisor"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
)

func (s *Service) InspectProject(dir string) (projects.InspectFacts, error) {
	return s.engine.Projects.InspectDirectory(context.Background(), dir)
}

func (s *Service) ImportProjectService(projectName, localPath, serviceName, command string, port int) (config.ProjectFile, error) {
	pf, err := s.engine.Supervisor.AdoptUnregisteredService(context.Background(), projectName, localPath, serviceName, command, port, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("runtime", "fleet", "sync")
	}
	return pf, err
}

func (s *Service) TrashProject(dir string) (je *safety.JournalEntry, err error) {
	ctx, span := s.startFlow(context.Background(), "移出项目至回收站")
	defer func() { telemetry.EndSpan(span, err) }()
	tok := safety.ConfirmToken{Confirmed: true}
	je, err = s.engine.Projects.TrashProject(ctx, dir, func(c context.Context, pid string) error {
		return s.engine.Supervisor.StopProject(c, pid, tok)
	}, tok)
	if err == nil {
		s.engine.Sampler.Invalidate("fleet", "storage", "runtime", "sync")
	}
	return je, err
}

func (s *Service) InvokeExternalAgent(agentID, dir, reason string) (out string, err error) {
	ctx, span := s.startFlow(context.Background(), "调用外部 Agent 勘察", attribute.String("agent.id", agentID))
	defer func() { telemetry.EndSpan(span, err) }()
	out, err = s.engine.Projects.InvokeAgent(ctx, agentID, dir, reason, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("fleet", "runtime", "sync")
	}
	return out, err
}

func (s *Service) InspectGitWorkspace(dir string) (projects.GitWindowsByteHealth, error) {
	return s.engine.Projects.InspectGitWorkspace(context.Background(), dir)
}

func (s *Service) RepairGitFiles(dir string, paths []string) (res projects.GitWindowsByteHealth, err error) {
	ctx, span := s.startFlow(context.Background(), "修复 Git 跨平台换行与 BOM")
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.Projects.FixWindowsGitIssues(ctx, dir, paths, safety.ConfirmToken{Confirmed: true})
}

func (s *Service) CommitProject(dir string, paths []string, message string) (head string, err error) {
	ctx, span := s.startFlow(context.Background(), "快捷提交项目变更")
	defer func() { telemetry.EndSpan(span, err) }()
	head, err = s.engine.Projects.CommitGitChanges(ctx, dir, paths, message, safety.ConfirmToken{Confirmed: true})
	s.engine.Sampler.Invalidate("fleet")
	return head, err
}

func (s *Service) SyncProjectGit(dir, mode string) (res string, err error) {
	ctx, span := s.startFlow(context.Background(), "同步项目 Git 仓库")
	defer func() { telemetry.EndSpan(span, err) }()
	res, err = s.engine.Projects.SyncGitRemote(ctx, dir, mode, safety.ConfirmToken{Confirmed: true})
	s.engine.Sampler.Invalidate("fleet")
	return res, err
}

func (s *Service) CloneRepository(remote, root string) (dest string, err error) {
	ctx, span := s.startFlow(context.Background(), "克隆 Git 仓库")
	defer func() { telemetry.EndSpan(span, err) }()
	dest, err = s.engine.Projects.CloneRepository(ctx, remote, root, safety.ConfirmToken{Confirmed: true})
	if err == nil {
		s.engine.Sampler.Invalidate("fleet")
	}
	return dest, err
}

func (s *Service) SuggestProjectServices(dir string) ([]projects.ServiceCandidate, error) {
	return s.engine.SuggestProjectServices(context.Background(), dir)
}

func (s *Service) SaveProjectService(projectID, localPath, serviceName string, spec config.ServiceSpec, confirmed bool) (rp config.ResolvedProject, err error) {
	ctx, span := s.startFlow(context.Background(), "保存项目服务配置", attribute.String("project.id", projectID), attribute.String("service.name", serviceName))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.SaveProjectService(ctx, projectID, localPath, serviceName, spec, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) GetProjectServiceForm(projectID, serviceName string) (config.ProjectServiceForm, error) {
	return s.engine.Config.GetProjectServiceForm(projectID, serviceName)
}

func (s *Service) PatchProjectService(projectID, localPath, serviceName string, patch config.ServiceSpecPatch, confirmed bool) (rp config.ResolvedProject, err error) {
	ctx, span := s.startFlow(context.Background(), "增量更新项目服务配置", attribute.String("project.id", projectID), attribute.String("service.name", serviceName))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.PatchProjectService(ctx, projectID, localPath, serviceName, patch, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) DeleteProjectService(projectID, serviceName string, confirmed bool) (rp config.ResolvedProject, err error) {
	ctx, span := s.startFlow(context.Background(), "删除项目服务配置", attribute.String("project.id", projectID), attribute.String("service.name", serviceName))
	defer func() { telemetry.EndSpan(span, err) }()
	return s.engine.DeleteProjectService(ctx, projectID, serviceName, safety.ConfirmToken{Confirmed: confirmed})
}

func (s *Service) AdoptAndRestartService(id safety.ProcessIdentity, projectName, localPath, serviceName, command string, port int, confirmed bool) (snap supervisor.RuntimeSnapshot, err error) {
	ctx, span := s.startFlow(context.Background(), "停止并接管未登记服务", attribute.String("service.name", serviceName))
	defer func() { telemetry.EndSpan(span, err) }()
	snap, err = s.engine.AdoptAndRestartService(ctx, id, projectName, localPath, serviceName, command, port, safety.ConfirmToken{Confirmed: confirmed})
	if err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	return snap, nil
}

func (s *Service) StartProjectWithOverrides(projectID string, services []string, portOverrides map[string]int, confirmed bool) (snap supervisor.RuntimeSnapshot, err error) {
	ctx, span := s.startFlow(context.Background(), "覆盖端口启动项目", attribute.String("project.id", projectID))
	defer func() { telemetry.EndSpan(span, err) }()
	snap, err = s.engine.StartProjectWithOverrides(ctx, projectID, services, portOverrides, safety.ConfirmToken{Confirmed: confirmed})
	if err != nil {
		s.engine.Sampler.RecordError(core.HealthOperation, err)
		return supervisor.RuntimeSnapshot{}, err
	}
	s.engine.Sampler.RecoverSource(core.HealthOperation)
	return snap, nil
}

func (s *Service) GetProjectGitGraph(projectDir string, branch string, limit int) ([]projects.GitCommitNode, error) {
	return s.engine.InspectProjectGitGraph(context.Background(), projectDir, branch, limit)
}

func (s *Service) GetProjectGitGraphPage(projectDir string, branch string, limit int, skip int) ([]projects.GitCommitNode, error) {
	return s.engine.InspectProjectGitGraphPage(context.Background(), projectDir, branch, limit, skip)
}

func (s *Service) GetProjectGitCommit(projectDir string, hash string) (projects.GitCommitDetail, error) {
	return s.engine.InspectProjectGitCommit(context.Background(), projectDir, hash)
}

func (s *Service) OpenGitDiffWindow(projectDir string, hash string, title string) error {
	trimmedHash := strings.TrimSpace(hash)
	if !projects.ValidateGitHash(trimmedHash) {
		return safety.NewInvalidError("提交哈希格式无效")
	}
	if strings.TrimSpace(projectDir) == "" {
		return safety.NewInvalidError("请提供项目目录")
	}
	shortHash := trimmedHash
	if len(shortHash) > 7 {
		shortHash = shortHash[:7]
	}
	winTitle := i18n.T("win.git_diff", shortHash)
	if t := strings.TrimSpace(title); t != "" {
		winTitle = i18n.T("win.git_diff_title", shortHash, t)
	}
	return s.OpenToolWindow(
		"git-diff-"+shortHash,
		"/?view=git-diff&dir="+url.QueryEscape(projectDir)+"&hash="+url.QueryEscape(trimmedHash)+"&title="+url.QueryEscape(title),
		winTitle,
		925,
		655,
		true,
	)
}

func (s *Service) InspectProjectDatabase(projectDir string) (dbview.Overview, error) {
	return s.engine.InspectProjectDatabase(context.Background(), projectDir)
}

func (s *Service) PreviewProjectDatabaseTable(projectDir string, schemaName string, tableName string, limit int) (dbview.TablePreview, error) {
	return s.engine.PreviewProjectDatabaseTable(context.Background(), projectDir, schemaName, tableName, limit)
}

func (s *Service) PreviewProjectDatabaseTablePage(projectDir string, schemaName string, tableName string, limit int, offset int) (dbview.TablePreview, error) {
	return s.engine.PreviewProjectDatabaseTablePage(context.Background(), projectDir, schemaName, tableName, limit, offset)
}
