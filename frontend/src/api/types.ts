export interface ProcessIdentity {
  pid: number;
  create_time: number;
  exe: string;
  name?: string;
}

export interface MetricSample {
  ts: number;
  cpu: number;
  mem_mb: number;
}

export interface ManagedServiceView {
  project_id: string;
  project_name: string;
  name: string;
  command: string;
  working_dir: string;
  port?: number;
  status: string;
  running: boolean;
  health: string;
  readiness_check?: boolean;
  action_issue?: string;
  pid: number;
  restarts: number;
  exit_code: number;
  depends_on?: string[];
  approval_required: boolean;
  approval_scope?: string;
  approval_hash?: string;
  identity?: ProcessIdentity;
  sparkline: MetricSample[];
}

export interface UnregisteredService {
  identity: ProcessIdentity;
  short_label: string;
  cmdline: string;
  cwd: string;
  ports: number[];
  project_id?: string;
  project_name?: string;
  project_dir?: string;
  workload_kind?: "listener" | "build" | "test" | "worker" | string;
  cpu_percent: number;
  mem_mb: number;
}

export interface PortBand {
  id: string;
  label: string;
  start: number;
  end: number;
}

export interface PortSlot {
  port: number;
  band_id: string;
  kind: "managed" | "starting" | "unregistered" | "external" | "conflict" | "reserved";
  group_key?: string;
  group_label?: string;
  addresses?: string[];
  listener_pids?: number[];
  owner_label: string;
  project_id?: string;
  service_name?: string;
  container_id?: string;
  container_name?: string;
  container_role?: string;
  protected?: boolean;
  pid: number;
}

export interface PortPulse {
  port: number;
  pid: number;
  addresses?: string[];
  proc_name?: string;
  project_id?: string;
  project_name?: string;
  project_dir?: string;
}

export interface PortPulseEvent {
  sampled_at: string;
  ports: PortPulse[];
}

export interface PortBandOccupancy {
  band: PortBand;
  slots: PortSlot[];
}

export interface GateViolation {
  code: string;
  severity: "blocked" | "warn";
  project_id: string;
  project_name: string;
  port?: number;
  pid?: number;
  container_id?: string;
  container_name?: string;
  summary: string;
  remediation: string;
}

export interface BoundContainerSpec {
  name: string;
  role: "preview" | "service" | "database" | "infra";
  port?: number;
  protected?: boolean;
}

export interface BoundResourceStatus {
  name: string;
  role: string;
  port?: number;
  protected: boolean;
  container_id?: string;
  status: string;
  running: boolean;
  started_at?: string;
  reuse_rule: string;
}

export interface ComposeClue {
  service: string;
  container_name?: string;
  image?: string;
  ports?: number[];
  role_hint?: string;
}

export interface GateClues {
  preview_clues?: string[];
  compose_clues?: ComposeClue[];
  running_containers?: string[];
}

export interface ProjectGateReport {
  project_id: string;
  project_name: string;
  local_path?: string;
  imported?: boolean;
  contract_configured: boolean;
  strict_mode: boolean;
  status: "ok" | "advise" | "warn" | "blocked";
  preview_url?: string;
  allowed_ports?: number[];
  latest_input_source?: string;
  bound_resources: BoundResourceStatus[];
  violations: GateViolation[];
  clues?: GateClues;
  logo_status?: "configured" | "detected" | "missing" | "declined";
  logo_source?: string;
  logo_hint?: string;
}

export interface GateCheckResponse {
  ok: boolean;
  blocked_count: number;
  warn_count: number;
  checked_at: string;
  reports: ProjectGateReport[];
}

export interface AdoptGateInput {
  dir: string;
  project_id?: string;
  name?: string;
  preview_url?: string;
  fixed_ports?: number[];
  disallow_port_drift?: boolean;
  disallow_duplicate_infra?: boolean;
  watch_build_paths?: string[];
  bound_containers?: BoundContainerSpec[];
}

export interface PortDiagnostic {
  port: number;
  kind: "reserved" | "wildcard_bind" | string;
  owner_label?: string;
  project_id?: string;
  message: string;
}

export interface RuntimeSnapshot {
  managed_services: ManagedServiceView[];
  unregistered: UnregisteredService[];
  port_bands: PortBandOccupancy[];
  port_listeners?: PortSlot[];
  conflict_ports: number[];
  gate_violations: GateViolation[];
  port_diagnostics?: PortDiagnostic[];
  running_count: number;
  sampled_at: string;
}

export interface DiskGauge {
  mount: string;
  media: "ssd" | "hdd" | "unknown";
  total_gb: number;
  free_gb: number;
  total_bytes?: number;
  free_bytes?: number;
  used_gb: number;
  used_pct: number;
  min_free_gb?: number;
  low_space: boolean;
}

export interface MediaFlowEdge {
  id: string;
  source_label: string;
  kind: string;
  target_disk: string;
  real_path: string;
  media: string;
  problem: boolean;
  decision?: string;
}

export interface PlacementItem {
  id: string;
  label: string;
  kind: string;
  current_path?: string;
  real_path?: string;
  target_path?: string;
  media: string;
  problem: boolean;
  pending_restart?: boolean;
  decision?: string;
  note?: string;
  details?: string[];
}

export type PlacementOldCacheMode = "keep" | "migrate" | "trash";

export interface PlacementAudit {
  status: "ok" | "ask" | "remind";
  message: string;
  hot_root: string;
  hot_free_gb: number;
  min_free_gb: number;
  ask: string[];
  remind: string[];
  pending_restart: string[];
  disks: DiskGauge[];
  flows: MediaFlowEdge[];
  items: PlacementItem[];
  checked_at: string;
  cached: boolean;
}

