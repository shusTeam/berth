package config

import (
	"context"
	"encoding/json"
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
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		return err
	}
	defer lock.Release()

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
	if err := s.validateCandidateManagedBytes(filename, encoded); err != nil {
		return err
	}
	if _, err := safety.RunJournaledLocked(ctx, s.dataDir, summary, telemetry.TraceIDFromContext(ctx), buildFileWriteSteps("config_file", dst, encoded)); err != nil {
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

	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		return ResolvedProject{}, err
	}
	defer lock.Release()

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
	if err := s.validateCandidateManagedBytes(filepath.Join("projects", projectID+".toml"), encoded); err != nil {
		return ResolvedProject{}, err
	}
	if _, err := safety.RunJournaledLocked(ctx, s.dataDir, "更新项目工作树配置 "+overlay.Name, telemetry.TraceIDFromContext(ctx), buildFileWriteSteps("config_file", dst, encoded)); err != nil {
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
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		return err
	}
	defer lock.Release()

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
	if err := s.validateCandidateManagedBytes("process-ignore.toml", encoded); err != nil {
		return err
	}
	if _, err := safety.RunJournaledLocked(ctx, s.dataDir, "更新未登记进程忽略规则", telemetry.TraceIDFromContext(ctx), buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return err
	}
	_, _, err = s.Reload(ctx)
	return err
}

func (s *Store) SetProjectArchived(ctx context.Context, projectID string, archived bool, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "更新项目归档状态"); err != nil {
		return err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		return err
	}
	defer lock.Release()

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
	if err := s.validateCandidateManagedBytes(filepath.Join("projects", projectID+".toml"), encoded); err != nil {
		return err
	}
	summary := "本地归档项目 " + overlay.Name
	if !archived {
		summary = "恢复本地归档项目 " + overlay.Name
	}
	if _, err := safety.RunJournaledLocked(ctx, s.dataDir, summary, telemetry.TraceIDFromContext(ctx), buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return err
	}
	_, _, err = s.Reload(ctx)
	return err
}

