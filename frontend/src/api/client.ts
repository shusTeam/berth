import { getEffectiveLocale, t, type EffectiveLocale, type LocalePref } from "../i18n";
import type {
  PluginState,
  MonitorView,
  UpdaterPrefs,
  UpdaterSnapshot,
  MacCLISymlinkStatus,
  MacPermissionsSnapshot,
  Appearance,
  StripStatus,
  RelocationPlan,
  GitHubDeviceAuth,
  DeviceFlowPurpose,
  DeviceFlowSession,
  GitHubRepoItem,
  SyncDirection,
  SyncPreview,
  GitWorkspace,
  FolderScanResult,
  ImportDirsRequest,
  DetectedAgentPreset,
  ExtPluginMarketOverview,
  SandboxedPageBundle,
  SSHHostEntry,
  SSHHostView,
  SSHTestResult,
  SSHExecResult,
  SSHImportedKeyResult,
  SSHConfigCandidate,
  SSHTerminalSession,
  SSHHostOpsSnapshot,
  GitCommitNode,
  GitCommitDetail,
  DBOverview,
  DBTablePreview,
} from "./types";
import type {
  FleetResponseRaw,
  TreemapNode,
} from "./viewModels";
import type {
  AdoptGateInput,
  DiskGauge,
  DockerInventory,
  GateCheckResponse,
  HeaderSummary,
  InspectFacts,
  JournalEntry,
  MemorySample,
  PlacementAudit,
  PlacementOldCacheMode,
  ProcessIdentity,
  RuntimeSnapshot,
  ServiceCandidate,
  ServiceSpecInput,
  SkillStatus,
  StatusLayoutConfig,
  StorageWorkspaceRaw,
  SyncStatus,
  SyncWorkspaceRaw,
  TrayPopoverSnapshot,
} from "./types";

declare global {
  interface Window {
    wails?: {
      Call?: {
        ByName<T>(method: string, ...args: never[]): Promise<T>;
      };
    };
    _wails?: {
      setResizable?: (value: boolean) => void;
      environment?: { OS?: string };
    };
    chrome?: {
      webview?: { postMessage?: (msg: string) => void };
    };
    __berthBridgeOn?: (name: string, callback: (data: unknown) => void) => () => void;
    __berthBridgeCall?: <T>(method: string, args: ReadonlyArray<string | number | boolean | object | null>) => Promise<T>;
  }
}

export type UIErrorKind = "network" | "parse" | "blocked" | "business" | "info" | "success";

export interface StructuredUIError {
  kind: UIErrorKind;
  message: string;
  /** 后端分类码，如 gh_unauthenticated；没有分类时为空。 */
  code?: string;
  /** 底层原文（常为英文），只作悬停排错用，不直接作为提示文案。 */
  detail?: string;
}

const CJK = /[一-鿿]/; /* i18n-ignore */

// 常见的系统、网络英文底层错误：按类别换成可读说明和下一步。顺序即优先级。
const LOW_LEVEL_ERRORS: Array<{ pattern: RegExp; kind: UIErrorKind; hint: (m: RegExpExecArray) => string }> = [
  {
    pattern: /exec: "?([^":]+)"?: executable file not found|'([^']+)' is not recognized as an internal or external command/i,
    kind: "business",
    hint: (m) => t("err.cmdMissing", { cmd: m[1] ?? m[2] ?? "" }),
  },
  {
    pattern: /connection refused|actively refused/i,
    kind: "network",
    hint: () => t("err.connRefused"),
  },
  {
    pattern: /i\/o timeout|deadline exceeded|timed? ?out/i,
    kind: "network",
    hint: () => t("err.timeout"),
  },
  {
    pattern: /no such host|network is unreachable|no route to host|connection reset|broken pipe|EOF$/i,
    kind: "network",
    hint: () => t("err.networkUnreachable"),
  },
  {
    pattern: /access is denied|permission denied|operation not permitted/i,
    kind: "blocked",
    hint: () => t("err.permissionDenied"),
  },
  {
    pattern: /context canceled/i,
    kind: "info",
    hint: () => t("err.canceled"),
  },
];

function translateLowLevel(raw: string): StructuredUIError | null {
  for (const rule of LOW_LEVEL_ERRORS) {
    const m = rule.pattern.exec(raw);
    if (!m) continue;
    // 保留后端加的中文前缀（如“测连失败”），只替换后面的英文原因。
    const prefix = raw.slice(0, m.index);
    const lastCJK = Math.max(...Array.from(prefix.matchAll(/[一-鿿]/g), (c) => c.index ?? -1), -1); /* i18n-ignore */
    const lead = lastCJK >= 0 ? prefix.slice(0, lastCJK + 1).trim() : "";
    const hint = rule.hint(m);
    return { kind: rule.kind, message: lead ? t("err.withLead", { lead, hint }) : hint, detail: raw };
  }
  return null;
}

const GH_ERROR_CODE = /\[(gh_(?:missing|unauthenticated|missing_delete_scope|timeout|failed|parse))\]\s*/;

const SERVICE_PREFIX = "berth/internal/desktop.Service.";

type WailsEventsOn = (name: string, callback: (event: { data: unknown }) => void) => () => void;
let wailsEventsOn: WailsEventsOn | null = null;

type WailsCallFn = (method: string, ...args: Array<string | number | boolean | object | null>) => Promise<never>;

let runtimeLoaded = false;
let wailsModCallByName: WailsCallFn | null = null;

/** 在 Windows 无边框桌面窗中同步启用边缘缩放（排除不可调大小的托盘弹窗）。 */
export function syncFramelessWindowResizable(): void {
  if (typeof window === "undefined") return;
  if (new URLSearchParams(window.location.search).get("view") === "tray") return;
  window._wails?.setResizable?.(true);
}

async function ensureWailsRuntime(): Promise<void> {
  if (runtimeLoaded || wailsModCallByName || window.wails?.Call?.ByName || window.__berthBridgeCall) {
    runtimeLoaded = true;
    syncFramelessWindowResizable();
    return;
  }
  try {
    const rtPath = "/wails/runtime.js";
    const mod = (await import(/* @vite-ignore */ rtPath)) as {
      Call?: { ByName?: WailsCallFn };
      Events?: { On?: WailsEventsOn };
    };
    if (mod?.Events?.On) wailsEventsOn = mod.Events.On;
    if (mod?.Call?.ByName) {
      wailsModCallByName = mod.Call.ByName;
    }
    runtimeLoaded = true;
  } catch {
    runtimeLoaded = true;
  } finally {
    syncFramelessWindowResizable();
  }
}

if (
  typeof window !== "undefined" &&
  (Boolean(window._wails) || Boolean(window.chrome?.webview)) &&
  new URLSearchParams(window.location.search).get("view") !== "tray"
) {
  window.addEventListener("wails:runtime-config-ready", () => {
    syncFramelessWindowResizable();
  });
  void ensureWailsRuntime();
}

export function classifyError(err: Error | string | object | null | undefined): StructuredUIError {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err ?? t("err.unknown"));
  const gh = GH_ERROR_CODE.exec(raw);
  if (gh) {
    const code = gh[1];
    const kind: UIErrorKind =
      code === "gh_parse"
        ? "parse"
        : code === "gh_timeout"
          ? "network"
          : code === "gh_unauthenticated" || code === "gh_missing_delete_scope"
            ? "blocked"
            : "business";
    return { kind, message: raw.replace(gh[0], ""), code };
  }
  if (/SyntaxError|JSON/i.test(raw)) {
    return { kind: "parse", message: t("err.jsonParse"), detail: raw };
  }
  const lowLevel = translateLowLevel(raw);
  if (lowLevel) return lowLevel;
  if (/无法连接|IPC|runtime|not available/i.test(raw)) { /* i18n-ignore */
    return { kind: "network", message: t("err.daemonConn", { raw }) };
  }
  if (/拦截|拒绝|需要.*确认|正在使用|未提交|未推送|冲突|复用|门禁/.test(raw)) { /* i18n-ignore */
    return { kind: "blocked", message: raw };
  }
  if (getEffectiveLocale() === "en-US") {
    return { kind: "business", message: raw.slice(0, 160), detail: raw.length > 160 ? raw : undefined };
  }
  // 没有中文说明的未知错误：给出中文结论，原文留作排错详情。
  if (!CJK.test(raw)) return { kind: "business", message: t("err.actionFailed", { raw: raw.slice(0, 120) }), detail: raw };
  return { kind: "business", message: raw };
}

async function callDesktop<T>(
  method: string,
  ...args: Array<string | number | boolean | object | null>
): Promise<T> {
  await ensureWailsRuntime();
  if (window.__berthBridgeCall) {
    return window.__berthBridgeCall<T>(method, args);
  }
  const fn = (wailsModCallByName ?? window.wails?.Call?.ByName) as
    | ((m: string, ...a: Array<string | number | boolean | object | null>) => Promise<T>)
    | undefined;
  if (!fn) {
    throw new Error(t("err.noDesktopContainer"));
  }
  return fn(SERVICE_PREFIX + method, ...args);
}

export function detectClientPlatform(): "windows" | "darwin" {
  if (typeof navigator !== "undefined") {
    const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
    if (/Mac|iPhone|iPad|Darwin/i.test(ua)) return "darwin";
  }
  return "windows";
}

export type ToolWindowState = { pinned: boolean; maximised: boolean };
export type WindowSizeTier = "compact" | "normal" | "large" | "xlarge";