export interface ToolCacheStatus {
  tool: string;
  available: boolean;
  cache_dir?: string;
  bytes: number;
  complete: boolean;
  locked_by?: string;
}

export interface ArtifactEntry {
  rule_id: string;
  label: string;
  path: string;
  rel_path: string;
  bytes: number;
  complete: boolean;
  task_locked: boolean;
}

export interface ProjectArtifactGroup {
  project_id: string;
  project_name: string;
  running: boolean;
  entries: ArtifactEntry[];
}

export interface DockerContainerView {
  id: string;
  name: string;
  image: string;
  image_name: string;
  status: string;
  running: boolean;
  project?: string;
}

export interface DockerImageView {
  id: string;
  tags: string[];
  logical_bytes: number;
  container_refs: string[];
  shared_hint: boolean;
}

export interface DockerVolumeView {
  id: string;
  driver: string;
  has_options: boolean;
  project?: string;
  declared_disposable: boolean;
  container_refs: string[];
  size: string;
}

export interface DockerBuildCacheSummary {
  target: string;
  total_bytes: number;
  reclaimable_bytes: number;
  in_use_count: number;
  entry_count: number;
}

export interface DockerInventory {
  available: boolean;
  unavailable_reason?: string;
  containers: DockerContainerView[];
  images: DockerImageView[];
  volumes: DockerVolumeView[];
  build_cache?: DockerBuildCacheSummary;
  notes: string[];
}

export interface SoftwareStopCandidate {
  id: string;
  label: string;
  action: string;
  names: string[];
  checked: boolean;
}

export interface DowntimePreflight {
  blocked: boolean;
  checks: { name: string; level: string; detail: string }[];
  software_list: SoftwareStopCandidate[];
}

export interface ToolchainItem {
  id: string;
  installed: boolean;
  version?: string;
  active_path?: string;
  media: string;
  duplicates?: string[];
}

export interface VolumeUsage {
  mount: string;
  source?: string;
  category: string;
  bytes: number;
  status?: "complete" | "timeout" | "limit" | "permission" | string;
  skipped?: number;
}

export interface RelocationBackupEntry {
  operation_id: string;
  source: string;
  backup_path: string;
  bytes: number;
  created_at: string;
}

export interface StorageWorkspaceRaw {
  volume_usage?: VolumeUsage[];
  category_scanning?: boolean;
  scan_issues?: Record<string, string>;
  scanned_at?: string;
  placement: PlacementAudit;
  tool_caches: ToolCacheStatus[];
  toolchains: ToolchainItem[];
  artifacts: ProjectArtifactGroup[];
  docker: DockerInventory;
  tasks: { task_id: string; project: string; status: string; stale: boolean }[];
  preflight: DowntimePreflight;
  relocation_backups?: RelocationBackupEntry[];
}

export interface MemorySample {
  sampled_at: string;
  total_gb: number;
  available_gb: number;
  used_pct: number;
  vmmem_wsl_mb: number;
  wsl_cache_gb?: number;
  wsl_reclaim_mode: string;
  verdict: string;
  top_processes: { pid: number; name: string; mem_mb: number }[];
  containers?: { name: string; mem_mb: number }[];
}

export interface GitRepoStatus {
  is_git_repo: boolean;
  branch?: string;
  remote_url?: string;
  dirty_count: number;
  untracked_count: number;
  ahead_count: number;
  behind_count: number;
  unpushed_count: number;
  unpushed_branches?: string[];
  last_commit_at?: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  local_path: string;
  remote_url?: string;
  kind: string;
  imported: boolean;
  starred: boolean;
  archived?: boolean;
  service_count: number;
  running_count: number;
  preview_url?: string;
  has_gate?: boolean;
  git: GitRepoStatus;
  artifacts: ArtifactEntry[];
  artifact_bytes: number;
  tool_versions?: Record<string, string>;
  delete_blocked?: string;
  logo_data_url?: string;
  logo_status?: "configured" | "detected" | "missing" | "declined";
  logo_source?: string;
}

export interface AgentCommandSpec {
  id: string;
  label: string;
  executable: string;
}

export interface InspectFacts {
  directory: string;
  suggested_id: string;
  name: string;
  git: GitRepoStatus;
  manifests: string[];
  scripts?: Record<string, string>;
  tool_clues?: Record<string, string>;
  port_clues?: number[];
  preview_clues?: string[];
  compose_clues?: ComposeClue[];
  detected_kind?: string;
}

export interface ExplainedField {
  key: string;
  effective: string | number | string[];
  winning_layer: string;
  winning_file: string;
  chain: { layer: string; file: string; value: string | number | string[] }[];
}

export interface ConfigDiagnostic {
  layer: string;
  file: string;
  line: number;
  column: number;
  message: string;
}

export interface SyncStatus {
  initialized: boolean;
  sync_dir: string;
  remote_url?: string;
  branch?: string;
  ahead: number;
  behind: number;
  dirty_files: number;
  has_conflict: boolean;
  can_undo?: boolean;
  last_commit_at?: string;
  secrets: { secret_name: string; used_by: string[]; present: boolean }[];
}

export interface RestoreStage {
  id: string;
  label: string;
  status: "pending" | "ready" | "done" | "skipped" | "failed";
  detail: string;
  command?: string;
}

export interface SkillTarget {
  id: string;
  label: string;
  target_path: string;
  state: "injected" | "not_injected" | "conflict";
  detail?: string;
}

export interface SkillStatus {
  bundle_dir: string;
  bin_dir: string;
  path_injected: boolean;
  targets: SkillTarget[];
}