func (s *Store) SetProjectLogo(ctx context.Context, projectID, logoPath string, declined bool, tok safety.ConfirmToken) error {
	if err := safety.RequireConfirmed(tok, "更新项目 Logo 配置"); err != nil {
		return err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		return err
	}
	defer lock.Release()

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
	if err := s.validateCandidateManagedBytes(filepath.Join("projects", projectID+".toml"), encoded); err != nil {
		return err
	}
	summary := "更新项目 Logo " + overlay.Name
	if dec {
		summary = "记录项目暂不设置 Logo " + overlay.Name
	} else if cleanLogo == "" {
		summary = "恢复项目 Logo 自动探测 " + overlay.Name
	}
	if _, err := safety.RunJournaledLocked(ctx, s.dataDir, summary, telemetry.TraceIDFromContext(ctx), buildFileWriteSteps("config_file", dst, encoded)); err != nil {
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
	if strings.TrimSpace(spec.Command) == "" {
		return ResolvedProject{}, safety.NewInvalidError(fmt.Sprintf("服务 %s 缺少启动 command", strings.TrimSpace(serviceName)))
	}
	disabled := false
	patch := serviceSpecFullPatch(spec)
	patch.Disabled = &disabled
	return s.PatchProjectService(ctx, projectID, serviceName, patch, tok)
}

func (s *Store) GetProjectServiceForm(projectID, serviceName string) (ProjectServiceForm, error) {
	projectID = strings.TrimSpace(projectID)
	serviceName = strings.TrimSpace(serviceName)
	if !IsValidProjectID(projectID) {
		return ProjectServiceForm{}, safety.NewInvalidError("无效项目 ID: " + projectID)
	}
	if !serviceNamePattern.MatchString(serviceName) {
		return ProjectServiceForm{}, safety.NewInvalidError("无效服务名称（仅允许字母、数字、点、下划线与短横线）: " + serviceName)
	}
	snap, _ := s.Snapshot()
	if snap == nil {
		return ProjectServiceForm{}, safety.NewInvalidError("配置尚未就绪")
	}
	rp, ok := snap.Projects[projectID]
	if !ok {
		return ProjectServiceForm{}, safety.NewInvalidError("未找到项目: " + projectID)
	}

	lowerSpec, hasLower := s.lowerProjectService(projectID, rp.Project.LocalPath, serviceName)
	var managedPatch ServiceSpecPatch
	hasManaged := false
	dst := filepath.Join(s.dataDir, string(LayerManaged), "projects", projectID+".toml")
	if prevRaw, err := os.ReadFile(dst); err == nil {
		var existing managedProjectOverlay
		if toml.Unmarshal(prevRaw, &existing) == nil && existing.Services != nil {
			if p, exists := existing.Services[serviceName]; exists {
				managedPatch = p
				hasManaged = true
			}
		}
	}

	if !hasLower && !hasManaged {
		if _, inMerged := rp.Project.Services[serviceName]; !inMerged {
			return ProjectServiceForm{}, safety.NewInvalidError("未找到服务: " + serviceName)
		}
	}

	var effective ServiceSpec
	if merged, inMerged := rp.Project.Services[serviceName]; inMerged {
		effective = merged
	} else {
		if hasLower {
			effective = lowerSpec
		}
		if hasManaged {
			effective = applyServicePatch(effective, managedPatch)
		}
		if localPatch, hasLocal := s.layerProjectServicePatch(LayerLocal, projectID, serviceName); hasLocal {
			effective = applyServicePatch(effective, localPatch)
		}
	}

	form := ProjectServiceForm{
		ProjectID:        projectID,
		ServiceName:      serviceName,
		Effective:        effective,
		ManagedOverrides: listPatchOverrideFields(managedPatch),
		HasLowerLayer:    hasLower,
	}
	if hasLower {
		cp := lowerSpec
		form.LowerBaseline = &cp
	}
	return form, nil
}

func (s *Store) PatchProjectService(ctx context.Context, projectID, serviceName string, patch ServiceSpecPatch, tok safety.ConfirmToken) (ResolvedProject, error) {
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

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		return ResolvedProject{}, err
	}
	defer lock.Release()

	snap, _ := s.Snapshot()
	if snap == nil {
		return ResolvedProject{}, safety.NewInvalidError("配置尚未就绪")
	}
	rp, ok := snap.Projects[projectID]
	if !ok {
		return ResolvedProject{}, safety.NewInvalidError("未找到项目: " + projectID)
	}

	lowerBase, hasLower := s.lowerProjectService(projectID, rp.Project.LocalPath, serviceName)
	dst := filepath.Join(s.dataDir, string(LayerManaged), "projects", projectID+".toml")
	_, fileStatErr := os.Stat(dst)
	fileExistedBefore := fileStatErr == nil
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
	existingPatch, hasManaged := overlay.Services[serviceName]
	patchedFields := listPatchOverrideFields(patch)
	beforeValues := extractServicePatchFields(existingPatch, patchedFields)
	mergedPatch := mergeServicePatch(existingPatch, patch)

	var effective ServiceSpec
	if hasLower {
		effective = lowerBase
	} else if !hasManaged {
		if baseMerged, exists := rp.Project.Services[serviceName]; exists {
			effective = baseMerged
		}
	}
	effective = applyServicePatch(effective, mergedPatch)

	if !effective.Disabled {
		if strings.TrimSpace(effective.Command) == "" {
			return ResolvedProject{}, safety.NewInvalidError(fmt.Sprintf("服务 %s 缺少启动 command", serviceName))
		}
		if effective.Port < 0 || effective.Port > 65535 {
			return ResolvedProject{}, safety.NewInvalidError(fmt.Sprintf("服务 %s 端口超出有效范围: %d", serviceName, effective.Port))
		}
		if effective.FixedPort && effective.Port <= 0 {
			return ResolvedProject{}, safety.NewInvalidError(fmt.Sprintf("服务 %s 启用 fixed_port 时必须指定有效 port", serviceName))
		}
	}

	if hasLower {
		mergedPatch = compactPatchAgainstBaseline(mergedPatch, lowerBase)
	} else {
		mergedPatch = compactPatchAgainstBaseline(mergedPatch, ServiceSpec{})
		if patch.Disabled == nil && existingPatch.Disabled == nil {
			mergedPatch.Disabled = nil
		}
	}

	afterValues := extractServicePatchFields(mergedPatch, patchedFields)

	if len(listPatchOverrideFields(mergedPatch)) == 0 {
		if overlay.Services != nil {
			delete(overlay.Services, serviceName)
			if len(overlay.Services) == 0 {
				overlay.Services = nil
			}
		}
	} else {
		if overlay.Services == nil {
			overlay.Services = map[string]ServiceSpecPatch{}
		}
		overlay.Services[serviceName] = mergedPatch
	}

	encoded, err := toml.Marshal(overlay)
	if err != nil {
		return ResolvedProject{}, err
	}
	if diags := decodeProjectTOML(LayerManaged, dst, encoded, &ProjectFile{}); len(diags) > 0 {
		return ResolvedProject{}, safety.NewInvalidError(formatDiagnostics(diags))
	}
	if err := s.validateCandidateManagedBytes(filepath.Join("projects", projectID+".toml"), encoded); err != nil {
		return ResolvedProject{}, err
	}

	patchPayload := managedServicePatchPayload{
		DataDir:           s.dataDir,
		FilePath:          dst,
		ProjectID:         projectID,
		ProjectName:       overlay.Name,
		ServiceName:       serviceName,
		FileExistedBefore: fileExistedBefore,
		ExistedBefore:     hasManaged,
		PatchedFields:     patchedFields,
		BeforeValues:      beforeValues,
		AfterValues:       afterValues,
	}
	steps := []safety.TxStep{{
		Kind:    "managed_service_patch",
		Target:  dst,
		Summary: "保存项目服务 " + projectID + "/" + serviceName,
		Payload: patchPayload,
		Apply: func(context.Context) error {
			return safety.WriteFileAtomic(dst, encoded, 0o600)
		},
		Rollback: func(cctx context.Context) error {
			raw, mErr := json.Marshal(patchPayload)
			if mErr != nil {
				return mErr
			}
			return replayManagedServicePatch(cctx, raw)
		},
	}}
	if _, err := safety.RunJournaledLocked(ctx, s.dataDir, "保存项目服务 "+projectID+"/"+serviceName, telemetry.TraceIDFromContext(ctx), steps); err != nil {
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

	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		return ResolvedProject{}, err
	}
	defer lock.Release()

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

	if _, hasLower := s.lowerProjectService(projectID, rp.Project.LocalPath, serviceName); hasLower {
		if overlay.Services == nil {
			overlay.Services = map[string]ServiceSpecPatch{}
		}
		disabled := true
		overlay.Services[serviceName] = ServiceSpecPatch{Disabled: &disabled}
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
	if err := s.validateCandidateManagedBytes(filepath.Join("projects", projectID+".toml"), encoded); err != nil {
		return ResolvedProject{}, err
	}
	if _, err := safety.RunJournaledLocked(ctx, s.dataDir, "删除项目服务 "+projectID+"/"+serviceName, telemetry.TraceIDFromContext(ctx), buildFileWriteSteps("config_file", dst, encoded)); err != nil {
		return ResolvedProject{}, err
	}
	updatedSnap, _, err := s.Reload(ctx)
	if err != nil {
		return ResolvedProject{}, err
	}
	return updatedSnap.Projects[projectID], nil
}

func (s *Store) layerProjectServicePatch(layer LayerName, projectID, serviceName string) (ServiceSpecPatch, bool) {
	file := filepath.Join(s.dataDir, string(layer), "projects", projectID+".toml")
	raw, err := os.ReadFile(file)
	if err != nil {
		return ServiceSpecPatch{}, false
	}
	var pres projectPresence
	if toml.Unmarshal(raw, &pres) != nil || pres.Services == nil {
		return ServiceSpecPatch{}, false
	}
	patch, ok := pres.Services[serviceName]
	return patch, ok
}

func (s *Store) lowerProjectService(projectID, localPath, serviceName string) (ServiceSpec, bool) {
	var acc ServiceSpec
	found := false
	applyFile := func(layer LayerName, file string) {
		raw, err := os.ReadFile(file)
		if err != nil {
			return
		}
		var pf ProjectFile
		if diags := decodeProjectTOML(layer, file, raw, &pf); len(diags) > 0 {
			return
		}
		id := pf.ID
		if id == "" {
			id = ProjectIDFor(pf.RemoteURL, pf.LocalPath)
		}
		if id != projectID && layer != LayerRepo {
			return
		}
		var pres projectPresence
		_ = toml.Unmarshal(raw, &pres)
		svc, ok := pf.Services[serviceName]
		if !ok {
			return
		}
		if !found {
			acc = svc
			found = true
			return
		}
		if sPres, ok := pres.Services[serviceName]; ok {
			acc = applyServicePatch(acc, sPres)
		} else {
			acc = svc
		}
	}

	if strings.TrimSpace(localPath) != "" {
		applyFile(LayerRepo, filepath.Join(localPath, ".berth", "project.toml"))
	}
	for _, layerDir := range []struct {
		layer LayerName
		dir   string
	}{
		{LayerSync, filepath.Join(s.dataDir, "sync", "projects")},
		{LayerProject, filepath.Join(s.dataDir, "projects")},
	} {
		for _, f := range listTopTOMLFiles(layerDir.dir) {
			applyFile(layerDir.layer, f)
		}
	}
	return acc, found
}

func serviceSpecFullPatch(spec ServiceSpec) ServiceSpecPatch {
	disabled := spec.Disabled
	cmd := spec.Command
	setup := append([]string(nil), spec.SetupCommand...)
	wd := spec.WorkingSubdir
	port := spec.Port
	fixed := spec.FixedPort
	band := spec.PortBand
	portEnv := spec.PortEnv
	deps := append([]string(nil), spec.DependsOn...)
	readyHTTP := spec.ReadyHTTP
	readyTCP := spec.ReadyTCP
	noAct := spec.NoActivate
	autoRestart := spec.AutoRestart
	autostart := spec.Autostart
	shutCmd := spec.ShutdownCommand
	shutTimeout := spec.ShutdownTimeout
	env := make(map[string]string, len(spec.Env))
	for k, v := range spec.Env {
		env[k] = v
	}
	secs := make(map[string]string, len(spec.SecretRefs))
	for k, v := range spec.SecretRefs {
		secs[k] = v
	}
	return ServiceSpecPatch{
		Disabled:        &disabled,
		Command:         &cmd,
		SetupCommand:    &setup,
		WorkingSubdir:   &wd,
		Port:            &port,
		FixedPort:       &fixed,
		PortBand:        &band,
		PortEnv:         &portEnv,
		DependsOn:       &deps,
		ReadyHTTP:       &readyHTTP,
		ReadyTCP:        &readyTCP,
		NoActivate:      &noAct,
		AutoRestart:     &autoRestart,
		Autostart:       &autostart,
		ShutdownCommand: &shutCmd,
		ShutdownTimeout: &shutTimeout,
		Env:             &env,
		SecretRefs:      &secs,
	}
}

func stringSlicesEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func stringMapsEqual(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if bv, ok := b[k]; !ok || bv != v {
			return false
		}
	}
	return true
}