export interface DockBackPayload {
  workspace: string;
  entity_type?:
    | "host"
    | "project"
    | "service"
    | "space"
    | "machine"
    | "run"
    | "tool"
    | "project-import"
    | "host-create"
    | "host-import-config"
    | "host-vault-extras"
    | "host-batch"
    | "ssh-backup-create"
    | "ssh-backup-snaps"
    | "ssh-migrate"
    | "space-placement"
    | "space-relocate"
    | "space-category"
    | "";
  entity_id?: string;
  tab?: string;
  title?: string;
}

export function currentToolSession(): string | null {
  return new URLSearchParams(window.location.search).get("toolSession");
}

export const closeToolWindow = (session: string) =>
  callDesktop<void>("CloseToolWindow", session);

export const getToolWindowState = (session: string) =>
  callDesktop<ToolWindowState>("GetToolWindowState", session);

export const setToolWindowPinned = (session: string, pinned: boolean) =>
  callDesktop<boolean>("SetToolWindowPinned", session, pinned);

export const minimiseToolWindow = (session: string) =>
  callDesktop<void>("MinimiseToolWindow", session);

export const toggleToolWindowMaximise = (session: string) =>
  callDesktop<boolean>("ToggleToolWindowMaximise", session);

export const dockToolWindowToMain = (session: string | null, payload: DockBackPayload) =>
  callDesktop<void>("DockToolWindowToMain", session ?? "", payload);

export const consumePendingDockBack = () =>
  callDesktop<DockBackPayload | null>("ConsumePendingDockBack");

function normalizePlugins(rows: PluginState[] | null): PluginState[] {
  return (rows ?? [])
    .filter((row) => row.status !== "unsupported")
    .map((row) => ({
      ...row,
      installed: row.installed ?? true,
      settings: row.settings ?? [],
      config: row.config ?? {},
    }));
}

const ALL_MONITOR_METRICS = ["cpu", "gpu", "memory", "sensors", "fan", "network", "disk", "ssd", "services", "wild", "task", "agent"];
const DEFAULT_MONITOR_ROWS = [
  ["cpu", "gpu", "network", "disk", "fan", "services", "task"],
  ["memory", "sensors", "ssd", "wild", "agent"],
];

function normalizeStatusLayout(raw: Partial<StatusLayoutConfig> | null | undefined): StatusLayoutConfig {
  return {
    version: raw?.version ?? 2,
    enabled: raw?.enabled ?? true,
    show_while_window_open: raw?.show_while_window_open ?? true,
    show_logo: raw?.show_logo ?? false,
    rows: raw?.rows?.length === 2 ? raw.rows : DEFAULT_MONITOR_ROWS.map((r) => [...r]),
    enabled_metrics: raw?.enabled_metrics ?? [...ALL_MONITOR_METRICS],
    float_rows: raw?.float_rows?.length === 2 ? raw.float_rows : DEFAULT_MONITOR_ROWS.map((r) => [...r]),
    float_enabled_metrics: raw?.float_enabled_metrics ?? [...ALL_MONITOR_METRICS],
    compression_mode: raw?.compression_mode ?? "auto",
    label_mode: raw?.label_mode ?? "icon",
    color_mode: raw?.color_mode ?? "anomaly",
    split_items: raw?.split_items ?? false,
    accent: raw?.accent ?? "blue",
    compact: raw?.compact ?? false,
  };
}

function normalizeExtOverview(res: Partial<ExtPluginMarketOverview> | null | undefined): ExtPluginMarketOverview {
  return {
    market_url: res?.market_url ?? "",
    use_mirror: Boolean(res?.use_mirror),
    plugins: (res?.plugins ?? []).map((p) => ({
      ...p,
      installed: Boolean(p.installed),
      enabled: Boolean(p.enabled && p.installed),
      portable_available: Boolean(p.portable_available),
      permissions: p.permissions ?? [],
      actions: p.actions ?? [],
      tools: p.tools ?? [],
    })),
  };
}

export function normalizeTray(res: Partial<TrayPopoverSnapshot>): TrayPopoverSnapshot {
  return berthApi.legacyTrayShape(res);
}

export function normalizeRuntime(res: Partial<RuntimeSnapshot> | null | undefined): RuntimeSnapshot {
  return {
    managed_services: (res?.managed_services ?? []).map((s) => ({
      ...s,
      depends_on: s.depends_on ?? [],
      sparkline: s.sparkline ?? [],
    })),
    unregistered: (res?.unregistered ?? []).map((u) => ({
      ...u,
      ports: u.ports ?? [],
    })),
    port_bands: (res?.port_bands ?? []).map((b) => ({ band: b.band, slots: b.slots ?? [] })),
    port_listeners: res?.port_listeners ?? undefined,
    conflict_ports: res?.conflict_ports ?? [],
    gate_violations: res?.gate_violations ?? [],
    port_diagnostics: res?.port_diagnostics ?? [],
    running_count: res?.running_count ?? 0,
    sampled_at: res?.sampled_at ?? "",
  };
}

/** Subscribes to a state push from the daemon; returns the unsubscribe function. */
export function onDesktopEvent<T>(name: string, callback: (data: T) => void): () => void {
  let active = true;
  let off: (() => void) | undefined;
  void ensureWailsRuntime().then(() => {
    if (!active) return;
    if (window.__berthBridgeOn) off = window.__berthBridgeOn(name, (data) => callback(data as T));
    else if (wailsEventsOn) off = wailsEventsOn(name, (event) => callback(event.data as T));
  });
  return () => { active = false; off?.(); };
}