export interface JournalEntry {
  operation_id: string;
  operation: string;
  trace_id?: string;
  started_at: string;
  status: string;
  undoable?: boolean;
  steps: {
    index: number;
    kind: string;
    target: string;
    summary: string;
    status: string;
    rollback_status?: string;
  }[];
}

export interface SyncWorkspaceRaw {
  explained: ExplainedField[];
  diagnostics: ConfigDiagnostic[];
  sync: SyncStatus;
  restore_plan: { mode: string; stages: RestoreStage[] };
  skills: SkillStatus;
  journals: JournalEntry[];
  worktree?: EffectiveWorktreePolicy;
  github?: EffectiveGitHubPolicy;
}

export interface HealthIssue {
  source: string;
  message: string;
  occurred_at: string;
}

export interface VitalTrendPoint {
  ts: number;
  cpu_pct: number;
  mem_pct: number;
  net_rx_bps: number;
  net_tx_bps?: number;
  disk_read_bps: number;
  disk_write_bps?: number;
}

export type MonitorLevel = "ok" | "warn" | "danger" | "info" | "dim" | "unknown";

export interface MonitorSegment {
  metric: string;
  icon?: string;
  value?: string;
  text: string;
  level: MonitorLevel;
  ratio: number;
}

export interface MonitorView {
  sampled_at: string;
  cpu_pct: number;
  mem_pct: number;
  net_rx_bps: number;
  net_tx_bps: number;
  disk_read_bps: number;
  disk_write_bps: number;
  ssd_free_gb: number | null;
  min_free_gb: number;
  battery_pct: number | null;
  battery_charging?: boolean;
  dev_known: boolean;
  running_services: number;
  failed_services: number;
  wild_processes: number;
  port_conflicts: number;
  active_tasks?: number;
  active_task_pct?: number;
  active_task_title?: string;
  pending_approvals?: number;
  gpu_name?: string;
  gpu_pct: number | null;
  gpu_mem_used_mb: number | null;
  gpu_mem_total_mb: number | null;
  gpu_temp_c: number | null;
  cpu_temp_c: number | null;
  fan_rpm: number | null;
  top?: { pid: number; name: string; project_id?: string; project_name?: string; cpu_pct: number; mem_mb: number }[];
  levels: Record<string, MonitorLevel>;
  overall: MonitorLevel;
  self: { cpu_pct: number; mem_mb: number; throttled: boolean };
  lines: [MonitorSegment[] | null, MonitorSegment[] | null];
  trends?: VitalTrendPoint[];
}

export type MonitorHistoryWindow = "10m" | "1h" | "24h";

export interface MonitorHistoryCulprit {
  id: string;
  d_cpu_pct: number | null;
  d_io_bps: number | null;
}

export interface MonitorHistoryPoint {
  ts: number;
  values: (number | null)[];
  culprits?: MonitorHistoryCulprit[];
}

export interface MonitorHistorySeries {
  key: string;
  fields: string[];
  points: MonitorHistoryPoint[];
}

export interface MonitorHistoryView {
  window: MonitorHistoryWindow;
  step_s: number;
  from: number;
  to: number;
  series: MonitorHistorySeries[];
}

export interface StatusLayoutConfig {
  version: number;
  enabled: boolean;
  show_while_window_open: boolean;
  show_logo: boolean;
  bar_order: string[];
  rows: string[][];
  enabled_metrics: string[];
  float_rows: string[][];
  float_enabled_metrics: string[];
  float_metrics?: string[];
  float_hover_metrics?: string[];
  compression_mode: "auto" | "standard" | "compact";
  label_mode: "icon" | "text";
  color_mode: "anomaly" | "always" | "mono";
  split_items: boolean;
  accent: "blue" | "indigo" | "teal" | "orange";
  compact: boolean;
}

export interface MonitorThresholds {
  cpu_warn_pct: number;
  cpu_danger_pct: number;
  mem_warn_pct: number;
  mem_danger_pct: number;
  temp_warn_c: number;
  temp_danger_c: number;
  gpu_warn_pct: number;
  battery_warn_pct: number;
  battery_danger_pct: number;
  self_cpu_max_pct?: number;
}

export interface TrayPopoverSnapshot {
  connected: boolean;
  cpu_pct: number;
  mem_pct: number;
  vmmem_wsl_mb: number;
  hot_free_gb: number;
  running_services: ManagedServiceView[];
  top_unregistered: UnregisteredService[];
  trends: VitalTrendPoint[];
  primary_line: string;
  secondary_line: string;
  health_issues: HealthIssue[];
}

export interface HeaderSummary {
  version: string;
  platform: string;
  running_count: number;
  unreg_count: number;
  conflict_count: number;
  hot_free_gb: number;
  min_free_gb: number;
  placement_state: string;
  sync_ready: boolean;
  sync_ahead: number;
  sync_behind: number;
  config_error_cnt: number;
  health_issues?: HealthIssue[];
  pending_nav?: string;
}


export type DeviceFlowPurpose = "login" | "delete_scope";

export interface DeviceFlowSession {
  active: boolean;
  purpose?: DeviceFlowPurpose;
  user_code?: string;
  verification_uri?: string;
  status: "waiting" | "authorized" | "failed" | "cancelled" | "expired";
  error?: string;
  started_at?: string;
  expires_at?: string;
}

export interface GitHubDeviceAuth {
  state: "missing" | "signed_out" | "expired" | "unreachable" | "authorized";
  username?: string;
  repository: string;
  repository_state?: string;
  has_delete_scope?: boolean;
  device_flow?: DeviceFlowSession;
}