func compactPatchAgainstBaseline(patch ServiceSpecPatch, base ServiceSpec) ServiceSpecPatch {
	if patch.Disabled != nil && *patch.Disabled == base.Disabled {
		patch.Disabled = nil
	}
	if patch.Command != nil && *patch.Command == base.Command {
		patch.Command = nil
	}
	if patch.SetupCommand != nil && stringSlicesEqual(*patch.SetupCommand, base.SetupCommand) {
		patch.SetupCommand = nil
	}
	if patch.WorkingSubdir != nil && *patch.WorkingSubdir == base.WorkingSubdir {
		patch.WorkingSubdir = nil
	}
	if patch.Port != nil && *patch.Port == base.Port {
		patch.Port = nil
	}
	if patch.FixedPort != nil && *patch.FixedPort == base.FixedPort {
		patch.FixedPort = nil
	}
	if patch.PortBand != nil && *patch.PortBand == base.PortBand {
		patch.PortBand = nil
	}
	if patch.PortEnv != nil && *patch.PortEnv == base.PortEnv {
		patch.PortEnv = nil
	}
	if patch.DependsOn != nil && stringSlicesEqual(*patch.DependsOn, base.DependsOn) {
		patch.DependsOn = nil
	}
	if patch.ReadyHTTP != nil && *patch.ReadyHTTP == base.ReadyHTTP {
		patch.ReadyHTTP = nil
	}
	if patch.ReadyTCP != nil && *patch.ReadyTCP == base.ReadyTCP {
		patch.ReadyTCP = nil
	}
	if patch.NoActivate != nil && *patch.NoActivate == base.NoActivate {
		patch.NoActivate = nil
	}
	if patch.AutoRestart != nil && *patch.AutoRestart == base.AutoRestart {
		patch.AutoRestart = nil
	}
	if patch.Autostart != nil && *patch.Autostart == base.Autostart {
		patch.Autostart = nil
	}
	if patch.ShutdownCommand != nil && *patch.ShutdownCommand == base.ShutdownCommand {
		patch.ShutdownCommand = nil
	}
	if patch.ShutdownTimeout != nil && *patch.ShutdownTimeout == base.ShutdownTimeout {
		patch.ShutdownTimeout = nil
	}
	if patch.Env != nil && stringMapsEqual(*patch.Env, base.Env) {
		patch.Env = nil
	}
	if patch.SecretRefs != nil && stringMapsEqual(*patch.SecretRefs, base.SecretRefs) {
		patch.SecretRefs = nil
	}
	return patch
}

