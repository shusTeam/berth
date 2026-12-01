package config

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
)

type OpenerView struct {
	OpenerSpec
	DetectedBin string `json:"detected_bin,omitempty"`
	Ready       bool   `json:"ready"`
}

func ResolveOpenerBinary(spec OpenerSpec) string {
	if spec.Kind == "ssh" || spec.Kind == "database" || spec.Kind == "browser" {
		if len(spec.Candidates[runtime.GOOS]) == 0 {
			return "builtin"
		}
	}
	for _, cand := range spec.Candidates[runtime.GOOS] {
		exp := os.ExpandEnv(cand)
		if strings.HasPrefix(exp, "~/") {
			if home, err := os.UserHomeDir(); err == nil {
				exp = filepath.Join(home, exp[2:])
			}
		}
		if filepath.IsAbs(exp) {
			if st, err := os.Stat(exp); err == nil && !st.IsDir() {
				return exp
			}
			continue
		}
		if hit, err := exec.LookPath(exp); err == nil && hit != "" {
			return hit
		}
	}
	return ""
}

func (s *Store) OpenersOverview() ([]OpenerView, OpenersPreference) {
	snap, _ := s.Snapshot()
	if snap == nil {
		return []OpenerView{}, OpenersPreference{Defaults: map[string]string{}, ProjectOverrides: map[string]map[string]string{}}
	}
	out := make([]OpenerView, 0, len(snap.Openers))
	for _, op := range snap.Openers {
		if len(op.Platforms) > 0 {
			ok := false
			for _, p := range op.Platforms {
				if p == runtime.GOOS {
					ok = true
					break
				}
			}
			if !ok {
				continue
			}
		}
		bin := ResolveOpenerBinary(op)
		out = append(out, OpenerView{OpenerSpec: op, DetectedBin: bin, Ready: bin != ""})
	}
	return out, snap.OpenersDefault
}

func (s *Store) writeManagedRulesPatch(ctx context.Context, filename, summary string, tok safety.ConfirmToken, mutate func(*RulesFile)) error {
	if err := safety.RequireConfirmed(tok, summary); err != nil {
		return err
	}
	dst := filepath.Join(s.dataDir, string(LayerManaged), filename)
	rf := RulesFile{Schema: 1}
	if prevRaw, err := os.ReadFile(dst); err == nil {
		_ = toml.Unmarshal(prevRaw, &rf)
		rf.Schema = 1
	}
	mutate(&rf)
	encoded, err := toml.Marshal(rf)
	if err != nil {
		return err
	}
	if _, err := safety.RunJournaled(ctx, s.dataDir, summary, telemetry.TraceIDFromContext(ctx), tok, buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return err
	}
	_, _, err = s.Reload(ctx)
	return err
}

func (s *Store) SaveOpenersPreference(ctx context.Context, pref OpenersPreference, custom []OpenerSpec, tok safety.ConfirmToken) error {
	return s.writeManagedRulesPatch(ctx, "openers.toml", "更新打开方式偏好", tok, func(rf *RulesFile) {
		rf.OpenersDefault = pref
		if custom != nil {
			rf.Openers = custom
		}
	})
}

func (s *Store) SaveActivityPolicy(ctx context.Context, policy ActivityPolicySpec, tok safety.ConfirmToken) error {
	return s.writeManagedRulesPatch(ctx, "activity-policy.toml", "更新活动窗口偏好", tok, func(rf *RulesFile) {
		rf.Activity = policy
	})
}

func (s *Store) SaveWorktreePolicy(ctx context.Context, policy WorktreePolicySpec, tok safety.ConfirmToken) error {
	return s.writeManagedRulesPatch(ctx, "worktree-policy.toml", "更新受管工作树默认策略", tok, func(rf *RulesFile) {
		rf.Worktree = policy
	})
}

func (s *Store) SaveGitHubPolicy(ctx context.Context, policy GitHubPolicySpec, tok safety.ConfirmToken) error {
	return s.writeManagedRulesPatch(ctx, "github-policy.toml", "更新 GitHub 仓库偏好", tok, func(rf *RulesFile) {
		rf.GitHub = policy
	})
}

