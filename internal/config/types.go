package config

import (
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"

	"berth/internal/monitor"
)

type LayerName string

const (
	LayerBuiltin LayerName = "builtin"
	LayerSync    LayerName = "sync"
	LayerUser    LayerName = "user"
	LayerRepo    LayerName = "repo"
	LayerProject LayerName = "project"
	LayerManaged LayerName = "managed"
	LayerLocal   LayerName = "local"
)

type WorkspaceConfig struct {
	ScanRootsWindows           []string `toml:"scan_roots_windows,omitempty" json:"scan_roots_windows,omitempty"`
	ScanRootsDarwin            []string `toml:"scan_roots_darwin,omitempty" json:"scan_roots_darwin,omitempty"`
	HotRootWindows             string   `toml:"hot_root_windows,omitempty" json:"hot_root_windows,omitempty"`
	HotRootDarwin              string   `toml:"hot_root_darwin,omitempty" json:"hot_root_darwin,omitempty"`
	RuntimeRelocateRootWindows string   `toml:"runtime_relocate_root_windows,omitempty" json:"runtime_relocate_root_windows,omitempty"`
	MinFreeGB                  *float64 `toml:"min_free_gb,omitempty" json:"min_free_gb,omitempty"`
	MaxTargetGB                *float64 `toml:"max_target_gb,omitempty" json:"max_target_gb,omitempty"`
	GraceSeconds               *int     `toml:"grace_seconds,omitempty" json:"grace_seconds,omitempty"`
	TaskRoot                   string   `toml:"task_root,omitempty" json:"task_root,omitempty"`
}

type PortBand struct {
	ID    string `toml:"id" json:"id"`
	Label string `toml:"label" json:"label"`
	Start int    `toml:"start" json:"start"`
	End   int    `toml:"end" json:"end"`
}

type DetectorRule struct {
	ID      string   `toml:"id" json:"id"`
	Label   string   `toml:"label" json:"label"`
	Markers []string `toml:"markers" json:"markers"`
	Kind    string   `toml:"kind" json:"kind"`
}

type CacheItemRule struct {
	ID            string   `toml:"id" json:"id"`
	Label         string   `toml:"label" json:"label"`
	Platforms     []string `toml:"platforms" json:"platforms"`
	EnvVars       []string `toml:"env_vars" json:"env_vars"`
	PnpmRCKey     string   `toml:"pnpm_rc_key,omitempty" json:"pnpm_rc_key,omitempty"`
	DefaultSubdir string   `toml:"default_subdir" json:"default_subdir"`
	CleanTool     string   `toml:"clean_tool,omitempty" json:"clean_tool,omitempty"`
	Note          string   `toml:"note,omitempty" json:"note,omitempty"`
}

type CleanRule struct {
	ID           string   `toml:"id" json:"id"`
	Label        string   `toml:"label" json:"label"`
	Markers      []string `toml:"markers" json:"markers"`
	ArtifactDirs []string `toml:"artifact_dirs" json:"artifact_dirs"`
}

type ProcessPolicy struct {
	DevNames        []string `toml:"dev_names,omitempty" json:"dev_names,omitempty"`
	ProtectedNames  []string `toml:"protected_names,omitempty" json:"protected_names,omitempty"`
	IgnoredPatterns []string `toml:"ignored_patterns,omitempty" json:"ignored_patterns,omitempty"`
}

type OpenerSpec struct {
	ID           string              `toml:"id" json:"id"`
	Label        string              `toml:"label" json:"label"`
	Kind         string              `toml:"kind" json:"kind"` // editor | terminal | ssh | database | browser
	Platforms    []string            `toml:"platforms,omitempty" json:"platforms,omitempty"`
	Candidates   map[string][]string `toml:"candidates,omitempty" json:"candidates,omitempty"`
	ArgsTemplate []string            `toml:"args_template,omitempty" json:"args_template,omitempty"`
}

type OpenersPreference struct {
	Defaults         map[string]string            `toml:"defaults,omitempty" json:"defaults,omitempty"`
	ProjectOverrides map[string]map[string]string `toml:"project_overrides,omitempty" json:"project_overrides,omitempty"`
}