export interface GitHubRepoItem {
  name_with_owner: string;
  owner?: string;
  name?: string;
  is_private: boolean;
  is_archived?: boolean;
  primary_language?: string;
  stargazer_count?: number;
  fork_count?: number;
  description?: string;
  homepage_url?: string;
  topics?: string[];
  license?: string;
  default_branch?: string;
  updated_at?: string;
  url?: string;
}

export interface StarredRepoItem {
  full_name: string;
  description?: string;
  language?: string;
  stars: number;
  forks?: number;
  archived?: boolean;
  topics?: string[];
  homepage_url?: string;
  license?: string;
  default_branch?: string;
  pushed_at?: string;
  html_url?: string;
}

export interface GitHubRepoReadme {
  repo: string;
  path?: string;
  html_url?: string;
  content: string;
  truncated?: boolean;
  missing?: boolean;
}

export interface DiscoveredProject {
  directory: string;
  suggested_id: string;
  name: string;
  kind: string;
  remote_url?: string;
  branch?: string;
  manifests: string[];
  preview_clues?: string[];
  port_clues?: number[];
  scripts_count: number;
  imported: boolean;
}

export interface FolderScanResult {
  root_dir: string;
  engine: string;
  is_single_project: boolean;
  already_in_scan_roots: boolean;
  candidates: DiscoveredProject[];
}

export interface ImportDirsRequest {
  dirs: string[];
  layer?: string;
  name?: string;
  kind?: string;
  service_name?: string;
  command?: string;
  port?: number;
  preview_url?: string;
  add_scan_root?: string;
}

export interface DetectedAgentPreset {
  id: string;
  label: string;
  executable: string;
  detected_path?: string;
  installed: boolean;
  args: string[];
  prompt_template: string;
  summary: string;
}

export type PluginActionMenu =
  | "project"
  | "git"
  | "worktree"
  | "git_commit"
  | "git_diff"
  | "github_repo"
  | "container"
  | "database"
  | "diagnostic"
  | "log"
  | "ssh";

export interface ExtPluginActionSpec {
  id: string;
  menu: PluginActionMenu;
  title: string;
  icon?: string;
}

export interface SidecarSpecView {
  command: string;
  args?: string[];
  mode?: "oneshot" | "daemon" | string;
  methods?: string[];
  timeout_sec?: number;
  work_dir?: string;
}

export interface SidecarEvent {
  plugin_id: string;
  request_id?: string;
  topic: string;
  data?: unknown;
}

export interface SidecarInvokeResult {
  request_id: string;
  result?: unknown;
}

export interface ExtPluginView {
  id: string;
  name: string;
  publisher: string;
  summary: string;
  category: "git" | "editor" | "ssh" | "docker" | "database" | "search" | "page" | "tools" | string;
  ui?: "external" | "embedded" | string;
  slots?: string[];
  launch_mode?: "gui" | "tui" | string;
  license: string;
  homepage?: string;
  repo?: string;
  version?: string;
  permissions: string[];
  actions: ExtPluginActionSpec[];
  page?: { title: string; file: string; icon?: string };
  sidecar?: SidecarSpecView;
  tools: { name: string; description: string; args?: string[] }[];
  official_seed: boolean;
  installed: boolean;
  enabled: boolean;
  portable_available: boolean;
  detected_bin?: string;
  ready: boolean;
  status_note?: string;
  source?: string;
}

export interface ExtPluginMarketOverview {
  market_url: string;
  use_mirror?: boolean;
  plugins: ExtPluginView[];
}

export interface SandboxedPageBundle {
  plugin_id: string;
  title: string;
  html: string;
  permissions: string[];
}

export interface SSHHostEntry {
  id: string;
  name: string;
  group?: string;
  starred?: boolean;
  host: string;
  port: number;
  user: string;
  auth_mode: "password" | "key" | "agent";
  key_path?: string;
  proxy_jump?: string;
  project_id?: string;
  panel_url?: string;
  env_tag?: "dev" | "staging" | "prod" | string;
  require_confirm: boolean;
  provider?: string;
  expires_at?: string;
  billing_cycle?: "monthly" | "quarterly" | "yearly" | "one_time" | string;
  renew_url?: string;
  note?: string;
}

export interface SSHHostView extends SSHHostEntry {
  has_secret: boolean;
  days_until_expiry?: number;
  session_approved?: boolean;
}

export type SSHFailureKind =
  | "host_key_changed"
  | "host_key_unknown"
  | "host_key_revoked"
  | "auth"
  | "network"
  | "config";

export interface SSHRecordedHostKey {
  type: string;
  fingerprint: string;
  source?: string;
}

export interface SSHHostKeyDetail {
  address: string;
  key_type: string;
  fingerprint: string;
  public_key?: string;
  recorded?: SSHRecordedHostKey[];
  plan_id?: string;
  plan_digest?: string;
}

export interface SSHTestResult {
  host_id: string;
  reachable: boolean;
  latency_ms: number;
  banner?: string;
  detail?: string;
  failure?: SSHFailureKind;
  host_key?: SSHHostKeyDetail;
}

export interface SSHExecResult {
  host_id: string;
  host_label: string;
  command: string;
  exit_code: number;
  output: string;
  duration_ms: number;
}

export interface SSHTerminalSession {
  session_id: string;
  host_id: string;
  host_label: string;
  container?: string;
  cols?: number;
  rows?: number;
  started_at?: string;
  last_active_at?: string;
  replay_bytes?: number;
}

export interface SSHTerminalAttachResult {
  session: SSHTerminalSession;
  replay: string;
}

