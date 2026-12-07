package core

import (
	"context"
	"encoding/json"
	"strings"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"projects.fleet":            (*Engine).rpcProjectsFleet,
		"projects.set_logo":         (*Engine).rpcProjectsSetLogo,
		"projects.scan":             (*Engine).rpcProjectsScan,
		"projects.scan_roots":       (*Engine).rpcProjectsScanRoots,
		"projects.inspect":          (*Engine).rpcProjectsInspect,
		"projects.suggest_services": (*Engine).rpcProjectsSuggestServices,
		"projects.import":           (*Engine).rpcProjectsImport,
		"projects.clean_artifacts":  (*Engine).rpcProjectsCleanArtifacts,
		"projects.trash":            (*Engine).rpcProjectsTrash,
		"projects.invoke_agent":     (*Engine).rpcProjectsInvokeAgent,
		"projects.git":              (*Engine).rpcProjectsGit,
		"projects.clone":            (*Engine).rpcProjectsClone,
		"projects.archive":          (*Engine).rpcProjectsArchive,
		"projects.delete_lifecycle": (*Engine).rpcProjectsDeleteLifecycle,
	})
}

func (e *Engine) rpcProjectsFleet(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	fleet, agents, err := e.FleetWorkspace(ctx)
	if err != nil {
		return nil, err
	}
	snap, _ := e.Config.Snapshot()
	return map[string]any{
		"projects":   fleet,
		"agents":     agents,
		"scan_roots": config.EffectiveScanRoots(snap),
	}, nil
}

func (e *Engine) rpcProjectsSetLogo(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID string              `json:"project_id"`
		Logo      string              `json:"logo"`
		Declined  bool                `json:"declined"`
		Confirm   safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := e.Config.SetProjectLogo(ctx, p.ProjectID, p.Logo, p.Declined, p.Confirm); err != nil {
		return nil, err
	}
	projects.ClearProjectLogoCache(e.DataDir, p.ProjectID)
	e.Sampler.Invalidate("fleet")
	snap, _ := e.Config.Snapshot()
	var resolved projects.ProjectLogoInfo
	if snap != nil {
		if rp, ok := snap.Projects[p.ProjectID]; ok {
			resolved = projects.ResolveProjectLogo(e.DataDir, rp.Project.ID, rp.Project.LocalPath, rp.Project.Logo, rp.Project.LogoDeclined)
		}
	}
	return map[string]any{
		"project_id":  p.ProjectID,
		"logo_status": resolved.Status,
		"logo_source": resolved.Source,
	}, nil
}

func (e *Engine) rpcProjectsScan(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Dir       string              `json:"dir"`
		Depth     int                 `json:"depth"`
		ImportAll bool                `json:"import_all"`
		AddRoot   bool                `json:"add_root"`
		Confirm   safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	scanRes, err := e.Projects.ScanFolder(ctx, p.Dir, p.Depth)
	if err != nil {
		return nil, err
	}
	if p.ImportAll || p.AddRoot {
		var dirs []string
		if p.ImportAll {
			for _, c := range scanRes.Candidates {
				dirs = append(dirs, c.Directory)
			}
		}
		addRoot := ""
		if p.AddRoot {
			addRoot = scanRes.RootDir
		}
		imported, impErr := e.Projects.ImportDirectories(ctx, projects.ImportDirsRequest{
			Dirs:        dirs,
			AddScanRoot: addRoot,
		}, p.Confirm)
		if impErr != nil {
			return nil, impErr
		}
		e.Sampler.Invalidate("fleet", "runtime", "storage", "sync")
		return map[string]any{"scan": scanRes, "imported": imported}, nil
	}
	return scanRes, nil
}

func (e *Engine) rpcProjectsScanRoots(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Add     string              `json:"add"`
		Remove  string              `json:"remove"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if len(raw) > 0 {
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
	}
	if strings.TrimSpace(p.Add) == "" && strings.TrimSpace(p.Remove) == "" {
		snap, _ := e.Config.Snapshot()
		return map[string]any{"scan_roots": config.EffectiveScanRoots(snap)}, nil
	}
	roots, err := e.Config.UpdateScanRoots(ctx, p.Add, p.Remove, p.Confirm)
	if err != nil {
		return nil, err
	}
	e.Projects.RefreshIndex(ctx)
	e.Sampler.Invalidate("fleet", "storage", "sync")
	return map[string]any{"scan_roots": roots}, nil
}

func (e *Engine) rpcProjectsInspect(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Dir string `json:"dir"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Projects.InspectDirectory(ctx, p.Dir)
}