type RemoteRecipeParam struct {
	Choices []string `toml:"choices" json:"choices"`
	Default string   `toml:"default,omitempty" json:"default,omitempty"`
}

type RemoteRecipeSpec struct {
	ID              string                       `toml:"id" json:"id"`
	Title           string                       `toml:"title" json:"title"`
	Summary         string                       `toml:"summary,omitempty" json:"summary,omitempty"`
	Capabilities    []string                     `toml:"capabilities,omitempty" json:"capabilities,omitempty"`
	Parameters      map[string]RemoteRecipeParam `toml:"parameters,omitempty" json:"parameters,omitempty"`
	Command         string                       `toml:"command" json:"command"`
	RollbackCommand string                       `toml:"rollback_command,omitempty" json:"rollback_command,omitempty"`
	BackupPaths     []string                     `toml:"backup_paths,omitempty" json:"backup_paths,omitempty"`
}

type ActivityPolicySpec struct {
	PopupByKind          map[string]string `toml:"popup_by_kind,omitempty" json:"popup_by_kind,omitempty"`
	CloseBehavior        string            `toml:"close_behavior,omitempty" json:"close_behavior,omitempty"`
	PinToolWindows       *bool             `toml:"pin_tool_windows,omitempty" json:"pin_tool_windows,omitempty"`
	RememberGeometry     *bool             `toml:"remember_geometry,omitempty" json:"remember_geometry,omitempty"`
	MiddleClickNewWindow *bool             `toml:"middle_click_new_window,omitempty" json:"middle_click_new_window,omitempty"`
}

type WorktreePolicySpec struct {
	Enabled         *bool    `toml:"enabled,omitempty" json:"enabled,omitempty"`
	RootDir         string   `toml:"root_dir,omitempty" json:"root_dir,omitempty"`
	CopyFiles       []string `toml:"copy_files,omitempty" json:"copy_files,omitempty"`
	LinkFiles       []string `toml:"link_files,omitempty" json:"link_files,omitempty"`
	PortStride      *int     `toml:"port_stride,omitempty" json:"port_stride,omitempty"`
	DetectUnmanaged *bool    `toml:"detect_unmanaged,omitempty" json:"detect_unmanaged,omitempty"`
}

type GitHubPolicySpec struct {
	DefaultCloneRoot string `toml:"default_clone_root,omitempty" json:"default_clone_root,omitempty"`
	StaleDays        *int   `toml:"stale_days,omitempty" json:"stale_days,omitempty"`
}

type ProjectWorktreeSpec struct {
	RootDir    string                  `toml:"root_dir,omitempty" json:"root_dir,omitempty"`
	CopyFiles  []string                `toml:"copy_files,omitempty" json:"copy_files,omitempty"`
	LinkFiles  []string                `toml:"link_files,omitempty" json:"link_files,omitempty"`
	SharedDirs []string                `toml:"shared_dirs,omitempty" json:"shared_dirs,omitempty"`
	Lockfiles  []string                `toml:"lockfiles,omitempty" json:"lockfiles,omitempty"`
	Env        map[string]string       `toml:"env,omitempty" json:"env,omitempty"`
	PostCreate []string                `toml:"post_create,omitempty" json:"post_create,omitempty"`
	PreRemove  []string                `toml:"pre_remove,omitempty" json:"pre_remove,omitempty"`
	PortStride int                     `toml:"port_stride,omitempty" json:"port_stride,omitempty"`
	StateForks []WorktreeStateForkSpec `toml:"state_forks,omitempty" json:"state_forks,omitempty"`
}

type WorktreeStateForkSpec struct {
	Kind        string `toml:"kind" json:"kind"`
	SourcePath  string `toml:"source_path,omitempty" json:"source_path,omitempty"`
	DestRelPath string `toml:"dest_rel_path,omitempty" json:"dest_rel_path,omitempty"`
	BaseDB      string `toml:"base_db,omitempty" json:"base_db,omitempty"`
	TargetDB    string `toml:"target_db,omitempty" json:"target_db,omitempty"`
	EnvVarName  string `toml:"env_var_name,omitempty" json:"env_var_name,omitempty"`
}