func listPatchOverrideFields(patch ServiceSpecPatch) []string {
	out := []string{}
	if patch.Disabled != nil {
		out = append(out, "disabled")
	}
	if patch.Command != nil {
		out = append(out, "command")
	}
	if patch.SetupCommand != nil {
		out = append(out, "setup_command")
	}
	if patch.WorkingSubdir != nil {
		out = append(out, "working_subdir")
	}
	if patch.Port != nil {
		out = append(out, "port")
	}
	if patch.FixedPort != nil {
		out = append(out, "fixed_port")
	}
	if patch.PortBand != nil {
		out = append(out, "port_band")
	}
	if patch.PortEnv != nil {
		out = append(out, "port_env")
	}
	if patch.DependsOn != nil {
		out = append(out, "depends_on")
	}
	if patch.ReadyHTTP != nil {
		out = append(out, "ready_http")
	}
	if patch.ReadyTCP != nil {
		out = append(out, "ready_tcp")
	}
	if patch.NoActivate != nil {
		out = append(out, "no_activate")
	}
	if patch.AutoRestart != nil {
		out = append(out, "auto_restart")
	}
	if patch.Autostart != nil {
		out = append(out, "autostart")
	}
	if patch.ShutdownCommand != nil {
		out = append(out, "shutdown_command")
	}
	if patch.ShutdownTimeout != nil {
		out = append(out, "shutdown_timeout")
	}
	if patch.Env != nil {
		out = append(out, "env")
	}
	if patch.SecretRefs != nil {
		out = append(out, "secret_refs")
	}
	return out
}

