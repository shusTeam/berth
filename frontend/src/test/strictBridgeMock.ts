import { vi } from "vitest";
import { loadDesktopContract } from "./contractLoader";

export type BridgeHandler = (args: ReadonlyArray<unknown>) => unknown | Promise<unknown>;

export interface StrictDesktopMockOptions {
  /** 方法级桩映射：键必须是 Go `desktop.Service` 真实导出方法名。 */
  handlers?: Record<string, BridgeHandler>;
  /** 允许对特定只读/初始化方法回退到基础默认值；设为 false 时任何未桩方法都立即抛错。 */
  includeBaseStoreHandlers?: boolean;
  /** 如果传了 true，允许未在 handlers 中的已注册后端方法返回 undefined；默认严格抛错。 */
  allowUnhandledBackendMethod?: boolean;
}

export function createBaseStoreHandlers(): Record<string, BridgeHandler> {
  return {
    GetHeaderSummaryForWindow: () => ({
      version: "1.0.0",
      platform: "windows",
      running_count: 0,
      unreg_count: 0,
      conflict_count: 0,
      hot_free_gb: 120,
      min_free_gb: 20,
      placement_state: "ok",
      sync_ready: false,
      sync_ahead: 0,
      sync_behind: 0,
      config_error_cnt: 0,
      health_issues: [],
    }),
    GetAppearance: () => ({
      accent: "",
      text_size: 100,
      blur: 0,
      veil: 76,
      sidebar: 199,
      collapsed: false,
      compact_rows: false,
      pinned: false,
      status_bar: false,
      wallpaper: "",
      taskbar: true,
      taskbar_side: "tray",
      strip_bars: true,
      strip_rows: 2,
      strip_mono: false,
      locale: "system",
    }),
    SetWindowTheme: () => undefined,
    SetSamplingDemand: () => undefined,
    SetWindowSamplingDemand: () => undefined,
    GetStatusLayout: () => ({
      version: 3,
      enabled: true,
      show_while_window_open: true,
      show_logo: false,
      bar_order: ["cpu", "gpu", "memory", "ssd", "sensors", "fan", "network", "battery", "disk", "services", "wild", "task", "agent"],
      rows: [
        ["cpu", "gpu", "network", "disk", "fan", "services", "task"],
        ["memory", "sensors", "ssd", "wild", "agent"],
      ],
      enabled_metrics: ["cpu", "gpu", "memory", "sensors", "fan", "network", "disk", "ssd", "services", "wild", "task", "agent"],
      float_rows: [
        ["cpu", "gpu", "network", "disk", "fan", "services", "task"],
        ["memory", "sensors", "ssd", "wild", "agent"],
      ],
      float_enabled_metrics: ["cpu", "gpu", "memory", "sensors", "fan", "network", "disk", "ssd", "services", "wild", "task", "agent"],
      compression_mode: "auto",
      label_mode: "icon",
      color_mode: "anomaly",
      split_items: false,
      accent: "blue",
      compact: false,
    }),
    GetMonitorThresholds: () => ({
      cpu_warn_pct: 85,
      cpu_danger_pct: 95,
      mem_warn_pct: 85,
      mem_danger_pct: 93,
      temp_warn_c: 80,
      temp_danger_c: 90,
      gpu_warn_pct: 95,
      battery_warn_pct: 20,
      battery_danger_pct: 10,
      self_cpu_max_pct: 3,
    }),
    GetTrayPopover: () => ({
      connected: true,
      cpu_pct: 12,
      mem_pct: 40,
      vmmem_wsl_mb: 0,
      hot_free_gb: 120,
      running_services: [],
      top_unregistered: [],
      trends: [],
      primary_line: "CPU 12%",
      secondary_line: "MEM 40%",
      health_issues: [],
    }),
    StripStatus: () => ({ supported: true, taskbar_attached: true }),
    WindowIsMaximised: () => false,
    GetServiceStates: () => [],
    DiscoverSSHConfigHosts: () => [],
    ListManagedGitHubRepos: () => [],
    ListStarredGitHubRepos: () => [],
    GetActivityPolicy: () => ({
      popup_by_kind: {},
      close_behavior: "tray",
      pin_tool_windows: true,
      remember_geometry: true,
      middle_click_new_window: true,
    }),
    GetProjectActionRuns: () => [],
    ListPendingApprovals: () => [],
    ListJournals: () => [],
    GetRuntimeWorkspace: () => ({
      managed_services: [],
      unregistered: [],
      port_bands: [],
      port_listeners: [],
      conflict_ports: [],
      gate_violations: [],
      port_diagnostics: [],
      running_count: 0,
      sampled_at: "2026-12-03T00:00:00Z",
    }),
    GetFleetWorkspace: () => ({
      projects: [],
      agents: [],
      scan_roots: [],
    }),
    GetStorageWorkspace: () => ({
      placement: {
        status: "ok",
        message: "",
        hot_root: "",
        hot_free_gb: 120,
        min_free_gb: 20,
        ask: [],
        remind: [],
        pending_restart: [],
        disks: [],
        flows: [],
        items: [],
        checked_at: "",
        cached: true,
      },
      volume_usage: [],
      scan_issues: {},
      tool_caches: [],
      toolchains: [],
      artifacts: [],
      docker: { available: false, containers: [], images: [], volumes: [], notes: [] },
      tasks: [],
      preflight: { blocked: false, checks: [], software_list: [] },
      relocation_backups: [],
    }),
    GetVolumeOverview: () => [],
    GetSyncWorkspace: () => ({
      explained: [],
      diagnostics: [],
      sync: {
        initialized: false,
        sync_dir: "",
        ahead: 0,
        behind: 0,
        dirty_files: 0,
        has_conflict: false,
        can_undo: false,
        secrets: [],
      },
      restore_plan: { mode: "plan", stages: [] },
      skills: { bundle_dir: "", bin_dir: "", path_injected: false, targets: [] },
      journals: [],
      worktree: {
        root_dir: "",
        copy_files: [".env", ".env.local", ".env.*.local"],
        port_stride: 100,
        auto_share_stores: true,
        auto_inject_env: true,
      },
      github: {
        default_clone_root: "",
        stale_days: 365,
        auto_refresh: true,
      },
    }),
    InspectGitHubAuth: () => ({ state: "unauthenticated" }),
    GetDetectedAgents: () => [],
    GetOpenersOverview: () => ({ openers: [], preference: { defaults: {}, project_overrides: {} } }),
    GetAutostart: () => false,
    GetUpdaterSnapshot: () => ({
      state: "up-to-date",
      current_version: "1.0.0",
      commit: "dev",
      platform: "windows",
      arch: "amd64",
      repository: "shusTeam/berth",
      effective_channel: "stable",
      has_public_key: false,
      prefs: { channel: "auto", auto_check: true },
      preflight: { can_update: true },
      managed_services_count: 0,
      mac_cli: { supported: false, installed: false },
    }),
    SetUpdaterPrefs: () => ({
      state: "idle",
      current_version: "1.0.0",
      commit: "dev",
      platform: "windows",
      arch: "amd64",
      repository: "shusTeam/berth",
      effective_channel: "stable",
      has_public_key: false,
      prefs: { channel: "auto", auto_check: true },
      preflight: { can_update: true },
      managed_services_count: 0,
      mac_cli: { supported: false, installed: false },
    }),
    CheckForAppUpdate: () => ({
      state: "up-to-date",
      current_version: "1.0.0",
      commit: "dev",
      platform: "windows",
      arch: "amd64",
      repository: "shusTeam/berth",
      effective_channel: "stable",
      has_public_key: false,
      prefs: { channel: "auto", auto_check: true },
      preflight: { can_update: true },
      managed_services_count: 0,
      mac_cli: { supported: false, installed: false },
    }),
    DownloadAppUpdate: () => undefined,
    CancelAppUpdateDownload: () => undefined,
    SkipAppUpdateVersion: () => ({
      state: "up-to-date",
      current_version: "1.0.0",
      commit: "dev",
      platform: "windows",
      arch: "amd64",
      repository: "shusTeam/berth",
      effective_channel: "stable",
      has_public_key: false,
      prefs: { channel: "auto", auto_check: true },
      preflight: { can_update: true },
      managed_services_count: 0,
      mac_cli: { supported: false, installed: false },
    }),
    ClearSkippedUpdateVersion: () => ({
      state: "up-to-date",
      current_version: "1.0.0",
      commit: "dev",
      platform: "windows",
      arch: "amd64",
      repository: "shusTeam/berth",
      effective_channel: "stable",
      has_public_key: false,
      prefs: { channel: "auto", auto_check: true },
      preflight: { can_update: true },
      managed_services_count: 0,
      mac_cli: { supported: false, installed: false },
    }),
    RestartToApplyUpdate: () => undefined,
    OpenUpdaterWindow: () => undefined,
    ResizeUpdaterWindow: () => undefined,
    InstallMacCLISymlink: () => ({ supported: false, installed: false }),
    GetMacPermissions: () => ({
      supported: false,
      platform: "windows",
      full_disk_access: false,
      login_item_enabled: false,
      install_ready: true,
    }),
    OpenMacSystemSettings: () => undefined,
    GetLocale: () => ({ pref: "system", effective: "zh-CN" }),
    SetLocale: () => undefined,
    GetPlugins: () => [],
    GetExtPlugins: () => ({ market_url: "", use_mirror: false, plugins: [] }),
    ListSSHHosts: () => [],
    GetSSHPoolStats: () => ({
      active_connections: 0,
      max_connections: 16,
      active_channels: 0,
      reuses: 0,
      reconnects: 0,
      prod_approved: false,
      approval_remain_sec: 0,
      approved_hosts: {},
    }),
    GetRemoteRecipes: () => [],
    GetCachedSSHProbes: () => ({}),
    GetIgnoredProcessPatterns: () => [],
    GetMonitorSnapshot: () => ({
      sampled_at: "2026-12-03T00:00:00Z",
      cpu_pct: 12,
      mem_pct: 40,
      disk_read_bps: 0,
      disk_write_bps: 0,
      net_rx_bps: 0,
      net_tx_bps: 0,
      ssd_free_gb: 120,
      min_free_gb: 20,
      dev_known: true,
      running_services: 0,
      failed_services: 0,
      wild_processes: 0,
      port_conflicts: 0,
      gpu_pct: null,
      gpu_mem_used_mb: null,
      gpu_mem_total_mb: null,
      gpu_temp_c: null,
      cpu_temp_c: null,
      fan_rpm: null,
      levels: {},
      overall: "ok",
      self: { cpu_pct: 0.2, mem_mb: 24, throttled: false },
      lines: [null, null],
      trends: [],
    }),
    GetMonitorHistory: (args) => {
      const rawWin = args[0];
      const window = rawWin === "1h" || rawWin === "24h" ? rawWin : "10m";
      const step_s = window === "24h" ? 300 : window === "1h" ? 15 : 2;
      const span = window === "24h" ? 86400 : window === "1h" ? 3600 : 600;
      const to = Math.floor(Date.now() / 1000 / step_s) * step_s;
      return {
        window,
        step_s,
        from: to - span + step_s,
        to,
        series: [],
      };
    },
    GetDockerContainers: () => ({ available: false, containers: [], images: [], volumes: [], notes: [] }),
    SampleMemory: () => ({
      sampled_at: "2026-12-03T00:00:00Z",
      available_mb: 8192,
      total_mb: 16384,
      used_pct: 50,
      vmmem_wsl_mb: 0,
      docker_desktop_mb: 0,
      wsl_running: false,
      verdict: "ok",
      summary: "",
      top_processes: [],
    }),
    ConsumePendingDockBackForWindow: () => null,
    GetProjectGate: () => ({ ok: true, blocked_count: 0, warn_count: 0, checked_at: "", reports: [] }),
    ListSSHBackupPolicies: () => [],
    ListSSHTunnels: () => [],
    ListSSHManagedKeys: () => [],
    ListSSHKnownHosts: () => [],
    GetProjectServiceForm: () => ({
      project_id: "demo",
      service_name: "web",
      effective: { command: "" },
      managed_overrides: [],
      has_lower_layer: false,
    }),
    PatchProjectService: () => ({}),
    GetTraceSpans: () => [],
    OpenProjectWindow: () => undefined,
    OpenGitWorkbenchWindow: () => undefined,
    OpenProjectDBWindow: () => undefined,
    OpenSSHHostWindow: () => undefined,
    OpenSSHBackupWindow: () => undefined,
    OpenSSHNetworkWindow: () => undefined,
    OpenSpaceWindow: () => undefined,
    OpenPortsWindow: () => undefined,
    OpenDockerWindow: () => undefined,
  };
}