export const berthApi = {
  getHeaderSummary: () => callDesktop<HeaderSummary>("GetHeaderSummary"),
  windowMinimise: () => callDesktop<void>("WindowMinimise"),
  windowToggleMaximise: () => callDesktop<boolean>("WindowToggleMaximise"),
  windowIsMaximised: () => callDesktop<boolean>("WindowIsMaximised"),
  closeMainWindow: () => callDesktop<void>("CloseMainWindow"),
  showMainWindowTarget: (navTarget: string) => callDesktop<void>("ShowMainWindowTarget", navTarget),
  hidePopover: () => callDesktop<void>("HidePopover"),
  resizePopover: (height: number) => callDesktop<void>("ResizePopover", height),
  setWindowTheme: (theme: "light" | "dark") => callDesktop<void>("SetWindowTheme", theme),
  setSamplingDemand: (windowVisible: boolean, activeWorkspace: string, processPaused: boolean) =>
    callDesktop<void>("SetSamplingDemand", windowVisible, activeWorkspace, processPaused),
  getStatusLayout: async () => normalizeStatusLayout(await callDesktop<Partial<StatusLayoutConfig>>("GetStatusLayout")),
  saveStatusLayout: async (cfg: StatusLayoutConfig) =>
    normalizeStatusLayout(await callDesktop<Partial<StatusLayoutConfig>>("SaveStatusLayout", cfg)),
  getPlugins: async () => normalizePlugins(await callDesktop<PluginState[] | null>("GetPlugins")),
  setPlugin: async (id: string, enabled: boolean | null, config: Record<string, unknown> | null) =>
    normalizePlugins(await callDesktop<PluginState[] | null>("SetPlugin", id, enabled, config)),
  getMonitor: (top = 0) => callDesktop<MonitorView>("GetMonitorSnapshot", top),
  openServiceLogWindow: (project: string, name: string, container: string, sinceStart: boolean) => callDesktop<void>("OpenServiceLogWindow", project, name, container, sinceStart),
  taskManager: () => callDesktop<import("./actions").TaskManagerSnapshot>("GetTaskManager"),
  refreshTaskManager: () => callDesktop<void>("RefreshTaskManager"),
  setTaskManagerVisible: (owner: string, visible: boolean) => callDesktop<void>("SetTaskManagerVisible", owner, visible),
  resetFloatPosition: () => callDesktop<void>("ResetFloatPosition"),
  getTrayPopover: async (): Promise<TrayPopoverSnapshot> => normalizeTray(await callDesktop<Partial<TrayPopoverSnapshot>>("GetTrayPopover")),
  legacyTrayShape: (res: Partial<TrayPopoverSnapshot>): TrayPopoverSnapshot => {
    return {
      connected: res.connected ?? true,
      cpu_pct: res.cpu_pct ?? 0,
      mem_pct: res.mem_pct ?? 0,
      vmmem_wsl_mb: res.vmmem_wsl_mb ?? 0,
      hot_free_gb: res.hot_free_gb ?? -1,
      running_services: res.running_services ?? [],
      top_unregistered: res.top_unregistered ?? [],
      trends: res.trends ?? [],
      primary_line: res.primary_line ?? "Berth",
      secondary_line: res.secondary_line ?? "",
      health_issues: res.health_issues ?? [],
    };
  },
  retryHealthSource: (source: string) => callDesktop<void>("RetryHealthSource", source),
  openLocalURL: (port: number) => callDesktop<void>("OpenLocalURL", port),
  openExternalURL: (url: string) => callDesktop<void>("OpenExternalURL", url),
  openDirectory: (dir: string) => callDesktop<void>("OpenDirectory", dir),

  planRelocation: (source: string, destination: string) => callDesktop<RelocationPlan>("PlanRelocation", source, destination),
  startRelocation: (plan: RelocationPlan, confirmed: boolean) => callDesktop<ActionRun>("StartRelocation", plan, confirmed),
  trashRelocationBackup: (operation: string) => callDesktop<void>("TrashRelocationBackup", operation),
  miseUse: (spec: string) => callDesktop<string>("MiseUse", spec, true),
  miseInstall: (spec: string) => callDesktop<string>("MiseInstall", spec),
  getAutostart: () => callDesktop<boolean>("GetAutostart"),
  saveAutostart: (enabled: boolean) => callDesktop<void>("SaveAutostart", enabled, true),
  getUpdaterSnapshot: () => callDesktop<UpdaterSnapshot>("GetUpdaterSnapshot"),
  setUpdaterPrefs: (prefs: UpdaterPrefs) => callDesktop<UpdaterSnapshot>("SetUpdaterPrefs", prefs),
  checkAppUpdate: (openWindow = false) => callDesktop<UpdaterSnapshot>("CheckForAppUpdate", openWindow),
  downloadAppUpdate: (expectedVersion: string, confirmed = true) =>
    callDesktop<void>("DownloadAppUpdate", expectedVersion, confirmed),
  cancelAppUpdateDownload: () => callDesktop<void>("CancelAppUpdateDownload"),
  skipAppUpdateVersion: (version: string) => callDesktop<UpdaterSnapshot>("SkipAppUpdateVersion", version),
  clearSkippedUpdateVersion: () => callDesktop<UpdaterSnapshot>("ClearSkippedUpdateVersion"),
  restartToApplyUpdate: (confirmed = true) => callDesktop<void>("RestartToApplyUpdate", confirmed),
  openUpdaterWindow: () => callDesktop<void>("OpenUpdaterWindow"),
  resizeUpdaterWindow: (width: number, height: number) => callDesktop<void>("ResizeUpdaterWindow", width, height),
  installMacCLISymlink: () => callDesktop<MacCLISymlinkStatus>("InstallMacCLISymlink", true),
  getMacPermissions: () => callDesktop<MacPermissionsSnapshot>("GetMacPermissions"),
  openMacSystemSettings: (pane: string) => callDesktop<void>("OpenMacSystemSettings", pane),
  getLocale: () => callDesktop<{ pref: LocalePref; effective: EffectiveLocale }>("GetLocale"),
  setLocale: (pref: LocalePref) => callDesktop<void>("SetLocale", pref),
  getAppearance: () => callDesktop<Appearance>("GetAppearance"),
  saveAppearance: (appearance: Appearance) => callDesktop<void>("SaveAppearance", { ...appearance, wallpaper: "" }),
  setWallpaper: (base64: string) => callDesktop<string>("SetWallpaper", base64),
  getStripStatus: () => callDesktop<StripStatus>("StripStatus"),
  getServiceStates: async () => normalizeRuntime({ managed_services: await callDesktop<RuntimeSnapshot["managed_services"]>("GetServiceStates") }).managed_services,
  getRuntime: async (fresh = false): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("GetRuntimeWorkspace", fresh)),
  startProject: async (projectID: string, services: string[], approveCommand: boolean): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("StartProject", projectID, services, approveCommand)),
  stopProject: async (projectID: string): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("StopProject", projectID)),
  stopService: async (projectID: string, serviceName: string): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("StopService", projectID, serviceName)),
  restartService: async (projectID: string, serviceName: string): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("RestartService", projectID, serviceName)),
  getServiceLogs: async (projectID: string, serviceName: string, limit = 200): Promise<string[]> => {
    const lines = await callDesktop<string[] | null>("GetServiceLogs", projectID, serviceName, limit);
    return lines ?? [];
  },
  stopUnregistered: async (id: ProcessIdentity): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("StopUnregistered", id)),
  adoptUnregistered: (projectName: string, localPath: string, serviceName: string, command: string, port: number) =>
    callDesktop<object>("AdoptUnregistered", projectName, localPath, serviceName, command, port),

  getVolumes: async () => (await callDesktop<DiskGauge[] | null>("GetVolumeOverview")) ?? [],
  getStorage: async (freshAudit = false, measureCaches = true): Promise<StorageWorkspaceRaw> => {
    const res = await callDesktop<Partial<StorageWorkspaceRaw>>("GetStorageWorkspace", freshAudit, measureCaches);
    const pl = res.placement;
    return {
      placement: {
        status: pl?.status ?? "ok",
        message: pl?.message ?? "",
        hot_root: pl?.hot_root ?? "",
        hot_free_gb: pl?.hot_free_gb ?? -1,
        min_free_gb: pl?.min_free_gb ?? 200,
        ask: pl?.ask ?? [],
        remind: pl?.remind ?? [],
        pending_restart: pl?.pending_restart ?? [],
        disks: pl?.disks ?? [],
        flows: pl?.flows ?? [],
        items: pl?.items ?? [],
        checked_at: pl?.checked_at ?? "",
        cached: pl?.cached ?? false,
      },
      volume_usage: res.volume_usage ?? [],
      scan_issues: res.scan_issues ?? {},
      scanned_at: res.scanned_at,
      tool_caches: res.tool_caches ?? [],
      toolchains: (res.toolchains ?? []).map((t) => ({ ...t, duplicates: t.duplicates ?? [] })),
      artifacts: (res.artifacts ?? []).map((g) => ({ ...g, entries: g.entries ?? [] })),
      docker: {
        available: res.docker?.available ?? false,
        unavailable_reason: res.docker?.unavailable_reason,
        containers: res.docker?.containers ?? [],
        images: (res.docker?.images ?? []).map((im) => ({
          ...im,
          tags: im.tags ?? [],
          container_refs: im.container_refs ?? [],
        })),
        volumes: (res.docker?.volumes ?? []).map((v) => ({
          ...v,
          container_refs: v.container_refs ?? [],
        })),
        build_cache: res.docker?.build_cache,
        notes: res.docker?.notes ?? [],
      },
      tasks: res.tasks ?? [],
      preflight: {
        blocked: res.preflight?.blocked ?? false,
        checks: res.preflight?.checks ?? [],
        software_list: res.preflight?.software_list ?? [],
      },
      relocation_backups: res.relocation_backups ?? [],
    };
  },
  applyPlacement: (
    accept: string[],
    decline: string[],
    hotRoot = "",
    minFreeGB = 0,
    oldCacheMode?: PlacementOldCacheMode,
  ) =>
    oldCacheMode && oldCacheMode !== "keep"
      ? callDesktop<PlacementAudit>("ApplyPlacementWithMode", accept, decline, hotRoot, minFreeGB, oldCacheMode)
      : callDesktop<PlacementAudit>("ApplyPlacement", accept, decline, hotRoot, minFreeGB),
  cleanUserPath: () => callDesktop<Record<string, string[] | boolean>>("CleanUserPath"),
  cleanUserEnvDuplicates: () => callDesktop<Record<string, string[]>>("CleanUserEnvDuplicates"),
  fixWSLConfig: () => callDesktop<Record<string, string[] | boolean>>("FixWSLConfig"),
  sampleMemory: (fresh = false) => callDesktop<MemorySample>("SampleMemory", fresh),
  /** 本机页轻量读取：只列容器，不连带磁盘审计、项目扫描和工具缓存测量。 */
  getDockerContainers: async (fresh = false): Promise<DockerInventory> => {
    const res = await callDesktop<Partial<DockerInventory>>("GetDockerContainers", fresh);
    return {
      available: res.available ?? false,
      unavailable_reason: res.unavailable_reason,
      containers: res.containers ?? [],
      images: [],
      volumes: [],
      notes: [],
    };
  },
  startRecycle: (items: { kind: string; target: string }[], confirmed: boolean, idle: boolean, disposable: boolean) =>
    callDesktop<ActionRun>("StartRecycle", items, confirmed, idle, disposable),

  getFleet: async (fresh = false): Promise<FleetResponseRaw> => {
    const res = await callDesktop<Partial<FleetResponseRaw>>("GetFleetWorkspace", fresh);
    return {
      projects: (res.projects ?? []).map((p) => ({ ...p, artifacts: p.artifacts ?? [] })),
      agents: res.agents ?? [],
      scan_roots: res.scan_roots ?? [],
    };
  },
  pickDirectory: (title: string, defaultDir = "") => callDesktop<string>("PickDirectory", title, defaultDir),
  pickExecutable: (title: string) => callDesktop<string>("PickExecutable", title),
  scanProjectFolder: async (dir: string): Promise<FolderScanResult> => {
    const res = await callDesktop<Partial<FolderScanResult>>("ScanProjectFolder", dir);
    return {
      root_dir: res.root_dir ?? dir,
      engine: res.engine ?? "fastwalk",
      is_single_project: Boolean(res.is_single_project),
      already_in_scan_roots: Boolean(res.already_in_scan_roots),
      candidates: (res.candidates ?? []).map((c) => ({
        ...c,
        manifests: c.manifests ?? [],
        preview_clues: c.preview_clues ?? [],
        port_clues: c.port_clues ?? [],
      })),
    };
  },
  importProjectDirs: (req: ImportDirsRequest) => callDesktop<object[]>("ImportProjectDirs", req),
  manageScanRoot: async (action: "add" | "remove", dir: string): Promise<string[]> =>
    (await callDesktop<string[] | null>("ManageScanRoot", action, dir)) ?? [],
  getDetectedAgents: async (): Promise<DetectedAgentPreset[]> =>
    (await callDesktop<DetectedAgentPreset[] | null>("GetDetectedAgents")) ?? [],
  inspectProject: async (dir: string): Promise<InspectFacts> => {
    const facts = await callDesktop<InspectFacts>("InspectProject", dir);
    return {
      ...facts,
      manifests: facts.manifests ?? [],
      scripts: facts.scripts ?? {},
      port_clues: facts.port_clues ?? [],
      preview_clues: facts.preview_clues ?? [],
      compose_clues: facts.compose_clues ?? [],
    };
  },
  getProjectGate: async (target: string, strict = false): Promise<GateCheckResponse> => {
    const raw = await callDesktop<Partial<GateCheckResponse>>("GetProjectGate", target, strict);
    return {
      ok: raw.ok ?? true,
      blocked_count: raw.blocked_count ?? 0,
      warn_count: raw.warn_count ?? 0,
      checked_at: raw.checked_at ?? "",
      reports: (raw.reports ?? []).map((r) => ({
        ...r,
        allowed_ports: r.allowed_ports ?? [],
        bound_resources: r.bound_resources ?? [],
        violations: r.violations ?? [],
        clues: r.clues
          ? {
              preview_clues: r.clues.preview_clues ?? [],
              compose_clues: r.clues.compose_clues ?? [],
              running_containers: r.clues.running_containers ?? [],
            }
          : undefined,
      })),
    };
  },
  saveProjectGate: (input: AdoptGateInput) => callDesktop<object>("SaveProjectGate", input),
  controlDockerContainer: async (ref: string, action: "stop" | "start" | "restart"): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("ControlDockerContainer", ref, action)),
  getDockerContainerLogs: async (ref: string, limit = 200, sinceStart = true): Promise<string[]> => {
    const lines = await callDesktop<string[] | null>("GetDockerContainerLogs", ref, limit, sinceStart);
    return lines ?? [];
  },
  importProjectService: (
    projectName: string,
    localPath: string,
    serviceName: string,
    command: string,
    port: number,
  ) => callDesktop<object>("ImportProjectService", projectName, localPath, serviceName, command, port),
  suggestProjectServices: async (dir: string): Promise<ServiceCandidate[]> =>
    (await callDesktop<ServiceCandidate[] | null>("SuggestProjectServices", dir)) ?? [],
  saveProjectService: (
    projectID: string,
    localPath: string,
    serviceName: string,
    spec: ServiceSpecInput,
    confirmed = true,
  ) => callDesktop<object>("SaveProjectService", projectID, localPath, serviceName, spec, confirmed),
  deleteProjectService: (projectID: string, serviceName: string, confirmed = true) =>
    callDesktop<object>("DeleteProjectService", projectID, serviceName, confirmed),
  adoptAndRestartService: async (
    identity: ProcessIdentity,
    projectName: string,
    localPath: string,
    serviceName: string,
    command: string,
    port: number,
    confirmed = true,
  ): Promise<RuntimeSnapshot> =>
    normalizeRuntime(
      await callDesktop<Partial<RuntimeSnapshot>>(
        "AdoptAndRestartService",
        identity,
        projectName,
        localPath,
        serviceName,
        command,
        port,
        confirmed,
      ),
    ),
  startProjectWithOverrides: async (
    projectID: string,
    services: string[],
    portOverrides: Record<string, number>,
    confirmed = true,
  ): Promise<RuntimeSnapshot> =>
    normalizeRuntime(
      await callDesktop<Partial<RuntimeSnapshot>>(
        "StartProjectWithOverrides",
        projectID,
        services,
        portOverrides,
        confirmed,
      ),
    ),
  trashProject: (dir: string) => callDesktop<JournalEntry>("TrashProject", dir),
  invokeAgent: (agentID: string, dir: string, reason: string) =>
    callDesktop<string>("InvokeExternalAgent", agentID, dir, reason),

  getSyncWorkspace: async (fresh = false): Promise<SyncWorkspaceRaw> => {
    const res = await callDesktop<Partial<SyncWorkspaceRaw>>("GetSyncWorkspace", fresh);
    return {
      explained: (res.explained ?? []).map((e) => ({ ...e, chain: e.chain ?? [] })),
      diagnostics: res.diagnostics ?? [],
      sync: {
        initialized: res.sync?.initialized ?? false,
        sync_dir: res.sync?.sync_dir ?? "",
        remote_url: res.sync?.remote_url,
        branch: res.sync?.branch,
        ahead: res.sync?.ahead ?? 0,
        behind: res.sync?.behind ?? 0,
        dirty_files: res.sync?.dirty_files ?? 0,
        has_conflict: res.sync?.has_conflict ?? false,
        last_commit_at: res.sync?.last_commit_at,
        secrets: res.sync?.secrets ?? [],
      },
      restore_plan: {
        mode: res.restore_plan?.mode ?? "plan",
        stages: res.restore_plan?.stages ?? [],
      },
      skills: {
        bundle_dir: res.skills?.bundle_dir ?? "",
        bin_dir: res.skills?.bin_dir ?? "",
        path_injected: res.skills?.path_injected ?? false,
        targets: res.skills?.targets ?? [],
      },
      journals: (res.journals ?? []).map((j) => ({ ...j, steps: j.steps ?? [] })),
    };
  },
  syncInit: (remote: string) => callDesktop<SyncStatus>("SyncInit", remote),
  inspectGitHubAuth: () => callDesktop<GitHubDeviceAuth>("InspectGitHubAuth"),
  startGitHubDeviceFlow: (purpose: DeviceFlowPurpose) => callDesktop<DeviceFlowSession>("StartGitHubDeviceFlow", purpose),
  cancelGitHubDeviceFlow: () => callDesktop<void>("CancelGitHubDeviceFlow"),
  revokeGitHubDeleteScope: () => callDesktop<void>("RevokeGitHubDeleteScope"),
  copyToClipboard: (text: string) => callDesktop<void>("CopyToClipboard", text),
  getExtPlugins: async (): Promise<ExtPluginMarketOverview> =>
    normalizeExtOverview(await callDesktop<Partial<ExtPluginMarketOverview>>("GetExtPlugins")),
  refreshExtPluginMarket: async (customURL = "", useMirror: boolean | null = null): Promise<ExtPluginMarketOverview> =>
    normalizeExtOverview(await callDesktop<Partial<ExtPluginMarketOverview>>("RefreshExtPluginMarket", customURL, useMirror)),
  setExtPlugin: async (idOrSource: string, enabled: boolean | null, customBin = "", downloadPortable = false): Promise<ExtPluginMarketOverview> =>
    normalizeExtOverview(await callDesktop<Partial<ExtPluginMarketOverview>>("SetExtPlugin", idOrSource, enabled, customBin, downloadPortable)),
  removeExtPlugin: async (id: string): Promise<ExtPluginMarketOverview> =>
    normalizeExtOverview(await callDesktop<Partial<ExtPluginMarketOverview>>("RemoveExtPlugin", id)),
  invokeExtPluginAction: (pluginID: string, actionID: string, params: Record<string, string>) =>
    callDesktop<void>("InvokeExtPluginAction", pluginID, actionID, params),
  loadExtPluginPage: (pluginID: string, theme: string) =>
    callDesktop<SandboxedPageBundle>("LoadExtPluginPage", pluginID, theme),
  listSSHHosts: async (): Promise<SSHHostView[]> =>
    (await callDesktop<SSHHostView[] | null>("ListSSHHosts")) ?? [],
  saveSSHHost: (entry: SSHHostEntry, secret = "") => callDesktop<SSHHostView>("SaveSSHHost", entry, secret),
  deleteSSHHost: (id: string) => callDesktop<void>("DeleteSSHHost", id),
  testSSHHost: (id: string) => callDesktop<SSHTestResult>("TestSSHHost", id),
  trustSSHHostKey: (id: string, planId: string, planDigest: string) =>
    callDesktop<void>("TrustSSHHostKey", id, planId, planDigest),
  execSSHHost: (id: string, command: string, confirmed = true) =>
    callDesktop<SSHExecResult>("ExecSSHHost", id, command, confirmed),
  execSSHStateful: (hostID: string, command: string, confirmed = true) =>
    callDesktop<import("./types").SSHStatefulExecResult>("ExecSSHStateful", hostID, command, confirmed),
  openSSHHostTerminal: (id: string) =>
    callDesktop<void>("OpenSSHHostTerminal", id),
  openSSHHostSystemTerminal: (id: string) =>
    callDesktop<void>("OpenSSHHostSystemTerminal", id),
  startSSHTerminal: (hostID: string, cols: number, rows: number, confirmed = true) =>
    callDesktop<SSHTerminalSession>("StartSSHTerminal", hostID, cols, rows, confirmed),
  startSSHContainerTerminal: (hostID: string, container: string, cols: number, rows: number, confirmed = true) =>
    callDesktop<SSHTerminalSession>("StartSSHContainerTerminal", hostID, container, cols, rows, confirmed),
  listSSHTerminals: async (): Promise<SSHTerminalSession[]> =>
    (await callDesktop<SSHTerminalSession[] | null>("ListSSHTerminals")) ?? [],
  attachSSHTerminal: (sessionID: string, cols: number, rows: number) =>
    callDesktop<import("./types").SSHTerminalAttachResult>("AttachSSHTerminal", sessionID, cols, rows),
  writeSSHTerminal: (sessionID: string, data: string) =>
    callDesktop<void>("WriteSSHTerminal", sessionID, data),
  resizeSSHTerminal: (sessionID: string, cols: number, rows: number) =>
    callDesktop<void>("ResizeSSHTerminal", sessionID, cols, rows),
  closeSSHTerminal: (sessionID: string) =>
    callDesktop<void>("CloseSSHTerminal", sessionID),
  openSSHTerminalWindow: (hostID: string) =>
    callDesktop<void>("OpenSSHTerminalWindow", hostID),
  openSSHWorkbenchWindow: (hostID: string, sideTab = "") =>
    callDesktop<void>("OpenSSHWorkbenchWindow", hostID, sideTab),
  openSSHSFTPWindow: (hostID: string) =>
    callDesktop<void>("OpenSSHSFTPWindow", hostID),
  openSSHMonitorWindow: () =>
    callDesktop<void>("OpenSSHMonitorWindow"),
  inspectSSHHostOps: async (hostID: string): Promise<SSHHostOpsSnapshot> => {
    const raw = await callDesktop<Partial<SSHHostOpsSnapshot>>("InspectSSHHostOps", hostID);
    return {
      host_id: raw.host_id ?? hostID,
      sampled_at: raw.sampled_at ?? "",
      services: raw.services ?? [],
      containers: raw.containers ?? [],
      ports: raw.ports ?? [],
    };
  },
  controlSSHHostUnit: (
    hostID: string,
    kind: "systemd" | "docker",
    action: "start" | "stop" | "restart" | "reload" | "enable" | "disable" | "rm",
    target: string,
    confirmed = true,
  ) => callDesktop<SSHExecResult>("ControlSSHHostUnit", hostID, kind, action, target, confirmed),
  renameSSHGroup: (oldGroup: string, newGroup: string, confirmed = true) =>
    callDesktop<number>("RenameSSHGroup", oldGroup, newGroup, confirmed),
  getSSHWorkspaceState: async (): Promise<import("./types").SSHWorkspaceState> => {
    const raw = await callDesktop<Partial<import("./types").SSHWorkspaceState>>("GetSSHWorkspaceState");
    return {
      schema: raw.schema ?? 1,
      tabs: raw.tabs ?? [],
      active_tab_id: raw.active_tab_id,
      side_open: raw.side_open ?? true,
      side_tab: raw.side_tab ?? "ops",
      persistent_tunnels: raw.persistent_tunnels ?? [],
    };
  },
  saveSSHWorkspaceState: (state: import("./types").SSHWorkspaceState) =>
    callDesktop<import("./types").SSHWorkspaceState>("SaveSSHWorkspaceState", state),
  inspectSSHRemotePanel: async (hostID: string): Promise<import("./types").SSHRemotePanelDetail> => {
    const raw = await callDesktop<Partial<import("./types").SSHRemotePanelDetail>>("InspectSSHRemotePanel", hostID);
    return {
      detected: Boolean(raw.detected),
      kind: raw.kind,
      label: raw.label,
      version: raw.version,
      base_dir: raw.base_dir,
      port: raw.port,
      entrance: raw.entrance,
      active: Boolean(raw.active),
      memory_mb: raw.memory_mb,
      suites: raw.suites ?? [],
      entry_note: raw.entry_note,
      tunnel_url: raw.tunnel_url,
      tunnel_local_port: raw.tunnel_local_port,
    };
  },
  controlSSHRemotePanel: (
    hostID: string,
    action: "tunnel_open" | "inspect_entry" | "stop_panel_only" | "start_panel",
    confirmed = true,
  ) => callDesktop<import("./types").SSHRemotePanelDetail>("ControlSSHRemotePanel", hostID, action, confirmed),
  getSSHHostAssets: async (hostID: string): Promise<import("./types").SSHHostAssetProfile> => {
    const raw = await callDesktop<Partial<import("./types").SSHHostAssetProfile>>("GetSSHHostAssets", hostID);
    return {
      extra_stack_dirs: raw.extra_stack_dirs ?? [],
      extra_site_files: raw.extra_site_files ?? [],
      extra_backup_paths: raw.extra_backup_paths ?? [],
      custom_sites: raw.custom_sites ?? [],
      custom_db_hooks: raw.custom_db_hooks ?? [],
    };
  },
  saveSSHHostAssets: (hostID: string, profile: import("./types").SSHHostAssetProfile, confirmed = true) =>
    callDesktop<import("./types").SSHHostAssetProfile>("SaveSSHHostAssets", hostID, profile, confirmed),
  discoverSSHAssetsWithAgent: (agentID: string, hostID: string, confirmed = true) =>
    callDesktop<ActionRun>("DiscoverSSHAssetsWithAgent", agentID, hostID, confirmed),
  listSSHComposeStacks: async (hostID: string): Promise<import("./types").SSHStacksOverview> => {
    const raw = await callDesktop<Partial<import("./types").SSHStacksOverview>>("ListSSHComposeStacks", hostID);
    return {
      docker_installed: Boolean(raw.docker_installed),
      compose_installed: Boolean(raw.compose_installed),
      stacks: (raw.stacks ?? []).map((st) => ({
        ...st,
        services: st.services ?? [],
        ports: st.ports ?? [],
      })),
      templates: raw.templates ?? [],
    };
  },
  readSSHComposeStackFiles: (hostID: string, stackDir: string) =>
    callDesktop<import("./types").SSHComposeStackFiles>("ReadSSHComposeStackFiles", hostID, stackDir),
  saveSSHComposeStackFiles: (
    hostID: string,
    stackDir: string,
    composePath: string,
    composeYAML: string,
    envContent: string,
    confirmed = true,
  ) =>
    callDesktop<SSHExecResult>(
      "SaveSSHComposeStackFiles",
      hostID,
      stackDir,
      composePath,
      composeYAML,
      envContent,
      confirmed,
    ),
  controlSSHComposeStack: (
    hostID: string,
    stackDir: string,
    action: "up" | "stop" | "restart" | "pull_up" | "down",
    confirmed = true,
  ) => callDesktop<SSHExecResult>("ControlSSHComposeStack", hostID, stackDir, action, confirmed),
  createSSHComposeStack: (
    hostID: string,
    name: string,
    dir: string,
    composeYAML: string,
    envContent: string,
    startNow = true,
    confirmed = true,
  ) => callDesktop<SSHExecResult>("CreateSSHComposeStack", hostID, name, dir, composeYAML, envContent, startNow, confirmed),
  pruneSSHDocker: (hostID: string, mode: "images" | "system", confirmed = true) =>
    callDesktop<SSHExecResult>("PruneSSHDocker", hostID, mode, confirmed),
  listSSHRemoteSites: async (hostID: string): Promise<import("./types").SSHSitesOverview> => {
    const raw = await callDesktop<Partial<import("./types").SSHSitesOverview>>("ListSSHRemoteSites", hostID);
    return {
      gateways: raw.gateways ?? [],
      sites: raw.sites ?? [],
    };
  },
  saveSSHRemoteSiteConfig: (hostID: string, configPath: string, engine: string, content: string, confirmed = true) =>
    callDesktop<SSHExecResult>("SaveSSHRemoteSiteConfig", hostID, configPath, engine, content, confirmed),
  createSSHReverseProxySite: (hostID: string, spec: import("./types").SSHReverseProxySpec, confirmed = true) =>
    callDesktop<SSHExecResult>("CreateSSHReverseProxySite", hostID, spec, confirmed),
  listSSHRemoteProcesses: async (hostID: string, sortBy: "cpu" | "mem" = "cpu"): Promise<import("./types").SSHRemoteProcessItem[]> =>
    (await callDesktop<import("./types").SSHRemoteProcessItem[] | null>("ListSSHRemoteProcesses", hostID, sortBy)) ?? [],
  killSSHRemoteProcess: (hostID: string, pid: number, signal: "TERM" | "KILL" = "TERM", confirmed = true) =>
    callDesktop<SSHExecResult>("KillSSHRemoteProcess", hostID, pid, signal, confirmed),
  inspectSSHRemoteFirewall: async (hostID: string): Promise<import("./types").SSHFirewallOverview> => {
    const raw = await callDesktop<Partial<import("./types").SSHFirewallOverview>>("InspectSSHRemoteFirewall", hostID);
    return {
      backend: raw.backend ?? "none",
      active: Boolean(raw.active),
      ssh_port: raw.ssh_port ?? 22,
      rules: raw.rules ?? [],
    };
  },
  applySSHFirewallRule: async (
    hostID: string,
    op: "allow" | "deny" | "delete" | "enable",
    portSpec: string,
    proto = "tcp",
    ruleNum = 0,
    confirmed = true,
  ): Promise<import("./types").SSHFirewallOverview> => {
    const raw = await callDesktop<Partial<import("./types").SSHFirewallOverview>>(
      "ApplySSHFirewallRule",
      hostID,
      op,
      portSpec,
      proto,
      ruleNum,
      confirmed,
    );
    return {
      backend: raw.backend ?? "none",
      active: Boolean(raw.active),
      ssh_port: raw.ssh_port ?? 22,
      rules: raw.rules ?? [],
    };
  },
  applySSHSystemTuning: (
    hostID: string,
    action: "enable_bbr" | "configure_swap" | "set_timezone" | "set_hostname" | "clean_system" | "reboot",
    value = "",
    confirmed = true,
  ) => callDesktop<SSHExecResult>("ApplySSHSystemTuning", hostID, action, value, confirmed),
  searchSSHRemoteFiles: async (hostID: string, rootDir: string, keyword: string): Promise<import("./types").SSHRemoteFileEntry[]> =>
    (await callDesktop<import("./types").SSHRemoteFileEntry[] | null>("SearchSSHRemoteFiles", hostID, rootDir, keyword)) ?? [],
  listSSHRemoteCronJobs: async (hostID: string): Promise<import("./types").SSHRemoteCronItem[]> =>
    (await callDesktop<import("./types").SSHRemoteCronItem[] | null>("ListSSHRemoteCronJobs", hostID)) ?? [],
  mutateSSHRemoteCronJob: async (
    hostID: string,
    op: "add" | "update" | "toggle" | "delete",
    index: number,
    schedule: string,
    command: string,
    confirmed = true,
  ): Promise<import("./types").SSHRemoteCronItem[]> =>
    (await callDesktop<import("./types").SSHRemoteCronItem[] | null>(
      "MutateSSHRemoteCronJob",
      hostID,
      op,
      index,
      schedule,
      command,
      confirmed,
    )) ?? [],
  listSSHBackupPolicies: async (): Promise<import("./types").SSHBackupPolicy[]> =>
    ((await callDesktop<import("./types").SSHBackupPolicy[] | null>("ListSSHBackupPolicies")) ?? []).map((p) => ({
      ...p,
      include_stacks: p.include_stacks ?? [],
      include_sites: p.include_sites ?? [],
      extra_paths: p.extra_paths ?? [],
    })),
  saveSSHBackupPolicy: (policy: import("./types").SSHBackupPolicy, confirmed = true) =>
    callDesktop<import("./types").SSHBackupPolicy>("SaveSSHBackupPolicy", policy, confirmed),
  deleteSSHBackupPolicy: (policyID: string, confirmed = true) =>
    callDesktop<void>("DeleteSSHBackupPolicy", policyID, confirmed),
  listSSHBackupSnapshots: async (policyID: string): Promise<import("./types").SSHBackupSnapshot[]> =>
    (await callDesktop<import("./types").SSHBackupSnapshot[] | null>("ListSSHBackupSnapshots", policyID)) ?? [],
  runSSHBackupNow: (policyID: string, confirmed = true) =>
    callDesktop<ActionRun>("RunSSHBackupNow", policyID, confirmed),
  restoreSSHBackupSnapshot: (policyID: string, snapshotID: string, targetHostID = "", confirmed = true) =>
    callDesktop<ActionRun>("RestoreSSHBackupSnapshot", policyID, snapshotID, targetHostID, confirmed),
  inspectSSHMigrationCandidate: async (sourceHostID: string): Promise<import("./types").SSHMigrationCandidate> => {
    const raw = await callDesktop<Partial<import("./types").SSHMigrationCandidate>>(
      "InspectSSHMigrationCandidate",
      sourceHostID,
    );
    return {
      host_id: raw.host_id ?? sourceHostID,
      host_name: raw.host_name ?? sourceHostID,
      primary_ip: raw.primary_ip,
      stacks: (raw.stacks ?? []).map((s) => ({ ...s, services: s.services ?? [], ports: s.ports ?? [] })),
      sites: raw.sites ?? [],
      db_containers: raw.db_containers ?? [],
      cron_count: raw.cron_count ?? 0,
    };
  },
  runSSHHostMigration: (spec: import("./types").SSHMigrationSpec, confirmed = true) =>
    callDesktop<ActionRun>("RunSSHHostMigration", spec, confirmed),
  generateProjectReleaseTemplate: (projectID: string, templateKind: string, hostIDs: string[]) =>
    callDesktop<string>("GenerateProjectReleaseTemplate", projectID, templateKind, hostIDs),
  rollbackProjectRemoteRelease: (
    projectID: string,
    hostID: string,
    prevPath: string,
    rollbackCmd: string,
    confirmed = true,
  ) => callDesktop<ActionRun>("RollbackProjectRemoteRelease", projectID, hostID, prevPath, rollbackCmd, confirmed),
  pickAndImportSSHKey: (hostHint = "") =>
    callDesktop<SSHImportedKeyResult | null>("PickAndImportSSHKey", hostHint),
  importSSHKeyContent: (fileName: string, rawContent: string, hostHint = "") =>
    callDesktop<SSHImportedKeyResult>("ImportSSHKeyContent", fileName, rawContent, hostHint),
  discoverSSHConfigHosts: async (): Promise<SSHConfigCandidate[]> =>
    (await callDesktop<SSHConfigCandidate[] | null>("DiscoverSSHConfigHosts")) ?? [],
  previewSync: (direction: SyncDirection) => callDesktop<SyncPreview>("PreviewSync", direction),
  startSync: (direction: SyncDirection, digest: string, confirmed: boolean) => callDesktop<ActionRun>("StartSync", direction, digest, confirmed),
  undoSyncPull: () => callDesktop<SyncStatus>("UndoSyncPull"),
  importRules: (name: string, raw: string) => callDesktop<void>("ImportRules", name, raw),
  exportSchema: (kind: "rules" | "project") => callDesktop<string>("ExportSchema", kind),
  cloneRepository: (remote: string, root: string) => callDesktop<string>("CloneRepository", remote, root),
  inspectGitWorkspace: (dir: string) => callDesktop<GitWorkspace>("InspectGitWorkspace", dir),
  repairGitFiles: (dir: string, paths: string[]) => callDesktop<GitWorkspace>("RepairGitFiles", dir, paths),
  commitProject: (dir: string, paths: string[], message: string) => callDesktop<string>("CommitProject", dir, paths, message),
  syncProjectGit: (dir: string, direction: SyncDirection) => callDesktop<string>("SyncProjectGit", dir, direction),
  setKeyringSecret: (name: string, value: string) => callDesktop<void>("SetKeyringSecret", name, value),
  startRestore: (confirmed: boolean) => callDesktop<ActionRun>("StartRestore", confirmed),
  injectSkill: (targets: string[], includePath: boolean) =>
    callDesktop<SkillStatus>("InjectSkill", targets, includePath),
  ejectSkill: (targets: string[]) => callDesktop<SkillStatus>("EjectSkill", targets),
  rollbackJournal: (opID: string) => callDesktop<JournalEntry>("RollbackJournal", opID),
  listJournals: async (): Promise<JournalEntry[]> =>
    ((await callDesktop<JournalEntry[] | null>("ListJournals")) ?? []).map((j) => ({ ...j, steps: j.steps ?? [] })),

  openToolWindow: (key: string, urlPath: string, title: string, width = 561, height = 621, stealFocus = true) =>
    callDesktop<void>("OpenToolWindow", key, urlPath, title, width, height, stealFocus),
  subscribeServiceLog: async (key: string, projectID: string, service: string, containerRef = "", sinceStart = true): Promise<string[]> =>
    (await callDesktop<string[] | null>("SubscribeServiceLog", key, projectID, service, containerRef, sinceStart)) ?? [],
  unsubscribeServiceLog: (key: string) => callDesktop<void>("UnsubscribeServiceLog", key),
  startDeepVolumeScan: (mount: string) => callDesktop<ActionRun>("StartDeepVolumeScan", mount),
  getSSHPoolStats: () => callDesktop<import("./types").SSHPoolStats>("GetSSHPoolStats"),
  getCachedSSHProbes: async (): Promise<Record<string, import("./types").SSHHostProbe>> =>
    (await callDesktop<Record<string, import("./types").SSHHostProbe> | null>("GetCachedSSHProbes")) ?? {},
  probeSSHHost: (id: string) => callDesktop<import("./types").SSHHostProbe>("ProbeSSHHost", id),
  grantSSHSessionApproval: (minutes = 30, scope = "session") =>
    scope && scope !== "session"
      ? callDesktop<import("./types").SSHPoolStats>("GrantSSHSessionApprovalScoped", minutes, scope, true)
      : callDesktop<import("./types").SSHPoolStats>("GrantSSHSessionApproval", minutes, true),
  revokeSSHSessionApproval: (scope = "") =>
    scope
      ? callDesktop<import("./types").SSHPoolStats>("RevokeSSHSessionApprovalScope", scope)
      : callDesktop<import("./types").SSHPoolStats>("RevokeSSHSessionApproval"),
  deploySSHManagedKey: (hostID: string) => callDesktop<SSHHostView>("DeploySSHManagedKey", hostID, true),
  getRemoteRecipes: async () => (await callDesktop<import("./types").RemoteRecipeSpec[] | null>("GetRemoteRecipes")) ?? [],
  runRemoteRecipe: (hostID: string, recipeID: string, command: string, params: Record<string, string>, confirmed = true) =>
    callDesktop<ActionRun>("RunRemoteRecipe", hostID, recipeID, command, params, confirmed),
  rollbackRemoteRecipe: (hostID: string, recipeID: string, params: Record<string, string>, confirmed = true) =>
    callDesktop<ActionRun>("RollbackRemoteRecipe", hostID, recipeID, params, confirmed),
  listSSHRemoteDir: async (hostID: string, remotePath = "."): Promise<import("./types").SSHRemoteDirListing> => {
    const raw = await callDesktop<Partial<import("./types").SSHRemoteDirListing>>("ListSSHRemoteDir", hostID, remotePath);
    return {
      host_id: raw.host_id ?? hostID,
      path: raw.path ?? remotePath,
      entries: raw.entries ?? [],
    };
  },
  readSSHRemoteFile: (hostID: string, remotePath: string) =>
    callDesktop<import("./types").SSHRemoteFileContent>("ReadSSHRemoteFile", hostID, remotePath),
  writeSSHRemoteFile: (hostID: string, remotePath: string, content: string, backup = true, confirmed = true) =>
    callDesktop<import("./types").SSHRemoteTransferResult>("WriteSSHRemoteFile", hostID, remotePath, content, backup, confirmed),
  pickAndUploadSSHFile: (hostID: string, remoteDir: string, backup = true) =>
    callDesktop<import("./types").SSHRemoteTransferResult | null>("PickAndUploadSSHFile", hostID, remoteDir, backup),
  pickAndDownloadSSHFile: (hostID: string, remotePath: string) =>
    callDesktop<import("./types").SSHRemoteTransferResult | null>("PickAndDownloadSSHFile", hostID, remotePath),
  mkdirSSHRemote: (hostID: string, remotePath: string, confirmed = true) =>
    callDesktop<string>("MkdirSSHRemote", hostID, remotePath, confirmed),
  renameSSHRemote: (hostID: string, oldPath: string, newPath: string, confirmed = true) =>
    callDesktop<string>("RenameSSHRemote", hostID, oldPath, newPath, confirmed),
  removeSSHRemote: (hostID: string, remotePath: string, confirmed = true) =>
    callDesktop<void>("RemoveSSHRemote", hostID, remotePath, confirmed),
  chmodSSHRemote: (hostID: string, remotePath: string, modeOctal: string, confirmed = true) =>
    callDesktop<void>("ChmodSSHRemote", hostID, remotePath, modeOctal, confirmed),
  uploadSSHFileDirect: (hostID: string, localPath: string, remotePath: string, backup = true, confirmed = true) =>
    callDesktop<import("./types").SSHRemoteTransferResult>("UploadSSHFileDirect", hostID, localPath, remotePath, backup, confirmed),
  downloadSSHFileDirect: (hostID: string, remotePath: string, localPath: string, confirmed = true) =>
    callDesktop<import("./types").SSHRemoteTransferResult>("DownloadSSHFileDirect", hostID, remotePath, localPath, confirmed),
  pushAndRunSSHScript: (hostID: string, localPath: string, remoteDest = "", postCommand = "", confirmed = true) =>
    callDesktop<ActionRun>("PushAndRunSSHScript", hostID, localPath, remoteDest, postCommand, confirmed),
  suggestSSHHighPort: (hostID: string) =>
    callDesktop<number>("SuggestSSHHighPort", hostID),
  applySSHHardening: (opts: import("./types").SSHHardeningOptions, confirmed = true) =>
    callDesktop<import("./types").SSHHardeningResult>("ApplySSHHardening", opts, confirmed),
  finalizeSSHHardening: (hostID: string, newPort: number, disablePassword: boolean, confirmed = true) =>
    callDesktop<import("./types").SSHHardeningResult>("FinalizeSSHHardening", hostID, newPort, disablePassword, confirmed),
  revertSSHHardening: (hostID: string, confirmed = true) =>
    callDesktop<import("./types").SSHHardeningResult>("RevertSSHHardening", hostID, confirmed),
  saveSSHSudoPassword: (hostID: string, password: string, confirmed = true) =>
    callDesktop<void>("SaveSSHSudoPassword", hostID, password, confirmed),
  listSSHTunnels: async (): Promise<import("./types").SSHTunnelView[]> =>
    (await callDesktop<import("./types").SSHTunnelView[] | null>("ListSSHTunnels")) ?? [],
  startSSHTunnel: (spec: import("./types").SSHTunnelSpec, confirmed = true) =>
    callDesktop<import("./types").SSHTunnelView>("StartSSHTunnel", spec, confirmed),
  stopSSHTunnel: (id: string) =>
    callDesktop<void>("StopSSHTunnel", id),
  listSSHManagedKeys: async (): Promise<import("./types").SSHManagedKeyInfo[]> =>
    (await callDesktop<import("./types").SSHManagedKeyInfo[] | null>("ListSSHManagedKeys")) ?? [],
  listSSHKnownHosts: async (): Promise<import("./types").SSHKnownHostEntryView[]> =>
    (await callDesktop<import("./types").SSHKnownHostEntryView[] | null>("ListSSHKnownHosts")) ?? [],
  removeSSHKnownHost: (lineNumber: number, fingerprint: string, confirmed = true) =>
    callDesktop<void>("RemoveSSHKnownHost", lineNumber, fingerprint, confirmed),
  listLocalDirectory: async (dirPath = ""): Promise<import("./types").LocalDirListing> => {
    const raw = await callDesktop<Partial<import("./types").LocalDirListing>>("ListLocalDirectory", dirPath);
    return {
      path: raw.path ?? dirPath,
      parent: raw.parent,
      roots: raw.roots ?? [],
      entries: raw.entries ?? [],
    };
  },
  createLocalDirectory: (dirPath: string, confirmed = true) =>
    callDesktop<string>("CreateLocalDirectory", dirPath, confirmed),
  renameLocalEntry: (oldPath: string, newPath: string, confirmed = true) =>
    callDesktop<string>("RenameLocalEntry", oldPath, newPath, confirmed),
  trashLocalEntry: (targetPath: string, confirmed = true) =>
    callDesktop<void>("TrashLocalEntry", targetPath, confirmed),
  getOpenersOverview: () => callDesktop<import("./types").OpenersOverview>("GetOpenersOverview"),
  saveOpenersPreference: (pref: import("./types").OpenersPreference, custom: import("./types").OpenerSpec[] | null = null) =>
    callDesktop<import("./types").OpenersOverview>("SaveOpenersPreference", pref, custom, true),
  launchOpener: (openerID: string, projectID: string, path: string, line = 0, hostID = "", url = "") =>
    callDesktop<void>("LaunchOpener", openerID, projectID, path, line, hostID, url),
  getActivityPolicy: () => callDesktop<import("./types").EffectiveActivityPolicy>("GetActivityPolicy"),
  saveActivityPolicy: (policy: Record<string, unknown>) =>
    callDesktop<import("./types").EffectiveActivityPolicy>("SaveActivityPolicy", policy, true),
  getIgnoredPatterns: async () => (await callDesktop<string[] | null>("GetIgnoredProcessPatterns")) ?? [],
  setIgnoredPatterns: async (patterns: string[]) =>
    (await callDesktop<string[] | null>("SetIgnoredProcessPatterns", patterns, true)) ?? [],
  setProjectArchived: (projectID: string, archived: boolean) =>
    callDesktop<void>("SetProjectArchived", projectID, archived, true),
  deleteProjectLifecycle: (opts: import("./types").DeleteProjectOptions) =>
    callDesktop<ActionRun>("DeleteProjectLifecycle", opts),
  listManagedGitHubRepos: (owner = "", limit = 80) =>
    callDesktop<GitHubRepoItem[]>("ListManagedGitHubRepos", owner, limit),
  listStarredGitHubRepos: (limit = 80) =>
    callDesktop<import("./types").StarredRepoItem[]>("ListStarredGitHubRepos", limit),
  getGitHubRepoReadme: (repo: string) =>
    callDesktop<import("./types").GitHubRepoReadme>("GetGitHubRepoReadme", repo),
  mutateRemoteGitHubRepo: (repo: string, op: string, value = "") =>
    callDesktop<void>("MutateRemoteGitHubRepo", repo, op, value, true),
  checkAllConfigs: async () =>
    (await callDesktop<import("./types").ConfigDiagnostic[] | null>("CheckAllConfigs")) ?? [],
  getProjectGitGraph: async (projectDir: string, branch = "", limit = 40, skip = 0): Promise<GitCommitNode[]> => {
    if (skip > 0) {
      return (await callDesktop<GitCommitNode[] | null>("GetProjectGitGraphPage", projectDir, branch, limit, skip)) ?? [];
    }
    return (await callDesktop<GitCommitNode[] | null>("GetProjectGitGraph", projectDir, branch, limit)) ?? [];
  },
  getProjectGitCommit: async (projectDir: string, hash: string): Promise<GitCommitDetail> => {
    const raw = await callDesktop<Partial<GitCommitDetail>>("GetProjectGitCommit", projectDir, hash);
    return {
      hash: raw.hash ?? hash,
      short_hash: raw.short_hash ?? hash.slice(0, 7),
      parents: raw.parents ?? [],
      refs: raw.refs ?? [],
      subject: raw.subject ?? "",
      body: raw.body,
      author: raw.author ?? "",
      email: raw.email ?? "",
      timestamp: raw.timestamp ?? "",
      files: raw.files ?? [],
      patch: raw.patch ?? "",
      truncated: raw.truncated,
    };
  },
  openGitDiffWindow: (projectDir: string, hash: string, title = "") =>
    callDesktop<void>("OpenGitDiffWindow", projectDir, hash, title),
  openProjectWindow: (projectID: string, title = "", tab = "") => {
    const pid = projectID.trim();
    const label = title.trim() || pid;
    const qs = new URLSearchParams({ view: "project", id: pid, title: label });
    if (tab.trim()) qs.set("tab", tab.trim());
    const key = `project-${pid.replace(/[^a-zA-Z0-9_-]/g, "_") || "default"}`;
    return callDesktop<void>("OpenToolWindow", key, `/?${qs.toString()}`, t("common.win.project", { name: label }), 1181, 781, true);
  },
  openGitWorkbenchWindow: (projectID: string, projectDir: string, branch = "", title = "") => {
    const label = title.trim() || projectID.trim() || projectDir;
    const qs = new URLSearchParams({ view: "git-workbench", dir: projectDir.trim(), title: label });
    if (projectID.trim()) qs.set("id", projectID.trim());
    if (branch.trim()) qs.set("branch", branch.trim());
    const keySource = (projectID.trim() || projectDir.trim()).replace(/[^a-zA-Z0-9_-]/g, "_").slice(-36) || "default";
    return callDesktop<void>("OpenToolWindow", `git-wb-${keySource}`, `/?${qs.toString()}`, t("common.win.gitWorkbench", { name: label }), 1281, 821, true);
  },
  openProjectDBWindow: (projectID: string, projectDir: string, title = "") => {
    const label = title.trim() || projectID.trim() || projectDir;
    const qs = new URLSearchParams({ view: "project-db", dir: projectDir.trim(), title: label });
    if (projectID.trim()) qs.set("id", projectID.trim());
    const keySource = (projectID.trim() || projectDir.trim()).replace(/[^a-zA-Z0-9_-]/g, "_").slice(-36) || "default";
    return callDesktop<void>("OpenToolWindow", `project-db-${keySource}`, `/?${qs.toString()}`, t("common.win.projectDb", { name: label }), 1121, 741, true);
  },
  syncMainWindowRightPane: (open: boolean, paneWidth: number) =>
    callDesktop<void>("SyncMainWindowRightPane", open, paneWidth),
  openSSHHostWindow: (hostID: string, title = "", tab = "") => {
    const hid = hostID.trim();
    const label = title.trim() || hid;
    const qs = new URLSearchParams({ view: "host", id: hid, title: label });
    if (tab.trim()) qs.set("tab", tab.trim());
    const key = `host-${hid.replace(/[^a-zA-Z0-9_-]/g, "_") || "default"}`;
    return callDesktop<void>("OpenToolWindow", key, `/?${qs.toString()}`, t("common.win.host", { name: label }), 1241, 821, true);
  },
  openSSHBackupWindow: (hostID = "") => {
    const qs = new URLSearchParams({ view: "ssh-backup" });
    if (hostID.trim()) qs.set("host", hostID.trim());
    return callDesktop<void>("OpenToolWindow", "ssh-backup", `/?${qs.toString()}`, t("common.win.sshBackup"), 1181, 781, true);
  },
  openSSHNetworkWindow: (hostID = "") => {
    const qs = new URLSearchParams({ view: "ssh-network" });
    if (hostID.trim()) qs.set("host", hostID.trim());
    return callDesktop<void>("OpenToolWindow", "ssh-network", `/?${qs.toString()}`, t("common.win.sshNetwork"), 1081, 741, true);
  },
  openSpaceWindow: (tab: "volumes" | "recycle" = "volumes") => {
    const qs = new URLSearchParams({ view: "space", tab });
    return callDesktop<void>("OpenToolWindow", "space-explorer", `/?${qs.toString()}`, t("common.win.space"), 1181, 781, true);
  },
  openPortsWindow: () =>
    callDesktop<void>("OpenToolWindow", "machine-ports", "/?view=ports", t("common.win.ports"), 1041, 721, true),
  openDockerWindow: () =>
    callDesktop<void>("OpenToolWindow", "machine-docker", "/?view=docker", t("common.win.docker"), 1121, 761, true),
  inspectProjectDatabase: async (projectDir: string): Promise<DBOverview> => {
    const raw = await callDesktop<Partial<DBOverview>>("InspectProjectDatabase", projectDir);
    return {
      configured: Boolean(raw.configured),
      driver: raw.driver ?? "",
      target_summary: raw.target_summary ?? "",
      source_file: raw.source_file ?? "",
      tables: (raw.tables ?? []).map((t) => ({ ...t, columns: t.columns ?? [] })),
      error: raw.error,
    };
  },
  previewProjectDatabaseTable: async (
    projectDir: string,
    schemaName: string,
    tableName: string,
    limit = 50,
    offset = 0,
  ): Promise<DBTablePreview> => {
    const raw =
      offset > 0
        ? await callDesktop<Partial<DBTablePreview>>(
            "PreviewProjectDatabaseTablePage",
            projectDir,
            schemaName,
            tableName,
            limit,
            offset,
          )
        : await callDesktop<Partial<DBTablePreview>>(
            "PreviewProjectDatabaseTable",
            projectDir,
            schemaName,
            tableName,
            limit,
          );
    return {
      schema: raw.schema ?? schemaName,
      table: raw.table ?? tableName,
      columns: raw.columns ?? [],
      rows: raw.rows ?? [],
      truncated: Boolean(raw.truncated),
    };
  },
  getGitFileDiff: (projectDir: string, relPath: string, staged: boolean) =>
    callDesktop<import("./types").GitFileDiffResult>("GetGitFileDiff", projectDir, relPath, staged),
  stageGitFiles: (projectDir: string, paths: string[]) =>
    callDesktop<void>("StageGitFiles", projectDir, paths, true),
  unstageGitFiles: (projectDir: string, paths: string[]) =>
    callDesktop<void>("UnstageGitFiles", projectDir, paths, true),
  discardGitFiles: (projectDir: string, paths: string[]) =>
    callDesktop<void>("DiscardGitFiles", projectDir, paths, true),
  commitStagedGit: (projectDir: string, message: string, amend = false) =>
    callDesktop<string>("CommitStagedGit", projectDir, message, amend, true),
  listGitBranches: async (projectDir: string) =>
    (await callDesktop<import("./types").GitBranchInfo[] | null>("ListGitBranches", projectDir)) ?? [],
  checkoutGitBranch: (projectDir: string, branch: string, create = false, startPoint = "") =>
    callDesktop<void>("CheckoutGitBranch", projectDir, branch, create, startPoint, true),
  deleteGitBranch: (projectDir: string, branch: string, force = false) =>
    callDesktop<void>("DeleteGitBranch", projectDir, branch, force, true),
  listGitStashes: async (projectDir: string) =>
    (await callDesktop<import("./types").GitStashEntry[] | null>("ListGitStashes", projectDir)) ?? [],
  stashGitChanges: (projectDir: string, message: string, includeUntracked = true) =>
    callDesktop<void>("StashGitChanges", projectDir, message, includeUntracked, true),
  applyGitStash: (projectDir: string, ref: string, op: "apply" | "pop" | "drop") =>
    callDesktop<void>("ApplyGitStash", projectDir, ref, op, true),
  listProjectWorktrees: async (projectIDOrDir: string) =>
    (await callDesktop<import("./types").WorktreeInfo[] | null>("ListProjectWorktrees", projectIDOrDir)) ?? [],
  createProjectWorktree: (projectIDOrDir: string, opts: import("./types").CreateWorktreeOptions) =>
    callDesktop<import("./types").WorktreeInfo>("CreateProjectWorktree", projectIDOrDir, opts, true),
  removeProjectWorktree: (projectIDOrDir: string, worktreePath: string, deleteBranch = false, force = false) =>
    callDesktop<void>("RemoveProjectWorktree", projectIDOrDir, worktreePath, deleteBranch, force, true),
  detachWorktreeSharedDir: (worktreePath: string, relDir: string) =>
    callDesktop<void>("DetachWorktreeSharedDir", worktreePath, relDir, true),
  pruneProjectWorktrees: (projectIDOrDir: string) =>
    callDesktop<void>("PruneProjectWorktrees", projectIDOrDir, true),
  saveWorktreePolicy: (policy: import("./types").WorktreePolicySpec) =>
    callDesktop<import("./types").EffectiveWorktreePolicy>("SaveWorktreePolicy", policy, true),
  saveGitHubPolicy: (policy: import("./types").GitHubPolicySpec) =>
    callDesktop<import("./types").EffectiveGitHubPolicy>("SaveGitHubPolicy", policy, true),
  saveProjectWorktree: (projectID: string, spec: import("./types").ProjectWorktreeSpec) =>
    callDesktop<unknown>("SaveProjectWorktree", projectID, spec, true),
  reloadAllConfigs: async () =>
    (await callDesktop<import("./types").ConfigDiagnostic[] | null>("ReloadAllConfigs")) ?? [],
};