type SoftwareStopRule struct {
	ID             string   `toml:"id" json:"id"`
	Label          string   `toml:"label" json:"label"`
	Platforms      []string `toml:"platforms" json:"platforms"`
	Action         string   `toml:"action" json:"action"`
	Names          []string `toml:"names" json:"names"`
	DefaultChecked bool     `toml:"default_checked" json:"default_checked"`
}

type AgentCommandSpec struct {
	ID             string   `toml:"id" json:"id"`
	Label          string   `toml:"label" json:"label"`
	Executable     string   `toml:"executable" json:"executable"`
	Args           []string `toml:"args" json:"args"`
	PromptTemplate string   `toml:"prompt_template" json:"prompt_template"`
}

type RulesFile struct {
	AgentPresets      []AgentPresetSpec   `toml:"agent_presets,omitempty" json:"agent_presets,omitempty"`
	ProcessCategories ProcessCategories   `toml:"process_categories,omitempty" json:"process_categories,omitempty"`
	Schema            int                 `toml:"schema" json:"schema"`
	Workspace         WorkspaceConfig     `toml:"workspace,omitempty" json:"workspace,omitempty"`
	PortBands         []PortBand          `toml:"port_bands,omitempty" json:"port_bands,omitempty"`
	Detectors         []DetectorRule      `toml:"detectors,omitempty" json:"detectors,omitempty"`
	CacheItems        []CacheItemRule     `toml:"cache_items,omitempty" json:"cache_items,omitempty"`
	CleanRules        []CleanRule         `toml:"clean_rules,omitempty" json:"clean_rules,omitempty"`
	ProcessPolicy     ProcessPolicy       `toml:"process_policy,omitempty" json:"process_policy,omitempty"`
	SoftwareStop      []SoftwareStopRule  `toml:"software_stop,omitempty" json:"software_stop,omitempty"`
	Agents            []AgentCommandSpec  `toml:"agents,omitempty" json:"agents,omitempty"`
	Monitor           monitor.Thresholds  `toml:"monitor,omitempty" json:"monitor,omitempty"`
	Openers           []OpenerSpec        `toml:"openers,omitempty" json:"openers,omitempty"`
	OpenersDefault    OpenersPreference   `toml:"openers_default,omitempty" json:"openers_default,omitempty"`
	RemoteRecipes     []RemoteRecipeSpec  `toml:"remote_recipes,omitempty" json:"remote_recipes,omitempty"`
	HostAdapters      []HostAdapterSpec   `toml:"host_adapters,omitempty" json:"host_adapters,omitempty"`
	DBDumpHooks       []DBDumpHookSpec    `toml:"db_dump_hooks,omitempty" json:"db_dump_hooks,omitempty"`
	StackTemplates    []StackTemplateSpec `toml:"stack_templates,omitempty" json:"stack_templates,omitempty"`
	Activity          ActivityPolicySpec  `toml:"activity,omitempty" json:"activity,omitempty"`
	Worktree          WorktreePolicySpec  `toml:"worktree,omitempty" json:"worktree,omitempty"`
	GitHub            GitHubPolicySpec    `toml:"github,omitempty" json:"github,omitempty"`
}