func (s *Store) SaveProjectWorktree(ctx context.Context, projectID string, spec ProjectWorktreeSpec, tok safety.ConfirmToken) (ResolvedProject, error) {
	if err := safety.RequireConfirmed(tok, "保存项目工作树配置"); err != nil {
		return ResolvedProject{}, err
	}
	projectID = strings.TrimSpace(projectID)
	if !IsValidProjectID(projectID) {
		return ResolvedProject{}, safety.NewInvalidError("无效项目 ID: " + projectID)
	}
	if spec.PortStride < 0 || spec.PortStride > 10000 {
		return ResolvedProject{}, safety.NewInvalidError("端口槽位步长应在 0-10000 之间")
	}
	snap, _ := s.Snapshot()
	if snap == nil {
		return ResolvedProject{}, safety.NewInvalidError("配置尚未就绪")
	}
	rp, ok := snap.Projects[projectID]
	if !ok {
		return ResolvedProject{}, safety.NewInvalidError("未找到项目: " + projectID)
	}
	dst := filepath.Join(s.dataDir, string(LayerManaged), "projects", projectID+".toml")
	overlay := managedProjectOverlay{
		Schema: 1,
		ID:     projectID,
		Name:   rp.Project.Name,
	}
	if prevRaw, err := os.ReadFile(dst); err == nil {
		var existing managedProjectOverlay
		if toml.Unmarshal(prevRaw, &existing) == nil {
			existing.Schema = 1
			existing.ID = projectID
			if existing.Name == "" {
				existing.Name = rp.Project.Name
			}
			overlay = existing
		}
	}
	cp := spec
	overlay.Worktree = &cp
	encoded, err := toml.Marshal(overlay)
	if err != nil {
		return ResolvedProject{}, err
	}
	if _, err := safety.RunJournaled(ctx, s.dataDir, "更新项目工作树配置 "+overlay.Name, telemetry.TraceIDFromContext(ctx), tok, buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return ResolvedProject{}, err
	}
	nextSnap, _, err := s.Reload(ctx)
	if err != nil {
		return ResolvedProject{}, err
	}
	return nextSnap.Projects[projectID], nil
}

func (s *Store) SetIgnoredPatterns(ctx context.Context, patterns []string, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "更新未登记进程忽略规则"); err != nil {
		return err
	}
	seen := map[string]bool{}
	clean := []string{}
	for _, p := range patterns {
		t := strings.TrimSpace(p)
		if t != "" && !seen[t] {
			seen[t] = true
			clean = append(clean, t)
		}
	}
	dst := filepath.Join(s.dataDir, string(LayerManaged), "process-ignore.toml")
	type managedIgnoredDoc struct {
		Schema        int `toml:"schema"`
		ProcessPolicy struct {
			DevNames        []string  `toml:"dev_names,omitempty"`
			ProtectedNames  []string  `toml:"protected_names,omitempty"`
			IgnoredPatterns *[]string `toml:"ignored_patterns,omitempty"`
		} `toml:"process_policy"`
	}
	doc := managedIgnoredDoc{Schema: 1}
	if prevRaw, err := os.ReadFile(dst); err == nil {
		_ = toml.Unmarshal(prevRaw, &doc)
		doc.Schema = 1
	}
	doc.ProcessPolicy.IgnoredPatterns = &clean
	encoded, err := toml.Marshal(doc)
	if err != nil {
		return err
	}
	if _, err := safety.RunJournaled(ctx, s.dataDir, "更新未登记进程忽略规则", telemetry.TraceIDFromContext(ctx), tok, buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return err
	}
	_, _, err = s.Reload(ctx)
	return err
}

func (s *Store) SetProjectArchived(ctx context.Context, projectID string, archived bool, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "更新项目归档状态"); err != nil {
		return err
	}
	snap, _ := s.Snapshot()
	if snap == nil {
		return safety.NewInvalidError("配置尚未就绪")
	}
	rp, ok := snap.Projects[projectID]
	if !ok {
		return safety.NewInvalidError("未找到项目: " + projectID)
	}
	dst := filepath.Join(s.dataDir, string(LayerManaged), "projects", projectID+".toml")
	arch := archived
	overlay := managedProjectOverlay{
		Schema:   1,
		ID:       projectID,
		Name:     rp.Project.Name,
		Archived: &arch,
	}
	if prevRaw, err := os.ReadFile(dst); err == nil {
		var existing managedProjectOverlay
		if toml.Unmarshal(prevRaw, &existing) == nil {
			existing.Schema = 1
			existing.ID = projectID
			if existing.Name == "" {
				existing.Name = rp.Project.Name
			}
			existing.Archived = &arch
			overlay = existing
		}
	}
	encoded, err := toml.Marshal(overlay)
	if err != nil {
		return err
	}
	summary := "本地归档项目 " + overlay.Name
	if !archived {
		summary = "恢复本地归档项目 " + overlay.Name
	}
	if _, err := safety.RunJournaled(ctx, s.dataDir, summary, telemetry.TraceIDFromContext(ctx), tok, buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return err
	}
	_, _, err = s.Reload(ctx)
	return err
}