type managedServicePatchPayload struct {
	DataDir           string           `json:"data_dir,omitempty"`
	FilePath          string           `json:"file_path"`
	ProjectID         string           `json:"project_id"`
	ProjectName       string           `json:"project_name,omitempty"`
	ServiceName       string           `json:"service_name"`
	FileExistedBefore bool             `json:"file_existed_before"`
	ExistedBefore     bool             `json:"existed_before"`
	PatchedFields     []string         `json:"patched_fields,omitempty"`
	BeforeValues      ServiceSpecPatch `json:"before_values"`
	AfterValues       ServiceSpecPatch `json:"after_values"`
}

func init() {
	safety.RegisterReplayer("managed_service_patch", replayManagedServicePatch)
}

func replayManagedServicePatch(_ context.Context, raw json.RawMessage) error {
	var p managedServicePatchPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return err
	}
	if p.FilePath == "" || p.ServiceName == "" {
		return nil
	}

	curOverlay := managedProjectOverlay{
		Schema: 1,
		ID:     p.ProjectID,
		Name:   p.ProjectName,
	}
	curFileExists := false
	prevRaw, err := os.ReadFile(p.FilePath)
	if err == nil {
		curFileExists = true
		if uErr := toml.Unmarshal(prevRaw, &curOverlay); uErr != nil {
			return uErr
		}
		curOverlay.Schema = 1
		if curOverlay.ID == "" {
			curOverlay.ID = p.ProjectID
		}
		if curOverlay.Name == "" {
			curOverlay.Name = p.ProjectName
		}
	} else if !os.IsNotExist(err) {
		return err
	}

	var curPatch ServiceSpecPatch
	if curOverlay.Services != nil {
		curPatch = curOverlay.Services[p.ServiceName]
	}

	fields := collectPatchedFieldNames(p.PatchedFields, p.BeforeValues, p.AfterValues)
	for _, field := range fields {
		if !servicePatchFieldEqual(curPatch, p.AfterValues, field) {
			return safety.NewBlockedError("config_diverged", "配置文件已被后续操作修改，无法安全回滚旧快照")
		}
	}

	for _, field := range fields {
		setServicePatchField(&curPatch, p.BeforeValues, field)
	}

	if len(listPatchOverrideFields(curPatch)) == 0 {
		if curOverlay.Services != nil {
			delete(curOverlay.Services, p.ServiceName)
			if len(curOverlay.Services) == 0 {
				curOverlay.Services = nil
			}
		}
	} else {
		if curOverlay.Services == nil {
			curOverlay.Services = map[string]ServiceSpecPatch{}
		}
		curOverlay.Services[p.ServiceName] = curPatch
	}

	dataDir := strings.TrimSpace(p.DataDir)
	if dataDir == "" {
		dataDir = inferDataDirFromConfigPath(p.FilePath)
	}

	if !p.FileExistedBefore && isManagedProjectOverlayEmpty(curOverlay) {
		if dataDir != "" {
			if vErr := (&Store{dataDir: dataDir}).validateCandidateBytes(p.FilePath, nil); vErr != nil {
				return safety.NewBlockedError("config_diverged", fmt.Sprintf("回滚后叠加配置无效，已拦截回滚: %v", vErr))
			}
		}
		if curFileExists {
			if rmErr := os.Remove(p.FilePath); rmErr != nil && !os.IsNotExist(rmErr) {
				return rmErr
			}
		}
		return nil
	}

	encoded, err := toml.Marshal(curOverlay)
	if err != nil {
		return err
	}
	if diags := decodeProjectTOML(LayerManaged, p.FilePath, encoded, &ProjectFile{}); len(diags) > 0 {
		return safety.NewBlockedError("config_diverged", fmt.Sprintf("回滚后配置格式无效，已拦截回滚: %s", formatDiagnostics(diags)))
	}
	if dataDir != "" {
		if vErr := (&Store{dataDir: dataDir}).validateCandidateBytes(p.FilePath, encoded); vErr != nil {
			return safety.NewBlockedError("config_diverged", fmt.Sprintf("回滚后叠加配置无效，已拦截回滚: %v", vErr))
		}
	}
	return safety.WriteFileAtomic(p.FilePath, encoded, 0o600)
}

