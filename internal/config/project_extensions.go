package config

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"berth/internal/safety"
	"berth/internal/telemetry"
	"github.com/fsnotify/fsnotify"
	"github.com/pelletier/go-toml/v2"
)

type ExtensionSource struct {
	Layer LayerName `json:"layer"`
	File  string    `json:"file"`
}

type ActionParameter struct {
	Choices []string `toml:"choices" json:"choices"`
	Default string   `toml:"default,omitempty" json:"default,omitempty"`
}

type ActionStep struct {
	ID               string   `toml:"id" json:"id"`
	Title            string   `toml:"title" json:"title"`
	Kind             string   `toml:"kind,omitempty" json:"kind,omitempty"` // gate | command | verify | ssh_upload | ssh_docker_load | ssh_exec | ssh_verify
	Program          string   `toml:"program,omitempty" json:"program,omitempty"`
	Args             []string `toml:"args,omitempty" json:"args,omitempty"`
	WorkingSubdir    string   `toml:"working_subdir,omitempty" json:"working_subdir,omitempty"`
	SkipIfUnchanged  bool     `toml:"skip_if_unchanged,omitempty" json:"skip_if_unchanged,omitempty"`
	Host             string   `toml:"host,omitempty" json:"host,omitempty"`
	LocalPath        string   `toml:"local_path,omitempty" json:"local_path,omitempty"`
	RemotePath       string   `toml:"remote_path,omitempty" json:"remote_path,omitempty"`
	KeepPrevious     bool     `toml:"keep_previous,omitempty" json:"keep_previous,omitempty"`
	Image            string   `toml:"image,omitempty" json:"image,omitempty"`
	Command          string   `toml:"command,omitempty" json:"command,omitempty"`
	RollbackPrevPath string   `toml:"rollback_prev_path,omitempty" json:"rollback_prev_path,omitempty"`
	RollbackCommand  string   `toml:"rollback_command,omitempty" json:"rollback_command,omitempty"`
}

func (st ActionStep) IsRemoteSSH() bool {
	switch st.Kind {
	case "ssh_upload", "ssh_docker_load", "ssh_exec", "ssh_verify":
		return true
	default:
		return false
	}
}

type ProjectAction struct {
	Schema         int                        `toml:"schema" json:"schema"`
	Title          string                     `toml:"title" json:"title"`
	Category       string                     `toml:"category" json:"category"`
	Program        string                     `toml:"program,omitempty" json:"program,omitempty"`
	Args           []string                   `toml:"args,omitempty" json:"args,omitempty"`
	Steps          []ActionStep               `toml:"steps,omitempty" json:"steps,omitempty"`
	Gates          []string                   `toml:"gates,omitempty" json:"gates,omitempty"`
	WorkingSubdir  string                     `toml:"working_subdir,omitempty" json:"working_subdir,omitempty"`
	Parameters     map[string]ActionParameter `toml:"parameters,omitempty" json:"parameters,omitempty"`
	PreviewArgs    []string                   `toml:"preview_args,omitempty" json:"preview_args,omitempty"`
	ResultPrefix   string                     `toml:"result_prefix,omitempty" json:"result_prefix,omitempty"`
	ProgressPrefix string                     `toml:"progress_prefix,omitempty" json:"progress_prefix,omitempty"`
	TimeoutSeconds int                        `toml:"timeout_seconds,omitempty" json:"timeout_seconds,omitempty"`
	Source         ExtensionSource            `toml:"-" json:"source"`
}

type AttributionRule struct {
	ID       string          `toml:"id" json:"id"`
	Kind     string          `toml:"kind" json:"kind"`
	Path     string          `toml:"path" json:"path"`
	Argument string          `toml:"argument,omitempty" json:"argument,omitempty"`
	Label    string          `toml:"label" json:"label"`
	Disabled bool            `toml:"disabled,omitempty" json:"disabled,omitempty"`
	Source   ExtensionSource `toml:"-" json:"source"`
}

type BackupSource struct {
	ID     string          `toml:"id" json:"id"`
	Path   string          `toml:"path" json:"path"`
	Label  string          `toml:"label" json:"label"`
	Source ExtensionSource `toml:"-" json:"source"`
}

type ProjectExtensions struct {
	Actions       map[string]ProjectAction   `json:"actions"`
	Attribution   map[string]AttributionRule `json:"attribution"`
	BackupSources map[string]BackupSource    `json:"backup_sources"`
}

type extensionLayer struct {
	layer LayerName
	dir   string
}