export interface SSHRemoteServiceItem {
  unit: string;
  load: string;
  active: string;
  sub: string;
  enabled?: string;
  description: string;
}

export interface SSHRemoteContainerItem {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
  cpu_pct?: string;
  mem_usage?: string;
  stack?: string;
  stack_dir?: string;
}

export interface SSHRemotePortItem {
  proto: string;
  local_addr: string;
  port: number;
  process: string;
}

export interface SSHHostOpsSnapshot {
  host_id: string;
  sampled_at: string;
  services: SSHRemoteServiceItem[];
  containers: SSHRemoteContainerItem[];
  ports: SSHRemotePortItem[];
}

export interface SSHImportedKeyResult {
  key_path: string;
  file_name: string;
  key_type?: string;
  encrypted: boolean;
  suggested_name?: string;
}

export interface SSHConfigCandidate {
  alias: string;
  host: string;
  port: number;
  user: string;
  identity_file?: string;
  proxy_jump?: string;
  source_file: string;
}

export interface SSHRemoteFileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink?: boolean;
  size: number;
  mode: string;
  mod_time?: string;
}

export interface SSHRemoteDirListing {
  host_id: string;
  path: string;
  entries: SSHRemoteFileEntry[];
}

export interface SSHRemoteFileContent {
  host_id: string;
  path: string;
  size: number;
  mode: string;
  mod_time?: string;
  binary?: boolean;
  truncated?: boolean;
  content: string;
}

export interface SSHRemoteTransferResult {
  host_id: string;
  direction: "upload" | "download" | "write" | string;
  local_path?: string;
  remote_path: string;
  backup_path?: string;
  bytes: number;
  duration_ms: number;
}

export type SyncDirection = "push" | "pull";
export interface SyncPreview {
  direction: SyncDirection;
  changes: { path: string; kind: "added" | "modified" | "deleted" }[];
  digest: string;
  can_undo: boolean;
}

export interface GitWorkspace {
  is_git_repo: boolean;
  branch?: string;
  ahead?: number;
  behind?: number;
  auto_crlf: string;
  ignore_case: string;
  bom_files?: string[];
  crlf_phantom_files?: string[];
  case_conflicts?: string[];
  changed_files?: {
    path: string;
    original_path?: string;
    index_status: string;
    worktree_status: string;
  }[];
}

export interface Appearance {
  accent: string;
  text_size: number;
  blur: number;
  veil: number;
  sidebar: number;
  collapsed: boolean;
  compact_rows?: boolean;
  pinned: boolean;
  status_bar: boolean;
  wallpaper: string;
  taskbar: boolean;
  taskbar_side: "tray" | "left";
  strip_bars: boolean;
  strip_rows: 1 | 2;
  strip_mono: boolean;
  locale?: "system" | "zh-CN" | "en-US";
  render_tier?: "auto" | "high" | "low" | "";
  effective_render_tier?: "high" | "low" | "";
}

export interface PluginSetting {
  key: string;
  title: string;
  description?: string;
  kind: "bool" | "int" | "string";
  default: unknown;
  min?: number;
  max?: number;
  enum?: string[];
}

export interface PluginState {
  id: string;
  name: string;
  description: string;
  installed: boolean;
  enabled: boolean;
  status: "off" | "pending" | "active" | "failed" | "unsupported";
  reason?: string;
  settings: PluginSetting[];
  config: Record<string, unknown>;
}

export interface StripStatus {
  supported: boolean;
  taskbar_attached: boolean;
  reason?: string;
}

export interface RelocationPlan {
  source: string;
  destination: string;
  backup: string;
  id: string;
  digest: string;
}

export type UpdaterChannel = "auto" | "stable" | "rc";

export type UpdaterStateKind =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "verifying"
  | "installing"
  | "ready"
  | "error";

/** 壳层手风琴同步请求（Go `desktop.ShellSyncRequest`，ADR 0051）。 */
export interface ShellSyncRequest {
  rail_w: number;
  pane_w: number;
  cur_rail_w: number;
  cur_pane_w: number;
  drag: boolean;
}

/** 壳层落定的三段宽度（Go `desktop.ShellLayout`）。 */
export interface ShellLayout {
  rail_w: number;
  pane_w: number;
  main_w: number;
  resized: boolean;
  /** 普通窗口外框确实落到这份布局；最大化、隐藏或被取消时为 false，前端据此决定是否记为已同步。 */
  applied: boolean;
}

export interface UpdaterPrefs {
  channel: UpdaterChannel;
  auto_check: boolean;
  skipped_version?: string;
  last_checked_at?: string;
}

export interface UpdaterReleaseInfo {
  version: string;
  channel?: string;
  name?: string;
  notes?: string;
  published_at?: string;
  filename?: string;
  size?: number;
  release_url?: string;
  source?: string;
  verified: boolean;
}

export interface UpdaterProgressInfo {
  written: number;
  total: number;
  rate: number;
  percent: number;
}

export interface UpdaterPreflight {
  can_update: boolean;
  reason_code?: string;
  message?: string;
  app_bundle_path?: string;
}

export interface MacCLISymlinkStatus {
  supported: boolean;
  installed: boolean;
  path?: string;
  target?: string;
  candidate?: string;
  conflict?: boolean;
  conflict_path?: string;
  conflict_kind?: string;
  conflict_target?: string;
}

export interface MacPermissionItem {
  key: string;
  status: "granted" | "missing" | "on_demand" | "enabled" | "disabled" | "blocked";
  settings_pane: string;
  detail?: string;
}