export type { TreemapNode };
import type { ActionPreview, ActionRequest, ActionRun, ApprovalRequest, LogLine, ProjectBackup, ProjectExtensionKind, ProjectExtensions, Worktree } from "./actions";
export const actionApi = {
  extensions: (id: string) => callDesktop<ProjectExtensions>("GetProjectExtensions", id),
  read: (project: string, kind: ProjectExtensionKind, id: string) => callDesktop<string>("ReadProjectExtension", project, kind, id),
  attributionPreview: (project: string, raw: string) => callDesktop<{ matches: string[]; conflicts: string[] }>("PreviewProjectAttribution", project, raw),
  save: (project_id: string, kind: ProjectExtensionKind, id: string, toml: string) => callDesktop<string>("SaveProjectExtension", { project_id, kind, id, toml }),
  trees: (id: string) => callDesktop<Worktree[]>("GetProjectWorktrees", id),
  changeTree: (project_id: string, worktree_id: string, directory: string, ref: string, archive: boolean) => callDesktop<Worktree[]>("ChangeProjectWorktree", { project_id, worktree_id, directory, ref, confirm: { confirmed: true } }, archive),
  backups: (id: string, tree: string) => callDesktop<ProjectBackup[]>("GetProjectBackups", id, tree),
  openBackup: (project: string, tree: string, id: string) => callDesktop<void>("OpenProjectBackup", project, tree, id),
  runs: async (id = "") => (await callDesktop<ActionRun[] | null>("GetProjectActionRuns", id)) ?? [],
  run: (id: string) => callDesktop<ActionRun>("GetProjectAction", id),
  cancel: (runID: string) => callDesktop<void>("CancelActionRun", runID),
  logs: (id: string, cursor: number) => callDesktop<{ lines: LogLine[]; next_cursor: number }>("GetProjectActionLogs", id, cursor, 100),
  preview: (req: ActionRequest) => callDesktop<ActionPreview>("PreviewProjectAction", req),
  start: (req: ActionRequest) => callDesktop<ActionRun>("StartProjectAction", req),
  show: (id = "") => callDesktop<void>("OpenAgentActivity", id),
  logPlugin: (run: string, plugin: string, action: string) => callDesktop<void>("OpenActionLogPlugin", run, plugin, action),
  approvals: async () => (await callDesktop<ApprovalRequest[] | null>("ListPendingApprovals")) ?? [],
  resolveApproval: (id: string, approved: boolean, sessionMinutes = 0) =>
    callDesktop<ActionRun>("ResolvePendingApproval", id, approved, sessionMinutes, true),
};