type ServiceSpec struct {
	Disabled        bool              `toml:"disabled,omitempty" json:"disabled,omitempty"`
	Command         string            `toml:"command" json:"command"`
	SetupCommand    []string          `toml:"setup_command,omitempty" json:"setup_command,omitempty"`
	WorkingSubdir   string            `toml:"working_subdir,omitempty" json:"working_subdir,omitempty"`
	Port            int               `toml:"port,omitempty" json:"port,omitempty"`
	FixedPort       bool              `toml:"fixed_port,omitempty" json:"fixed_port,omitempty"`
	PortBand        string            `toml:"port_band,omitempty" json:"port_band,omitempty"`
	PortEnv         string            `toml:"port_env,omitempty" json:"port_env,omitempty"`
	DependsOn       []string          `toml:"depends_on,omitempty" json:"depends_on,omitempty"`
	ReadyHTTP       string            `toml:"ready_http,omitempty" json:"ready_http,omitempty"`
	ReadyTCP        bool              `toml:"ready_tcp,omitempty" json:"ready_tcp,omitempty"`
	NoActivate      bool              `toml:"no_activate,omitempty" json:"no_activate,omitempty"`
	AutoRestart     bool              `toml:"auto_restart,omitempty" json:"auto_restart,omitempty"`
	Autostart       bool              `toml:"autostart,omitempty" json:"autostart,omitempty"`
	ShutdownCommand string            `toml:"shutdown_command,omitempty" json:"shutdown_command,omitempty"`
	ShutdownTimeout int               `toml:"shutdown_timeout,omitempty" json:"shutdown_timeout,omitempty"`
	Env             map[string]string `toml:"env,omitempty" json:"env,omitempty"`
	SecretRefs      map[string]string `toml:"secret_refs,omitempty" json:"secret_refs,omitempty"`
}

// ServiceSpecPatch 表示对服务字段的增量覆盖（nil 字段不写入上层配置）。
type ServiceSpecPatch struct {
	Disabled        *bool              `toml:"disabled,omitempty" json:"disabled,omitempty"`
	Command         *string            `toml:"command,omitempty" json:"command,omitempty"`
	SetupCommand    *[]string          `toml:"setup_command,omitempty" json:"setup_command,omitempty"`
	WorkingSubdir   *string            `toml:"working_subdir,omitempty" json:"working_subdir,omitempty"`
	Port            *int               `toml:"port,omitempty" json:"port,omitempty"`
	FixedPort       *bool              `toml:"fixed_port,omitempty" json:"fixed_port,omitempty"`
	PortBand        *string            `toml:"port_band,omitempty" json:"port_band,omitempty"`
	PortEnv         *string            `toml:"port_env,omitempty" json:"port_env,omitempty"`
	DependsOn       *[]string          `toml:"depends_on,omitempty" json:"depends_on,omitempty"`
	ReadyHTTP       *string            `toml:"ready_http,omitempty" json:"ready_http,omitempty"`
	ReadyTCP        *bool              `toml:"ready_tcp,omitempty" json:"ready_tcp,omitempty"`
	NoActivate      *bool              `toml:"no_activate,omitempty" json:"no_activate,omitempty"`
	AutoRestart     *bool              `toml:"auto_restart,omitempty" json:"auto_restart,omitempty"`
	Autostart       *bool              `toml:"autostart,omitempty" json:"autostart,omitempty"`
	ShutdownCommand *string            `toml:"shutdown_command,omitempty" json:"shutdown_command,omitempty"`
	ShutdownTimeout *int               `toml:"shutdown_timeout,omitempty" json:"shutdown_timeout,omitempty"`
	Env             *map[string]string `toml:"env,omitempty" json:"env,omitempty"`
	SecretRefs      *map[string]string `toml:"secret_refs,omitempty" json:"secret_refs,omitempty"`
}

// ProjectServiceForm 返回服务编辑表单所需的生效值、下层基线与 managed 覆盖字段名。
type ProjectServiceForm struct {
	ProjectID        string       `json:"project_id"`
	ServiceName      string       `json:"service_name"`
	Effective        ServiceSpec  `json:"effective"`
	LowerBaseline    *ServiceSpec `json:"lower_baseline,omitempty"`
	ManagedOverrides []string     `json:"managed_overrides"`
	HasLowerLayer    bool         `json:"has_lower_layer"`
}

type BoundContainerSpec struct {
	Name      string `toml:"name" json:"name"`
	Role      string `toml:"role" json:"role"` // preview | service | database | infra
	Port      int    `toml:"port,omitempty" json:"port,omitempty"`
	Protected bool   `toml:"protected,omitempty" json:"protected,omitempty"`
}