func projectExtensionLayers(dataDir string) []extensionLayer {
	return []extensionLayer{
		{LayerProject, filepath.Join(dataDir, "projects")},
		{LayerManaged, filepath.Join(dataDir, "managed", "projects")},
		{LayerLocal, filepath.Join(dataDir, "local", "projects")},
	}
}

var extensionID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$`)
var projectIDPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
var argumentVariable = regexp.MustCompile(`^\{\{([a-zA-Z0-9_-]+)\}\}$`)

func IsValidProjectID(id string) bool {
	return projectIDPattern.MatchString(id) && !strings.Contains(id, "..")
}

func ValidActionCategory(category string) bool {
	switch category {
	case "release", "git", "remote", "backup", "build", "service", "config", "diagnostic":
		return true
	}
	return false
}

func (a ProjectAction) Validate() error {
	if a.Schema != 1 || strings.TrimSpace(a.Title) == "" || !ValidActionCategory(a.Category) {
		return fmt.Errorf("动作需要 schema = 1、名称和有效类型")
	}
	if strings.TrimSpace(a.Program) == "" && len(a.Steps) == 0 {
		return fmt.Errorf("动作必须声明 program 或多步 steps 清单")
	}
	if a.WorkingSubdir != "" && !filepath.IsLocal(a.WorkingSubdir) {
		return fmt.Errorf("工作目录必须位于工作树内")
	}
	if a.TimeoutSeconds < 0 || a.TimeoutSeconds > 21600 {
		return fmt.Errorf("超时必须在 0 到 21600 秒之间")
	}
	if strings.ContainsAny(a.ResultPrefix+a.ProgressPrefix, "\r\n") {
		return fmt.Errorf("结果和进度前缀必须在一行内")
	}
	if a.Category == "release" && len(a.Steps) == 0 && (len(a.PreviewArgs) == 0 || a.ResultPrefix == "") {
		return fmt.Errorf("发布动作需要多步 steps 清单，或同时配置预检参数与结构化结果前缀")
	}
	seenSteps := map[string]bool{}
	var templateStrings []string
	for _, st := range a.Steps {
		if !extensionID.MatchString(st.ID) || seenSteps[st.ID] || strings.TrimSpace(st.Title) == "" {
			return fmt.Errorf("流水线步骤 %q 需要唯一 ID 与标题", st.ID)
		}
		if st.IsRemoteSSH() {
			if strings.TrimSpace(st.Host) == "" {
				return fmt.Errorf("远程流水线步骤 %q 必须声明目标 host（主机 ID 或参数占位符）", st.ID)
			}
			switch st.Kind {
			case "ssh_upload":
				lp := strings.TrimSpace(st.LocalPath)
				if lp == "" || filepath.IsAbs(lp) || !filepath.IsLocal(filepath.FromSlash(lp)) {
					return fmt.Errorf("远程上传步骤 %q 的 local_path 必须为工作树内相对路径", st.ID)
				}
				if strings.TrimSpace(st.RemotePath) == "" {
					return fmt.Errorf("远程上传步骤 %q 必须声明 remote_path", st.ID)
				}
			case "ssh_docker_load":
				if strings.TrimSpace(st.Image) == "" {
					return fmt.Errorf("远程镜像推送步骤 %q 必须声明本机 image 名称", st.ID)
				}
			case "ssh_exec", "ssh_verify":
				if strings.TrimSpace(st.Command) == "" {
					return fmt.Errorf("远程执行/核验步骤 %q 必须声明 command", st.ID)
				}
			}
			templateStrings = append(templateStrings, st.Host, st.LocalPath, st.RemotePath, st.Image, st.Command, st.RollbackPrevPath, st.RollbackCommand)
		} else {
			if strings.TrimSpace(st.Program) == "" {
				return fmt.Errorf("流水线步骤 %q 需要可执行程序 program（或使用 ssh_* 远程步骤类型）", st.ID)
			}
			if st.WorkingSubdir != "" && !filepath.IsLocal(st.WorkingSubdir) {
				return fmt.Errorf("流水线步骤 %q 工作目录超出工作树", st.ID)
			}
		}
		seenSteps[st.ID] = true
	}
	for name, parameter := range a.Parameters {
		if !extensionID.MatchString(name) || len(parameter.Choices) == 0 || (parameter.Default != "" && !containsChoice(parameter.Choices, parameter.Default)) {
			return fmt.Errorf("动作参数 %q 需要有效选项与默认值", name)
		}
		if containsChoice(parameter.Choices, "") {
			return fmt.Errorf("动作参数 %q 包含空选项", name)
		}
	}
	inlineVarRe := regexp.MustCompile(`\{\{([a-zA-Z0-9_-]+)\}\}`)
	for _, tplStr := range templateStrings {
		for _, m := range inlineVarRe.FindAllStringSubmatch(tplStr, -1) {
			if len(m) != 2 || len(a.Parameters[m[1]].Choices) == 0 {
				return fmt.Errorf("远程步骤参数占位符必须是声明过的有效参数 {{%s}}", m[1])
			}
		}
	}
	argSets := [][]string{a.Args, a.PreviewArgs}
	for _, st := range a.Steps {
		argSets = append(argSets, st.Args)
	}
	for _, arguments := range argSets {
		for _, arg := range arguments {
			if !strings.Contains(arg, "{{") {
				continue
			}
			match := argumentVariable.FindStringSubmatch(arg)
			if len(match) != 2 || len(a.Parameters[match[1]].Choices) == 0 {
				return fmt.Errorf("参数占位符必须是声明过的完整参数 %q", arg)
			}
		}
	}
	return nil
}

func containsChoice(choices []string, value string) bool {
	for _, choice := range choices {
		if choice == value {
			return true
		}
	}
	return false
}

func (a ProjectAction) Arguments(values map[string]string, preview bool) ([]string, error) {
	for key := range values {
		if _, ok := a.Parameters[key]; !ok {
			return nil, fmt.Errorf("未知参数 %s", key)
		}
	}
	args := append([]string{}, a.Args...)
	if preview {
		args = append(args, a.PreviewArgs...)
	}
	for i, arg := range args {
		match := argumentVariable.FindStringSubmatch(arg)
		if len(match) == 0 {
			continue
		}
		parameter := a.Parameters[match[1]]
		value := values[match[1]]
		if value == "" {
			value = parameter.Default
		}
		if !containsChoice(parameter.Choices, value) {
			return nil, fmt.Errorf("参数 %s 缺失或超出允许范围", match[1])
		}
		args[i] = value
	}
	return args, nil
}

func newProjectExtensions() ProjectExtensions {
	return ProjectExtensions{map[string]ProjectAction{}, map[string]AttributionRule{}, map[string]BackupSource{}}
}

func (s *Store) ProjectExtensions(id string) (ProjectExtensions, error) {
	snap, _ := s.Snapshot()
	if _, ok := snap.Projects[id]; !ok {
		return ProjectExtensions{}, safety.NewInvalidError("项目未登记")
	}
	if v, ok := snap.ProjectExtensions[id]; ok {
		return v, nil
	}
	return newProjectExtensions(), nil
}

// ProjectExtensionsForDir 只读查询项目扩展；当项目未登记时按给定本地目录合成扩展结果而不报错或写盘。
func (s *Store) ProjectExtensionsForDir(id, dir string) (ProjectExtensions, error) {
	snap, _ := s.Snapshot()
	if snap != nil {
		if _, ok := snap.Projects[id]; ok {
			if v, exists := snap.ProjectExtensions[id]; exists {
				return v, nil
			}
			return newProjectExtensions(), nil
		}
	}
	out := newProjectExtensions()
	if !IsValidProjectID(id) {
		return out, nil
	}
	readDirInto := func(layer LayerName, baseDir string) {
		read := func(file, key, kind string) {
			raw, err := os.ReadFile(file)
			if err != nil {
				return
			}
			_ = addExtension(out, ExtensionSource{Layer: layer, File: file}, key, kind, raw)
		}
		for _, file := range listTopTOMLFiles(filepath.Join(baseDir, "actions")) {
			key := strings.TrimSuffix(filepath.Base(file), filepath.Ext(file))
			if extensionID.MatchString(key) {
				read(file, key, "action")
			}
		}
		read(filepath.Join(baseDir, "attribution.toml"), "", "attribution")
		read(filepath.Join(baseDir, "backup-sources.toml"), "", "backups")
	}
	if strings.TrimSpace(dir) != "" {
		repoBerthDir := filepath.Join(dir, ".berth")
		if st, err := os.Stat(repoBerthDir); err == nil && st.IsDir() {
			readDirInto(LayerRepo, repoBerthDir)
		}
	}
	for _, layer := range projectExtensionLayers(s.dataDir) {
		readDirInto(layer.layer, filepath.Join(layer.dir, id))
	}
	return out, nil
}

func extensionPath(kind, id string) (string, error) {
	switch kind {
	case "action":
		if extensionID.MatchString(id) {
			return filepath.Join("actions", id+".toml"), nil
		}
	case "attribution":
		return "attribution.toml", nil
	case "backups":
		return "backup-sources.toml", nil
	}
	return "", safety.NewInvalidError("无效的配置类型或动作 ID")
}

func (s *Store) ReadProjectExtension(project, kind, id string) (string, error) {
	if !IsValidProjectID(project) {
		return "", safety.NewInvalidError("无效项目 ID")
	}
	path, err := extensionPath(kind, id)
	if err != nil {
		return "", err
	}
	layers := projectExtensionLayers(s.dataDir)
	for i := len(layers) - 1; i >= 0; i-- {
		content, err := os.ReadFile(filepath.Join(layers[i].dir, project, path))
		if err == nil {
			return string(content), nil
		}
		if !os.IsNotExist(err) {
			return "", err
		}
	}
	return "", nil
}

func (s *Store) PreviewAttribution(project string, raw []byte) (map[string]AttributionRule, error) {
	if _, err := s.ProjectExtensions(project); err != nil {
		return nil, err
	}
	value := newProjectExtensions()
	for _, layer := range projectExtensionLayers(s.dataDir) {
		file := filepath.Join(layer.dir, project, "attribution.toml")
		content := raw
		if layer.layer != LayerManaged {
			var err error
			content, err = os.ReadFile(file)
			if os.IsNotExist(err) {
				continue
			}
			if err != nil {
				return nil, err
			}
		}
		diagnostics := addExtension(value, ExtensionSource{Layer: layer.layer, File: file}, "", "attribution", content)
		if len(diagnostics) > 0 {
			return nil, safety.NewInvalidError(formatDiagnostics(diagnostics))
		}
	}
	return value.Attribution, nil
}

func (s *Store) ImportProjectExtension(ctx context.Context, project, kind, id string, raw []byte, validateOnly bool, token safety.ConfirmToken) (string, error) {
	ctx, span := s.tel.StartFlow(ctx, "校验与导入项目扩展")
	var resultErr error
	defer func() { telemetry.EndSpan(span, resultErr) }()
	path, err := extensionPath(kind, id)
	if err != nil {
		resultErr = err
		return "", err
	}
	if !IsValidProjectID(project) {
		resultErr = safety.NewInvalidError("无效项目 ID")
		return "", resultErr
	}
	if !validateOnly {
		if _, err = s.ProjectExtensions(project); err != nil {
			resultErr = err
			return "", err
		}
	}
	dst := filepath.Join(s.dataDir, "managed", "projects", project, path)
	source := ExtensionSource{LayerManaged, dst}
	if diagnostics := addExtension(newProjectExtensions(), source, id, kind, raw); len(diagnostics) > 0 {
		resultErr = safety.NewInvalidError(formatDiagnostics(diagnostics))
		return "", resultErr
	}
	if validateOnly {
		return dst, nil
	}
	if err = safety.RequireConfirmed(token, "导入项目扩展"); err != nil {
		resultErr = err
		return "", err
	}
	lock, err := safety.AcquireLock(s.dataDir)
	if err != nil {
		resultErr = err
		return "", err
	}
	defer lock.Release()
	steps := buildFileWriteSteps("config_file", dst, raw)
	steps[0].RollbackOnApplyErr = true
	apply := steps[0].Apply
	steps[0].Apply = func(ctx context.Context) error {
		if err := apply(ctx); err != nil {
			return err
		}
		_, _, err := s.Reload(ctx)
		return err
	}
	_, resultErr = safety.RunJournaledLocked(ctx, s.dataDir, "导入项目扩展", telemetry.TraceIDFromContext(ctx), steps)
	if resultErr != nil {
		_, _, _ = s.Reload(ctx)
	}
	return dst, resultErr
}

func addExtension(out ProjectExtensions, source ExtensionSource, id, kind string, raw []byte) []ConfigDiagnostic {
	decoder := toml.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	diagnostic := func(err error) []ConfigDiagnostic { return extractTOMLDiagnostics(source.Layer, source.File, err) }
	switch kind {
	case "action":
		var action ProjectAction
		if err := decoder.Decode(&action); err != nil {
			return diagnostic(err)
		}
		if err := action.Validate(); err != nil {
			return diagnostic(err)
		}
		action.Source = source
		out.Actions[id] = action
	case "attribution":
		var file struct {
			Schema int
			Rules  []AttributionRule
		}
		if err := decoder.Decode(&file); err != nil {
			return diagnostic(err)
		}
		if file.Schema != 1 {
			return diagnostic(fmt.Errorf("需要 schema = 1"))
		}
		seen := map[string]bool{}
		for _, rule := range file.Rules {
			if !extensionID.MatchString(rule.ID) || seen[rule.ID] || (!rule.Disabled && (rule.Path == "" || rule.Label == "" || (rule.Kind != "process" && rule.Kind != "directory" && rule.Kind != "tool"))) {
				return diagnostic(fmt.Errorf("无效或重复的归属规则 %q", rule.ID))
			}
			seen[rule.ID] = true
			rule.Source = source
			out.Attribution[rule.ID] = rule
		}
	case "backups":
		var file struct {
			Schema  int
			Sources []BackupSource
		}
		if err := decoder.Decode(&file); err != nil {
			return diagnostic(err)
		}
		if file.Schema != 1 {
			return diagnostic(fmt.Errorf("需要 schema = 1"))
		}
		seen := map[string]bool{}
		for _, backup := range file.Sources {
			if !extensionID.MatchString(backup.ID) || seen[backup.ID] || backup.Path == "" || backup.Label == "" {
				return diagnostic(fmt.Errorf("无效或重复的备份来源 %q", backup.ID))
			}
			seen[backup.ID] = true
			backup.Source = source
			out.BackupSources[backup.ID] = backup
		}
	}
	return nil
}

func loadProjectExtensions(dataDir string, projects map[string]ResolvedProject, diagnostics *[]ConfigDiagnostic) map[string]ProjectExtensions {
	out := map[string]ProjectExtensions{}
	readDirInto := func(id string, layer LayerName, dir string) {
		v, ok := out[id]
		if !ok {
			v = newProjectExtensions()
		}
		read := func(file, key, kind string) {
			raw, err := os.ReadFile(file)
			if os.IsNotExist(err) {
				return
			}
			source := ExtensionSource{layer, file}
			if err != nil {
				*diagnostics = append(*diagnostics, ConfigDiagnostic{Layer: layer, File: file, Line: 1, Message: err.Error()})
				return
			}
			*diagnostics = append(*diagnostics, addExtension(v, source, key, kind, raw)...)
		}
		for _, file := range listTopTOMLFiles(filepath.Join(dir, "actions")) {
			key := strings.TrimSuffix(filepath.Base(file), filepath.Ext(file))
			if extensionID.MatchString(key) {
				read(file, key, "action")
			} else {
				*diagnostics = append(*diagnostics, ConfigDiagnostic{Layer: layer, File: file, Line: 1, Message: "无效动作文件名"})
			}
		}
		read(filepath.Join(dir, "attribution.toml"), "", "attribution")
		read(filepath.Join(dir, "backup-sources.toml"), "", "backups")
		out[id] = v
	}

	// 1. 先加载仓库内 .berth/ 声明（随代码演进，优先级低于本机各覆盖层）
	for id, rp := range projects {
		if !IsValidProjectID(id) || strings.TrimSpace(rp.Project.LocalPath) == "" {
			continue
		}
		repoBerthDir := filepath.Join(rp.Project.LocalPath, ".berth")
		if st, err := os.Stat(repoBerthDir); err == nil && st.IsDir() {
			readDirInto(id, LayerRepo, repoBerthDir)
		}
	}

	// 2. 再按 projects -> managed/projects -> local/projects 依次叠加
	for _, layer := range projectExtensionLayers(dataDir) {
		for id := range projects {
			if !IsValidProjectID(id) {
				continue
			}
			readDirInto(id, layer.layer, filepath.Join(layer.dir, id))
		}
	}
	return out
}

func watchProjectExtensions(w *fsnotify.Watcher, root string) {
	entries, _ := os.ReadDir(root)
	for _, entry := range entries {
		if !entry.IsDir() || !extensionID.MatchString(entry.Name()) {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		_ = w.Add(dir)
		_ = w.Add(filepath.Join(dir, "actions"))
	}
}

func (s *Store) projectExtensionEvent(w *fsnotify.Watcher, event fsnotify.Event) bool {
	if !event.Has(fsnotify.Create) && !event.Has(fsnotify.Remove) && !event.Has(fsnotify.Rename) {
		return false
	}
	for _, layer := range projectExtensionLayers(s.dataDir) {
		parent := filepath.Dir(event.Name)
		if parent == layer.dir || (filepath.Dir(parent) == layer.dir && filepath.Base(event.Name) == "actions") {
			watchProjectExtensions(w, layer.dir)
			return true
		}
	}
	return false
}