func (e *Engine) rpcProjectsSuggestServices(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Dir string `json:"dir"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SuggestProjectServices(ctx, p.Dir)
}

func (e *Engine) rpcProjectsImport(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Layer       config.LayerName    `json:"layer"`
		RawTOML     string              `json:"raw_toml"`
		Dir         string              `json:"dir"`
		Dirs        []string            `json:"dirs"`
		Name        string              `json:"name"`
		Kind        string              `json:"kind"`
		ServiceName string              `json:"service_name"`
		Command     string              `json:"command"`
		Port        int                 `json:"port"`
		PreviewURL  string              `json:"preview_url"`
		AddScanRoot string              `json:"add_scan_root"`
		Confirm     safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if strings.TrimSpace(p.RawTOML) != "" {
		if p.Layer == "" {
			p.Layer = config.LayerProject
		}
		pf, dst, err := e.Config.ImportProject(ctx, p.Layer, []byte(p.RawTOML), p.Confirm)
		if err != nil {
			return nil, err
		}
		e.Projects.RefreshIndex(ctx)
		e.Sampler.Invalidate("fleet", "runtime", "sync")
		return map[string]any{"project": pf, "saved_to": dst}, nil
	}
	dirs := p.Dirs
	if strings.TrimSpace(p.Dir) != "" {
		dirs = append(dirs, p.Dir)
	}
	saved, err := e.Projects.ImportDirectories(ctx, projects.ImportDirsRequest{
		Dirs:        dirs,
		Layer:       p.Layer,
		Name:        p.Name,
		Kind:        p.Kind,
		ServiceName: p.ServiceName,
		Command:     p.Command,
		Port:        p.Port,
		PreviewURL:  p.PreviewURL,
		AddScanRoot: p.AddScanRoot,
	}, p.Confirm)
	if err != nil {
		return nil, err
	}
	e.Sampler.Invalidate("fleet", "runtime", "storage", "sync")
	return map[string]any{"projects": saved}, nil
}

func (e *Engine) rpcProjectsCleanArtifacts(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Paths   []string            `json:"paths"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	items := make([]RecycleItem, 0, len(p.Paths))
	for _, path := range p.Paths {
		items = append(items, RecycleItem{Kind: "artifact", Target: path})
	}
	return e.StartRecycle(ctx, items, p.Confirm, "CLI")
}

func (e *Engine) rpcProjectsTrash(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Dir     string              `json:"dir"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	stopFn := func(c context.Context, pid string) error {
		return e.Supervisor.StopProject(c, pid, p.Confirm)
	}
	return e.Projects.TrashProject(ctx, p.Dir, stopFn, p.Confirm)
}

func (e *Engine) rpcProjectsInvokeAgent(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		AgentID string              `json:"agent_id"`
		Dir     string              `json:"dir"`
		Reason  string              `json:"reason"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	out, err := e.Projects.InvokeAgent(ctx, p.AgentID, p.Dir, p.Reason, p.Confirm)
	if err != nil {
		return nil, err
	}
	return map[string]any{"output": out}, nil
}

func (e *Engine) rpcProjectsGit(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Action, Dir, Message string
		Paths                []string
		Confirm              safety.ConfirmToken
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	switch p.Action {
	case "inspect":
		return e.Projects.InspectGitWorkspace(ctx, p.Dir)
	case "repair":
		return e.Projects.FixWindowsGitIssues(ctx, p.Dir, p.Paths, p.Confirm)
	case "commit":
		return e.Projects.CommitGitChanges(ctx, p.Dir, p.Paths, p.Message, p.Confirm)
	case "pull", "push":
		return e.Projects.SyncGitRemote(ctx, p.Dir, p.Action, p.Confirm)
	default:
		return nil, safety.NewInvalidError("未知 Git 操作")
	}
}

func (e *Engine) rpcProjectsClone(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Remote, Root string
		Confirm      safety.ConfirmToken
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Projects.CloneRepository(ctx, p.Remote, p.Root, p.Confirm)
}

func (e *Engine) rpcProjectsArchive(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ProjectID string              `json:"project_id"`
		Archived  bool                `json:"archived"`
		Confirm   safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if err := safety.RequireConfirmed(p.Confirm, "更新项目归档状态"); err != nil {
		return nil, err
	}
	if _, err := e.Projects.EnsureRegistered(ctx, p.ProjectID, "", p.Confirm); err != nil {
		return nil, err
	}
	if p.Archived {
		_ = e.Supervisor.StopProject(ctx, p.ProjectID, p.Confirm)
	}
	if err := e.Config.SetProjectArchived(ctx, p.ProjectID, p.Archived, p.Confirm); err != nil {
		return nil, err
	}
	e.Sampler.Invalidate("fleet", "runtime")
	return map[string]any{"project_id": p.ProjectID, "archived": p.Archived}, nil
}

func (e *Engine) rpcProjectsDeleteLifecycle(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p DeleteProjectOptions
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.DeleteProjectLifecycle(ctx, p)
}