func (b BoundContainerSpec) IsProtected() bool {
	return b.Protected || b.Role == "database" || b.Role == "infra"
}

type ProjectGateSpec struct {
	PreviewURL             string               `toml:"preview_url,omitempty" json:"preview_url,omitempty"`
	FixedPorts             []int                `toml:"fixed_ports,omitempty" json:"fixed_ports,omitempty"`
	DisallowPortDrift      bool                 `toml:"disallow_port_drift,omitempty" json:"disallow_port_drift,omitempty"`
	DisallowDuplicateInfra bool                 `toml:"disallow_duplicate_infra,omitempty" json:"disallow_duplicate_infra,omitempty"`
	WatchBuildPaths        []string             `toml:"watch_build_paths,omitempty" json:"watch_build_paths,omitempty"`
	BoundContainers        []BoundContainerSpec `toml:"bound_containers,omitempty" json:"bound_containers,omitempty"`
}

type ProjectFile struct {
	Schema       int                    `toml:"schema" json:"schema"`
	ID           string                 `toml:"id" json:"id"`
	Name         string                 `toml:"name" json:"name"`
	RemoteURL    string                 `toml:"remote_url,omitempty" json:"remote_url,omitempty"`
	LocalPath    string                 `toml:"local_path,omitempty" json:"local_path,omitempty"`
	Kind         string                 `toml:"kind,omitempty" json:"kind,omitempty"`
	Logo         string                 `toml:"logo,omitempty" json:"logo,omitempty"`
	LogoDeclined bool                   `toml:"logo_declined,omitempty" json:"logo_declined,omitempty"`
	Starred      bool                   `toml:"starred,omitempty" json:"starred,omitempty"`
	Archived     bool                   `toml:"archived,omitempty" json:"archived,omitempty"`
	ToolVersions map[string]string      `toml:"tool_versions,omitempty" json:"tool_versions,omitempty"`
	Services     map[string]ServiceSpec `toml:"services,omitempty" json:"services,omitempty"`
	Gate         ProjectGateSpec        `toml:"gate,omitempty" json:"gate,omitempty"`
	Worktree     ProjectWorktreeSpec    `toml:"worktree,omitempty" json:"worktree,omitempty"`
}

func PreviewPortFromURL(raw string) (int, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return 0, fmt.Errorf("preview_url 必须是本机 http 或 https 地址")
	}
	host := strings.ToLower(u.Hostname())
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return 0, fmt.Errorf("preview_url 仅允许指向本机回环地址 (127.0.0.1 / localhost / ::1)")
	}
	portStr := u.Port()
	if portStr == "" {
		return 0, fmt.Errorf("preview_url 必须显式指定固定端口")
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return 0, fmt.Errorf("preview_url 端口超出有效范围 (1-65535)")
	}
	return port, nil
}

func (pf ProjectFile) HasGateContract() bool {
	return strings.TrimSpace(pf.Gate.PreviewURL) != "" ||
		len(pf.Gate.FixedPorts) > 0 ||
		pf.Gate.DisallowPortDrift ||
		pf.Gate.DisallowDuplicateInfra ||
		len(pf.Gate.WatchBuildPaths) > 0 ||
		len(pf.Gate.BoundContainers) > 0
}

func (pf ProjectFile) AllowedFixedPorts() []int {
	seen := map[int]bool{}
	add := func(pt int) {
		if pt >= 1 && pt <= 65535 {
			seen[pt] = true
		}
	}
	if pf.Gate.PreviewURL != "" {
		if pt, err := PreviewPortFromURL(pf.Gate.PreviewURL); err == nil {
			add(pt)
		}
	}
	for _, pt := range pf.Gate.FixedPorts {
		add(pt)
	}
	for _, bc := range pf.Gate.BoundContainers {
		add(bc.Port)
	}
	for _, svc := range pf.Services {
		add(svc.Port)
	}
	out := make([]int, 0, len(seen))
	for pt := range seen {
		out = append(out, pt)
	}
	sort.Ints(out)
	return out
}