export interface MacPermissionsSnapshot {
  supported: boolean;
  platform: string;
  full_disk_access: boolean;
  login_item_enabled: boolean;
  install_ready: boolean;
  app_bundle_path?: string;
  items?: MacPermissionItem[];
}

export interface UpdaterSnapshot {
  state: UpdaterStateKind;
  current_version: string;
  commit: string;
  platform: string;
  arch: string;
  repository: string;
  effective_channel: string;
  has_public_key: boolean;
  prefs: UpdaterPrefs;
  preflight: UpdaterPreflight;
  release?: UpdaterReleaseInfo;
  progress?: UpdaterProgressInfo;
  error?: string;
  error_stage?: string;
  managed_services_count: number;
  mac_cli: MacCLISymlinkStatus;
}

export interface SSHPoolStats {
  active_connections: number;
  max_connections: number;
  active_channels: number;
  reuses: number;
  reconnects: number;
  prod_approved: boolean;
  approval_remain_sec: number;
  approval_scope?: string;
  approved_hosts?: Record<string, number>;
}

export interface DiskMountUsage {
  mount: string;
  pct?: number;
  pct_float?: number;
  used_pct?: number;
  used_gb?: number;
  total_gb?: number;
}

export interface SSHRemotePanelInfo {
  kind: "1panel" | "bt-panel" | string;
  label: string;
  base_dir: string;
  version?: string;
  port?: number;
  active: boolean;
}

export interface ProbeTrendPoint {
  at?: number;
  ts?: number;
  cpu_pct: number;
  mem_pct: number;
  net_rx_bps?: number;
  net_tx_bps?: number;
  rx_bps?: number;
  tx_bps?: number;
  latency_ms?: number;
}

export interface SSHHostProbe {
  host_id: string;
  reachable: boolean;
  latency_ms: number;
  os?: string;
  distro_id?: string;
  hostname?: string;
  kernel?: string;
  arch?: string;
  cpu_model?: string;
  primary_ip?: string;
  timezone?: string;
  tcp_congestion?: string;
  uptime?: string;
  load_avg?: string;
  load1?: number;
  load5?: number;
  load15?: number;
  cpu_cores?: number;
  cpu_pct: number;
  cpu_pct_float?: number;
  mem_pct: number;
  mem_pct_float?: number;
  mem_used_mb?: number;
  mem_total_mb?: number;
  swap_used_mb?: number;
  swap_total_mb?: number;
  disk_pct: number;
  disk_pct_float?: number;
  disk_used_gb?: number;
  disk_total_gb?: number;
  disks?: DiskMountUsage[];
  net_rx_bps?: number;
  net_tx_bps?: number;
  net_rx_total_bytes?: number;
  net_tx_total_bytes?: number;
  running_services?: number;
  running_containers?: number;
  total_containers?: number;
  listening_ports?: number;
  panel?: SSHRemotePanelInfo;
  sshd_password_auth?: boolean | string;
  ssh_port?: number;
  security_hint?: string;
  pending_harden_port?: number;
  history?: ProbeTrendPoint[];
  capabilities: string[];
  alert?: string;
  failure?: SSHFailureKind;
  host_key?: SSHHostKeyDetail;
  connected: boolean;
  sampled_at: string;
}

export interface SSHWorkspaceTabSpec {
  tab_id: string;
  host_id: string;
  split_mode?: string;
  split_host_id?: string;
}

export interface SSHPersistentTunnelSpec {
  host_id: string;
  local_port: number;
  remote_host?: string;
  remote_port: number;
  label?: string;
}

export interface SSHWorkspaceState {
  schema: number;
  tabs: SSHWorkspaceTabSpec[];
  active_tab_id?: string;
  side_open: boolean;
  side_tab?: string;
  persistent_tunnels: SSHPersistentTunnelSpec[];
}

export interface SSHRemotePanelDetail {
  detected: boolean;
  kind?: "1panel" | "bt-panel" | string;
  label?: string;
  version?: string;
  base_dir?: string;
  port?: number;
  entrance?: string;
  active: boolean;
  memory_mb?: number;
  suites?: string[];
  entry_note?: string;
  tunnel_url?: string;
  tunnel_local_port?: number;
}

export interface SSHHostAssetProfile {
  extra_stack_dirs: string[];
  extra_site_files: string[];
  extra_backup_paths: string[];
  custom_sites?: {
    domain: string;
    engine?: string;
    config_path?: string;
    root_path?: string;
    upstream?: string;
    cert_path?: string;
    key_path?: string;
  }[];
  custom_db_hooks?: {
    name: string;
    engine: string;
    dump_cmd: string;
    restore_cmd?: string;
    ext?: string;
  }[];
}

export interface SSHStackTemplateSpec {
  id: string;
  title: string;
  summary?: string;
  default_dir: string;
  compose_yaml: string;
  default_env?: string;
}

export interface SSHComposeStack {
  name: string;
  dir: string;
  compose_file: string;
  has_env: boolean;
  source: "native" | "1panel" | "bt-panel" | "custom" | string;
  status: "running" | "partial" | "stopped" | string;
  running_count: number;
  total_count: number;
  services: string[];
  ports: string[];
}

export interface SSHStacksOverview {
  docker_installed: boolean;
  compose_installed: boolean;
  stacks: SSHComposeStack[];
  templates: SSHStackTemplateSpec[];
}

export interface SSHComposeStackFiles {
  stack_dir: string;
  compose_path: string;
  compose_yaml: string;
  env_path: string;
  env_content: string;
}

export interface SSHRemoteSiteItem {
  domain: string;
  engine: "caddy" | "nginx" | "1panel" | "bt-panel" | "custom" | string;
  config_path: string;
  target: string;
  kind: "proxy" | "static" | string;
  tls_enabled: boolean;
  cert_path?: string;
  key_path?: string;
  cert_days_left?: number;
}