export function createStrictDesktopMock(opts: StrictDesktopMockOptions = {}) {
  const manifest = loadDesktopContract();
  const methodIndex = new Map<string, number[]>();
  for (const m of manifest.methods) {
    const arr = methodIndex.get(m.name) ?? [];
    arr.push(m.param_count);
    methodIndex.set(m.name, arr);
  }

  const base = opts.includeBaseStoreHandlers ? createBaseStoreHandlers() : {};
  const handlers: Record<string, BridgeHandler> = { ...base, ...(opts.handlers ?? {}) };

  // Validate every handler key itself exists in Go desktop.Service!
  for (const name of Object.keys(handlers)) {
    if (!methodIndex.has(name)) {
      throw new Error(`[strictBridgeMock] 测试桩配置了后端 desktop.Service 不存在的方法名: ${name}`);
    }
  }

  const listeners = new Map<string, Set<(data: unknown) => void>>();

  const call = vi.fn(async (method: string, args: ReadonlyArray<unknown> = []) => {
    const validParamCounts = methodIndex.get(method);
    if (!validParamCounts) {
      throw new Error(`[strictBridgeMock] 拦截到后端不存在的 RPC 方法调用: ${method}`);
    }
    if (!validParamCounts.includes(args.length)) {
      throw new Error(
        `[strictBridgeMock] RPC 方法 ${method} 入参数量不匹配：收到 ${args.length} 个，后端定义允许 [${validParamCounts.join(", ")}]`,
      );
    }
    const fn = handlers[method];
    if (!fn) {
      if (opts.allowUnhandledBackendMethod) return undefined;
      throw new Error(`[strictBridgeMock] RPC 方法 ${method} 未在测试 handlers 中显式桩入`);
    }
    return fn(args);
  });

  const on = (name: string, callback: (data: unknown) => void) => {
    const set = listeners.get(name) ?? new Set();
    set.add(callback);
    listeners.set(name, set);
    return () => {
      set.delete(callback);
    };
  };

  const emit = (name: string, data: unknown) => {
    for (const cb of listeners.get(name) ?? []) {
      cb(data);
    }
  };

  return { call, on, emit, handlers, methodIndex };
}