type ConfigDiagnostic struct {
	Layer   LayerName `json:"layer"`
	File    string    `json:"file"`
	Line    int       `json:"line"`
	Column  int       `json:"column"`
	Message string    `json:"message"`
}

type LayerValue struct {
	Layer LayerName `json:"layer"`
	File  string    `json:"file"`
	Value any       `json:"value"`
}

type ExplainedField struct {
	Key          string       `json:"key"`
	Effective    any          `json:"effective"`
	WinningLayer LayerName    `json:"winning_layer"`
	WinningFile  string       `json:"winning_file"`
	Chain        []LayerValue `json:"chain"`
}

type EffectiveWorkspace struct {
	ScanRootsWindows           []string `json:"scan_roots_windows"`
	ScanRootsDarwin            []string `json:"scan_roots_darwin"`
	HotRootWindows             string   `json:"hot_root_windows"`
	HotRootDarwin              string   `json:"hot_root_darwin"`
	RuntimeRelocateRootWindows string   `json:"runtime_relocate_root_windows"`
	MinFreeGB                  float64  `json:"min_free_gb"`
	MaxTargetGB                float64  `json:"max_target_gb"`
	GraceSeconds               int      `json:"grace_seconds"`
	TaskRoot                   string   `json:"task_root,omitempty"`
}

type ResolvedProject struct {
	Project     ProjectFile `json:"project"`
	SourceLayer LayerName   `json:"source_layer"`
	SourceFile  string      `json:"source_file"`
	FromSync    bool        `json:"from_sync"`
}

type EffectiveActivityPolicy struct {
	PopupByKind          map[string]string `json:"popup_by_kind"`
	CloseBehavior        string            `json:"close_behavior"`
	PinToolWindows       bool              `json:"pin_tool_windows"`
	RememberGeometry     bool              `json:"remember_geometry"`
	MiddleClickNewWindow bool              `json:"middle_click_new_window"`
}

type EffectiveWorktreePolicy struct {
	Enabled         bool     `json:"enabled"`
	RootDir         string   `json:"root_dir,omitempty"`
	CopyFiles       []string `json:"copy_files"`
	LinkFiles       []string `json:"link_files,omitempty"`
	PortStride      int      `json:"port_stride"`
	DetectUnmanaged bool     `json:"detect_unmanaged"`
}

type EffectiveGitHubPolicy struct {
	DefaultCloneRoot string `json:"default_clone_root,omitempty"`
	StaleDays        int    `json:"stale_days"`
}

type Snapshot struct {
	AgentPresets      []AgentPresetSpec            `json:"agent_presets"`
	ProcessCategories ProcessCategories            `json:"process_categories"`
	Workspace         EffectiveWorkspace           `json:"workspace"`
	PortBands         []PortBand                   `json:"port_bands"`
	Detectors         []DetectorRule               `json:"detectors"`
	CacheItems        []CacheItemRule              `json:"cache_items"`
	CleanRules        []CleanRule                  `json:"clean_rules"`
	Processes         ProcessPolicy                `json:"process_policy"`
	Software          []SoftwareStopRule           `json:"software_stop"`
	Agents            []AgentCommandSpec           `json:"agents"`
	Monitor           monitor.Thresholds           `json:"monitor"`
	Openers           []OpenerSpec                 `json:"openers"`
	OpenersDefault    OpenersPreference            `json:"openers_default"`
	RemoteRecipes     []RemoteRecipeSpec           `json:"remote_recipes"`
	HostAdapters      []HostAdapterSpec            `json:"host_adapters"`
	DBDumpHooks       []DBDumpHookSpec             `json:"db_dump_hooks"`
	StackTemplates    []StackTemplateSpec          `json:"stack_templates"`
	Activity          EffectiveActivityPolicy      `json:"activity"`
	Worktree          EffectiveWorktreePolicy      `json:"worktree"`
	GitHub            EffectiveGitHubPolicy        `json:"github"`
	Projects          map[string]ResolvedProject   `json:"projects"`
	ProjectExtensions map[string]ProjectExtensions `json:"-"`
	Explained         []ExplainedField             `json:"explained"`
}