func (s *Store) SetProjectLogo(ctx context.Context, projectID, logoPath string, declined bool, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "更新项目 Logo 配置"); err != nil {
		return err
	}
	snap, _ := s.Snapshot()
	if snap == nil {
		return safety.NewInvalidError("配置尚未就绪")
	}
	rp, ok := snap.Projects[projectID]
	if !ok {
		return safety.NewInvalidError("未找到项目: " + projectID)
	}
	dst := filepath.Join(s.dataDir, string(LayerManaged), "projects", projectID+".toml")
	cleanLogo := strings.TrimSpace(logoPath)
	dec := declined
	if cleanLogo != "" {
		dec = false
	}
	overlay := managedProjectOverlay{
		Schema:       1,
		ID:           projectID,
		Name:         rp.Project.Name,
		Logo:         &cleanLogo,
		LogoDeclined: &dec,
	}
	if prevRaw, err := os.ReadFile(dst); err == nil {
		var existing managedProjectOverlay
		if toml.Unmarshal(prevRaw, &existing) == nil {
			existing.Schema = 1
			existing.ID = projectID
			if existing.Name == "" {
				existing.Name = rp.Project.Name
			}
			existing.Logo = &cleanLogo
			existing.LogoDeclined = &dec
			overlay = existing
		}
	}
	encoded, err := toml.Marshal(overlay)
	if err != nil {
		return err
	}
	summary := "更新项目 Logo " + overlay.Name
	if dec {
		summary = "记录项目暂不设置 Logo " + overlay.Name
	} else if cleanLogo == "" {
		summary = "恢复项目 Logo 自动探测 " + overlay.Name
	}
	if _, err := safety.RunJournaled(ctx, s.dataDir, summary, telemetry.TraceIDFromContext(ctx), tok, buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return err
	}
	_, _, err = s.Reload(ctx)
	return err
}

var serviceNamePattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)

func (s *Store) SaveProjectService(ctx context.Context, projectID, serviceName string, spec ServiceSpec, tok safety.ConfirmToken) (ResolvedProject, error) {
	if err := safety.RequireConfirmed(tok, "保存项目服务配置"); err != nil {
		return ResolvedProject{}, err
	}
	projectID = strings.TrimSpace(projectID)
	if !IsValidProjectID(projectID) {
		return ResolvedProject{}, safety.NewInvalidError("无效项目 ID: " + projectID)
	}
	serviceName = strings.TrimSpace(serviceName)
	if !serviceNamePattern.MatchString(serviceName) {
		return ResolvedProject{}, safety.NewInvalidError("无效服务名称（仅允许字母、数字、点、下划线与短横线）: " + serviceName)
	}
	if strings.TrimSpace(spec.Command) == "" {
		return ResolvedProject{}, safety.NewInvalidError(fmt.Sprintf("服务 %s 缺少启动 command", serviceName))
	}
	if spec.Port < 0 || spec.Port > 65535 {
		return ResolvedProject{}, safety.NewInvalidError(fmt.Sprintf("服务 %s 端口超出有效范围: %d", serviceName, spec.Port))
	}
	if spec.FixedPort && spec.Port <= 0 {
		return ResolvedProject{}, safety.NewInvalidError(fmt.Sprintf("服务 %s 启用 fixed_port 时必须指定有效 port", serviceName))
	}

	snap, _ := s.Snapshot()
	if snap == nil {
		return ResolvedProject{}, safety.NewInvalidError("配置尚未就绪")
	}
	rp, ok := snap.Projects[projectID]
	if !ok {
		return ResolvedProject{}, safety.NewInvalidError("未找到项目: " + projectID)
	}

	dst := filepath.Join(s.dataDir, string(LayerManaged), "projects", projectID+".toml")
	overlay := managedProjectOverlay{
		Schema: 1,
		ID:     projectID,
		Name:   rp.Project.Name,
	}
	if prevRaw, err := os.ReadFile(dst); err == nil {
		var existing managedProjectOverlay
		if toml.Unmarshal(prevRaw, &existing) == nil {
			existing.Schema = 1
			existing.ID = projectID
			if existing.Name == "" {
				existing.Name = rp.Project.Name
			}
			overlay = existing
		}
	}
	if overlay.Services == nil {
		overlay.Services = map[string]ServiceSpec{}
	}
	spec.Disabled = false
	overlay.Services[serviceName] = spec

	encoded, err := toml.Marshal(overlay)
	if err != nil {
		return ResolvedProject{}, err
	}
	if diags := decodeProjectTOML(LayerManaged, dst, encoded, &ProjectFile{}); len(diags) > 0 {
		return ResolvedProject{}, safety.NewInvalidError(formatDiagnostics(diags))
	}
	if _, err := safety.RunJournaled(ctx, s.dataDir, "保存项目服务 "+projectID+"/"+serviceName, telemetry.TraceIDFromContext(ctx), tok, buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return ResolvedProject{}, err
	}
	updatedSnap, _, err := s.Reload(ctx)
	if err != nil {
		return ResolvedProject{}, err
	}
	return updatedSnap.Projects[projectID], nil
}