export interface SSHSitesOverview {
  gateways: string[];
  sites: SSHRemoteSiteItem[];
}

export interface SSHReverseProxySpec {
  domain: string;
  upstream: string;
  engine?: string;
  auto_install_caddy?: boolean;
  enable_websocket?: boolean;
}

export interface SSHRemoteProcessItem {
  pid: number;
  user: string;
  cpu_pct: number;
  mem_pct: number;
  rss_mb: number;
  elapsed: string;
  name: string;
  command: string;
  start_id?: string;
  protected?: boolean;
}

export interface SSHFirewallRuleItem {
  number?: number;
  target: string;
  action: string;
  from: string;
  raw_rule?: string;
  ssh_guard?: boolean;
}

export interface SSHFirewallOverview {
  backend: "ufw" | "firewalld" | "none" | string;
  active: boolean;
  ssh_port: number;
  rules: SSHFirewallRuleItem[];
}

export interface SSHRemoteCronItem {
  index: number;
  schedule: string;
  command: string;
  title?: string;
  source: "crontab" | "bt-panel" | string;
  enabled: boolean;
}

export interface SSHBackupPolicy {
  id: string;
  title: string;
  source_host_id: string;
  target_kind: "remote_host" | "local_vault";
  target_host_id?: string;
  target_dir: string;
  schedule: string;
  interval_hours?: number;
  keep_count: number;
  include_stacks?: string[];
  include_sites?: string[];
  extra_paths?: string[];
  dump_databases: boolean;
  enabled: boolean;
  last_run_at?: string;
  last_status?: string;
  last_summary?: string;
  last_bytes?: number;
  last_delta_bytes?: number;
}

export interface SSHBackupSnapshot {
  id: string;
  policy_id: string;
  created_at: string;
  total_bytes: number;
  delta_bytes?: number;
  file_count?: number;
  has_db_dump: boolean;
  is_latest?: boolean;
  path: string;
}

export interface SSHMigrationSiteCandidate extends SSHRemoteSiteItem {
  matched_stack?: string;
}

export interface SSHMigrationCandidate {
  host_id: string;
  host_name: string;
  primary_ip?: string;
  stacks: SSHComposeStack[];
  sites: SSHMigrationSiteCandidate[];
  db_containers: string[];
  cron_count: number;
}

export interface SSHMigrationSpec {
  source_host_id: string;
  target_host_id: string;
  mode: "stack" | "site" | "full";
  transfer_mode: "auto" | "berth_relay" | "direct_rsync";
  stack_dirs: string[];
  site_domains: string[];
  include_db_dumps: boolean;
  rewrite_gateway: "preserve" | "caddy";
  start_on_target: boolean;
  verify_smoke: boolean;
}

export interface SSHMigrationReport {
  source_host_id: string;
  target_host_id: string;
  transfer_used: string;
  transferred_paths: string[];
  translated_sites?: string[];
  started_stacks?: string[];
  smoke_results: string[];
  dns_guide: string[];
  duration_ms: number;
}

export interface SSHHardeningOptions {
  host_id: string;
  disable_password: boolean;
  new_port?: number;
}

export interface SSHHardeningResult {
  host_id: string;
  stage: "completed" | "waiting_firewall" | "reverted" | string;
  key_deployed: boolean;
  key_verified: boolean;
  password_disabled: boolean;
  old_port: number;
  active_port: number;
  pending_port?: number;
  firewall_hint?: string;
  summary: string;
  steps: string[];
}

export interface SSHTunnelSpec {
  host_id: string;
  local_port?: number;
  remote_host?: string;
  remote_port: number;
  label?: string;
}

export interface SSHTunnelView {
  id: string;
  host_id: string;
  host_name: string;
  local_addr: string;
  local_port: number;
  remote_addr: string;
  remote_port: number;
  label?: string;
  active_conns: number;
  bytes_transferred: number;
  started_at: string;
  last_error?: string;
}

export interface SSHManagedKeyInfo {
  name: string;
  path: string;
  key_type?: string;
  fingerprint?: string;
  public_key?: string;
  managed: boolean;
  used_by: string[];
}

export interface SSHKnownHostEntryView {
  hosts: string;
  key_type: string;
  fingerprint: string;
  revoked?: boolean;
  line_number: number;
}

export interface SSHStatefulExecResult {
  host_id: string;
  host_label: string;
  command: string;
  cwd?: string;
  exit_code: number;
  output: string;
  duration_ms: number;
}

export interface LocalFileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink?: boolean;
  size: number;
  mode: string;
  mod_time?: string;
}

export interface LocalDirListing {
  path: string;
  parent?: string;
  roots: string[];
  entries: LocalFileEntry[];
}

export interface RemoteRecipeSpec {
  id: string;
  title: string;
  summary?: string;
  capabilities?: string[];
  parameters?: Record<string, { choices: string[]; default?: string }>;
  command: string;
  rollback_command?: string;
  backup_paths?: string[];
}

export interface OpenerSpec {
  id: string;
  label: string;
  kind: "editor" | "terminal" | "ssh" | "database" | "browser" | string;
  platforms?: string[];
  args_template?: string[];
}

export interface OpenerView extends OpenerSpec {
  detected_bin?: string;
  ready: boolean;
}

export interface OpenersPreference {
  defaults?: Record<string, string>;
  project_overrides?: Record<string, Record<string, string>>;
}

export interface OpenersOverview {
  openers: OpenerView[];
  preference: OpenersPreference;
}