func isManagedProjectOverlayEmpty(o managedProjectOverlay) bool {
	return o.RemoteURL == "" &&
		o.LocalPath == "" &&
		o.Kind == "" &&
		o.Logo == nil &&
		o.LogoDeclined == nil &&
		o.Starred == nil &&
		o.Archived == nil &&
		len(o.ToolVersions) == 0 &&
		len(o.Services) == 0 &&
		o.Gate == nil &&
		o.Worktree == nil
}

func collectPatchedFieldNames(explicit []string, before, after ServiceSpecPatch) []string {
	seen := map[string]bool{}
	var out []string
	add := func(list []string) {
		for _, f := range list {
			if !seen[f] {
				seen[f] = true
				out = append(out, f)
			}
		}
	}
	add(explicit)
	add(listPatchOverrideFields(before))
	add(listPatchOverrideFields(after))
	return out
}

func cloneBoolPtr(in *bool) *bool {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

func cloneIntPtr(in *int) *int {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

func cloneStringPtr(in *string) *string {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

func extractServicePatchFields(src ServiceSpecPatch, fields []string) ServiceSpecPatch {
	var out ServiceSpecPatch
	for _, f := range fields {
		setServicePatchField(&out, src, f)
	}
	return out
}

func setServicePatchField(dst *ServiceSpecPatch, src ServiceSpecPatch, field string) {
	switch field {
	case "disabled":
		dst.Disabled = cloneBoolPtr(src.Disabled)
	case "command":
		dst.Command = cloneStringPtr(src.Command)
	case "setup_command":
		dst.SetupCommand = cloneStringSlicePtr(src.SetupCommand)
	case "working_subdir":
		dst.WorkingSubdir = cloneStringPtr(src.WorkingSubdir)
	case "port":
		dst.Port = cloneIntPtr(src.Port)
	case "fixed_port":
		dst.FixedPort = cloneBoolPtr(src.FixedPort)
	case "port_band":
		dst.PortBand = cloneStringPtr(src.PortBand)
	case "port_env":
		dst.PortEnv = cloneStringPtr(src.PortEnv)
	case "depends_on":
		dst.DependsOn = cloneStringSlicePtr(src.DependsOn)
	case "ready_http":
		dst.ReadyHTTP = cloneStringPtr(src.ReadyHTTP)
	case "ready_tcp":
		dst.ReadyTCP = cloneBoolPtr(src.ReadyTCP)
	case "no_activate":
		dst.NoActivate = cloneBoolPtr(src.NoActivate)
	case "auto_restart":
		dst.AutoRestart = cloneBoolPtr(src.AutoRestart)
	case "autostart":
		dst.Autostart = cloneBoolPtr(src.Autostart)
	case "shutdown_command":
		dst.ShutdownCommand = cloneStringPtr(src.ShutdownCommand)
	case "shutdown_timeout":
		dst.ShutdownTimeout = cloneIntPtr(src.ShutdownTimeout)
	case "env":
		dst.Env = cloneStringMapPtr(src.Env)
	case "secret_refs":
		dst.SecretRefs = cloneStringMapPtr(src.SecretRefs)
	}
}

func servicePatchFieldEqual(a, b ServiceSpecPatch, field string) bool {
	switch field {
	case "disabled":
		return (a.Disabled == nil && b.Disabled == nil) || (a.Disabled != nil && b.Disabled != nil && *a.Disabled == *b.Disabled)
	case "command":
		return (a.Command == nil && b.Command == nil) || (a.Command != nil && b.Command != nil && *a.Command == *b.Command)
	case "setup_command":
		return (a.SetupCommand == nil && b.SetupCommand == nil) || (a.SetupCommand != nil && b.SetupCommand != nil && stringSlicesEqual(*a.SetupCommand, *b.SetupCommand))
	case "working_subdir":
		return (a.WorkingSubdir == nil && b.WorkingSubdir == nil) || (a.WorkingSubdir != nil && b.WorkingSubdir != nil && *a.WorkingSubdir == *b.WorkingSubdir)
	case "port":
		return (a.Port == nil && b.Port == nil) || (a.Port != nil && b.Port != nil && *a.Port == *b.Port)
	case "fixed_port":
		return (a.FixedPort == nil && b.FixedPort == nil) || (a.FixedPort != nil && b.FixedPort != nil && *a.FixedPort == *b.FixedPort)
	case "port_band":
		return (a.PortBand == nil && b.PortBand == nil) || (a.PortBand != nil && b.PortBand != nil && *a.PortBand == *b.PortBand)
	case "port_env":
		return (a.PortEnv == nil && b.PortEnv == nil) || (a.PortEnv != nil && b.PortEnv != nil && *a.PortEnv == *b.PortEnv)
	case "depends_on":
		return (a.DependsOn == nil && b.DependsOn == nil) || (a.DependsOn != nil && b.DependsOn != nil && stringSlicesEqual(*a.DependsOn, *b.DependsOn))
	case "ready_http":
		return (a.ReadyHTTP == nil && b.ReadyHTTP == nil) || (a.ReadyHTTP != nil && b.ReadyHTTP != nil && *a.ReadyHTTP == *b.ReadyHTTP)
	case "ready_tcp":
		return (a.ReadyTCP == nil && b.ReadyTCP == nil) || (a.ReadyTCP != nil && b.ReadyTCP != nil && *a.ReadyTCP == *b.ReadyTCP)
	case "no_activate":
		return (a.NoActivate == nil && b.NoActivate == nil) || (a.NoActivate != nil && b.NoActivate != nil && *a.NoActivate == *b.NoActivate)
	case "auto_restart":
		return (a.AutoRestart == nil && b.AutoRestart == nil) || (a.AutoRestart != nil && b.AutoRestart != nil && *a.AutoRestart == *b.AutoRestart)
	case "autostart":
		return (a.Autostart == nil && b.Autostart == nil) || (a.Autostart != nil && b.Autostart != nil && *a.Autostart == *b.Autostart)
	case "shutdown_command":
		return (a.ShutdownCommand == nil && b.ShutdownCommand == nil) || (a.ShutdownCommand != nil && b.ShutdownCommand != nil && *a.ShutdownCommand == *b.ShutdownCommand)
	case "shutdown_timeout":
		return (a.ShutdownTimeout == nil && b.ShutdownTimeout == nil) || (a.ShutdownTimeout != nil && b.ShutdownTimeout != nil && *a.ShutdownTimeout == *b.ShutdownTimeout)
	case "env":
		return (a.Env == nil && b.Env == nil) || (a.Env != nil && b.Env != nil && stringMapsEqual(*a.Env, *b.Env))
	case "secret_refs":
		return (a.SecretRefs == nil && b.SecretRefs == nil) || (a.SecretRefs != nil && b.SecretRefs != nil && stringMapsEqual(*a.SecretRefs, *b.SecretRefs))
	default:
		return true
	}
}