func (s *Store) DeleteProjectService(ctx context.Context, projectID, serviceName string, tok safety.ConfirmToken) (ResolvedProject, error) {
	if err := safety.RequireConfirmed(tok, "删除项目服务配置"); err != nil {
		return ResolvedProject{}, err
	}
	projectID = strings.TrimSpace(projectID)
	if !IsValidProjectID(projectID) {
		return ResolvedProject{}, safety.NewInvalidError("无效项目 ID: " + projectID)
	}
	serviceName = strings.TrimSpace(serviceName)
	if serviceName == "" {
		return ResolvedProject{}, safety.NewInvalidError("服务名称不能为空")
	}

	snap, _ := s.Snapshot()
	if snap == nil {
		return ResolvedProject{}, safety.NewInvalidError("配置尚未就绪")
	}
	rp, ok := snap.Projects[projectID]
	if !ok {
		return ResolvedProject{}, safety.NewInvalidError("未找到项目: " + projectID)
	}

	dst := filepath.Join(s.dataDir, string(LayerManaged), "projects", projectID+".toml")
	overlay := managedProjectOverlay{
		Schema: 1,
		ID:     projectID,
		Name:   rp.Project.Name,
	}
	if prevRaw, err := os.ReadFile(dst); err == nil {
		var existing managedProjectOverlay
		if toml.Unmarshal(prevRaw, &existing) == nil {
			existing.Schema = 1
			existing.ID = projectID
			if existing.Name == "" {
				existing.Name = rp.Project.Name
			}
			overlay = existing
		}
	}
	_, inMerged := rp.Project.Services[serviceName]
	_, inManaged := overlay.Services[serviceName]
	if !inMerged && !inManaged {
		return ResolvedProject{}, safety.NewInvalidError("未找到服务: " + serviceName)
	}

	if s.hasLowerLayerService(projectID, rp.Project.LocalPath, serviceName) {
		if overlay.Services == nil {
			overlay.Services = map[string]ServiceSpec{}
		}
		overlay.Services[serviceName] = ServiceSpec{Disabled: true}
	} else {
		delete(overlay.Services, serviceName)
		if len(overlay.Services) == 0 {
			overlay.Services = nil
		}
	}

	encoded, err := toml.Marshal(overlay)
	if err != nil {
		return ResolvedProject{}, err
	}
	if diags := decodeProjectTOML(LayerManaged, dst, encoded, &ProjectFile{}); len(diags) > 0 {
		return ResolvedProject{}, safety.NewInvalidError(formatDiagnostics(diags))
	}
	if _, err := safety.RunJournaled(ctx, s.dataDir, "删除项目服务 "+projectID+"/"+serviceName, telemetry.TraceIDFromContext(ctx), tok, buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return ResolvedProject{}, err
	}
	updatedSnap, _, err := s.Reload(ctx)
	if err != nil {
		return ResolvedProject{}, err
	}
	return updatedSnap.Projects[projectID], nil
}

func (s *Store) hasLowerLayerService(projectID, localPath, serviceName string) bool {
	checkFile := func(layer LayerName, file string) bool {
		raw, err := os.ReadFile(file)
		if err != nil {
			return false
		}
		var pf ProjectFile
		if diags := decodeProjectTOML(layer, file, raw, &pf); len(diags) > 0 {
			return false
		}
		id := pf.ID
		if id == "" {
			id = ProjectIDFor(pf.RemoteURL, pf.LocalPath)
		}
		if id != projectID && layer != LayerRepo {
			return false
		}
		svc, ok := pf.Services[serviceName]
		return ok && !svc.Disabled
	}

	if strings.TrimSpace(localPath) != "" {
		if checkFile(LayerRepo, filepath.Join(localPath, ".berth", "project.toml")) {
			return true
		}
	}
	for _, layerDir := range []struct {
		layer LayerName
		dir   string
	}{
		{LayerSync, filepath.Join(s.dataDir, "sync", "projects")},
		{LayerProject, filepath.Join(s.dataDir, "projects")},
	} {
		for _, f := range listTopTOMLFiles(layerDir.dir) {
			if checkFile(layerDir.layer, f) {
				return true
			}
		}
	}
	return false
}