export interface EffectiveActivityPolicy {
  popup_by_kind: Record<string, "merged" | "separate" | "record" | string>;
  close_behavior: "tray" | "quit" | string;
  pin_tool_windows: boolean;
  remember_geometry: boolean;
  middle_click_new_window: boolean;
}

export interface DeleteProjectOptions {
  project_id: string;
  mirror_backup: boolean;
  trash_local: boolean;
  delete_remote: boolean;
  confirm_repo?: string;
  confirm: { confirmed: boolean };
}

export interface ServiceCandidate {
  name: string;
  command: string;
  working_subdir?: string;
  port?: number;
  ready_http?: string;
  ready_tcp?: boolean;
  source: string;
}

export interface ServiceSpecInput {
  disabled?: boolean;
  command: string;
  setup_command?: string[];
  working_subdir?: string;
  port?: number;
  fixed_port?: boolean;
  port_band?: string;
  port_env?: string;
  depends_on?: string[];
  ready_http?: string;
  ready_tcp?: boolean;
  no_activate?: boolean;
  auto_restart?: boolean;
  autostart?: boolean;
  shutdown_command?: string;
  shutdown_timeout?: number;
  env?: Record<string, string>;
  secret_refs?: Record<string, string>;
}

export interface ServiceSpecPatch {
  disabled?: boolean;
  command?: string;
  setup_command?: string[];
  working_subdir?: string;
  port?: number;
  fixed_port?: boolean;
  port_band?: string;
  port_env?: string;
  depends_on?: string[];
  ready_http?: string;
  ready_tcp?: boolean;
  no_activate?: boolean;
  auto_restart?: boolean;
  autostart?: boolean;
  shutdown_command?: string;
  shutdown_timeout?: number;
  env?: Record<string, string>;
  secret_refs?: Record<string, string>;
}

export interface ProjectServiceForm {
  project_id: string;
  service_name: string;
  effective: ServiceSpecInput;
  lower_baseline?: ServiceSpecInput;
  managed_overrides: string[];
  has_lower_layer: boolean;
}

export interface TraceSpanView {
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  name: string;
  start_time_unix_nano: string;
  end_time_unix_nano: string;
  duration_ms: number;
  status: "ok" | "error" | string;
  status_message?: string;
  attributes?: Record<string, string>;
}

export interface GitCommitNode {
  hash: string;
  short_hash: string;
  parents: string[];
  refs: string[];
  subject: string;
  author: string;
  email: string;
  timestamp: string;
}

export interface GitCommitFileStat {
  path: string;
  additions: number;
  deletions: number;
  status: string;
}

export interface GitCommitDetail {
  hash: string;
  short_hash: string;
  parents: string[];
  refs: string[];
  subject: string;
  body?: string;
  author: string;
  email: string;
  timestamp: string;
  files: GitCommitFileStat[];
  patch: string;
  truncated?: boolean;
}

export interface DBColumnSchema {
  name: string;
  type: string;
  nullable: boolean;
  primary_key: boolean;
  default_val?: string;
}

export interface DBTableSummary {
  schema: string;
  name: string;
  approx_rows: number;
  columns: DBColumnSchema[];
}

export interface DBOverview {
  configured: boolean;
  driver: string;
  target_summary: string;
  source_file: string;
  tables: DBTableSummary[];
  error?: string;
}

export interface DBTablePreview {
  schema: string;
  table: string;
  columns: string[];
  rows: string[][];
  truncated: boolean;
}

export interface WorktreePolicySpec {
  enabled?: boolean;
  root_dir?: string;
  copy_files?: string[];
  link_files?: string[];
  port_stride?: number;
  detect_unmanaged?: boolean;
}

export interface EffectiveWorktreePolicy {
  enabled: boolean;
  root_dir?: string;
  copy_files: string[];
  link_files?: string[];
  port_stride: number;
  detect_unmanaged: boolean;
}

export interface GitHubPolicySpec {
  default_clone_root?: string;
  stale_days?: number;
}

export interface EffectiveGitHubPolicy {
  default_clone_root?: string;
  stale_days: number;
}

export interface ProjectWorktreeSpec {
  root_dir?: string;
  copy_files?: string[];
  link_files?: string[];
  shared_dirs?: string[];
  lockfiles?: string[];
  env?: Record<string, string>;
  post_create?: string[];
  pre_remove?: string[];
  port_stride?: number;
}

export interface GitFileDiffResult {
  path: string;
  staged: boolean;
  untracked?: boolean;
  binary?: boolean;
  patch: string;
  truncated?: boolean;
}

export interface GitBranchInfo {
  name: string;
  is_current: boolean;
  is_remote: boolean;
  upstream?: string;
  track?: string;
  subject?: string;
  short_hash?: string;
}

export interface GitStashEntry {
  ref: string;
  sha?: string;
  branch?: string;
  message: string;
  timestamp?: string;
}

export interface WorktreeSharedDirStatus {
  dir: string;
  linked: boolean;
  target?: string;
  lockfile_drifted?: boolean;
  drift_detail?: string;
}

export interface WorktreeInfo {
  id?: string;
  path: string;
  slug: string;
  branch: string;
  head?: string;
  is_main: boolean;
  managed: boolean;
  slot: number;
  port_offset: number;
  dirty_count: number;
  unpushed_count: number;
  locked?: boolean;
  prunable?: boolean;
  shared_dirs?: WorktreeSharedDirStatus[];
  lockfile_drifted?: boolean;
  env?: Record<string, string>;
}

export interface CreateWorktreeOptions {
  slug: string;
  branch: string;
  base_ref?: string;
  create_branch: boolean;
}
