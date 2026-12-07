import type { EffectiveLocale, LocalePref } from "../i18n";
import type { ActionRun } from "./actions";
import { normalizeExtOverview, normalizePlugins, normalizeStatusLayout, normalizeTray } from "./normalizers";
import { callDesktop, getWindowSessionKey } from "./transport";
import type {
  Appearance,
  ConfigDiagnostic,
  EffectiveActivityPolicy,
  ExtPluginMarketOverview,
  HeaderSummary,
  JournalEntry,
  MacCLISymlinkStatus,
  MacPermissionsSnapshot,
  MonitorThresholds,
  OpenersOverview,
  OpenersPreference,
  OpenerSpec,
  PluginState,
  SandboxedPageBundle,
  ShellLayout,
  ShellSyncRequest,
  SidecarInvokeResult,
  SkillStatus,
  StatusLayoutConfig,
  StripStatus,
  SyncDirection,
  SyncPreview,
  SyncStatus,
  SyncWorkspaceRaw,
  TraceSpanView,
  TrayPopoverSnapshot,
  UpdaterPrefs,
  UpdaterSnapshot,
} from "./types";

export const systemApi = {
  getHeaderSummaryForWindow: (sessionKey = getWindowSessionKey()) =>
    callDesktop<HeaderSummary>("GetHeaderSummaryForWindow", sessionKey),
  windowMinimise: () => callDesktop<void>("WindowMinimise"),
  windowToggleMaximise: () => callDesktop<boolean>("WindowToggleMaximise"),
  windowIsMaximised: () => callDesktop<boolean>("WindowIsMaximised"),
  closeMainWindow: () => callDesktop<void>("CloseMainWindow"),
  showMainWindowTarget: (navTarget: string) => callDesktop<void>("ShowMainWindowTarget", navTarget),
  hidePopover: () => callDesktop<void>("HidePopover"),
  resizePopover: (height: number) => callDesktop<void>("ResizePopover", height),
  setWindowTheme: (theme: "light" | "dark") => callDesktop<void>("SetWindowTheme", theme),
  setWindowRenderTier: (tier: "auto" | "high" | "low") => callDesktop<void>("SetWindowRenderTier", tier),
  setSamplingDemand: (windowVisible: boolean, activeWorkspace: string, processPaused: boolean) =>
    callDesktop<void>("SetSamplingDemand", windowVisible, activeWorkspace, processPaused),
  setWindowSamplingDemand: (sessionKey: string, windowVisible: boolean, activeWorkspace: string, processPaused: boolean) =>
    callDesktop<void>("SetWindowSamplingDemand", sessionKey, windowVisible, activeWorkspace, processPaused),
  syncMainWindowShell: (req: ShellSyncRequest) => callDesktop<ShellLayout>("SyncMainWindowShell", req),
  openToolWindow: (key: string, urlPath: string, title: string, width = 561, height = 621, stealFocus = true) =>
    callDesktop<void>("OpenToolWindow", key, urlPath, title, width, height, stealFocus),

  getStatusLayout: async () => normalizeStatusLayout(await callDesktop<Partial<StatusLayoutConfig>>("GetStatusLayout")),
  saveStatusLayout: async (cfg: StatusLayoutConfig) =>
    normalizeStatusLayout(await callDesktop<Partial<StatusLayoutConfig>>("SaveStatusLayout", cfg)),
  getMonitorThresholds: () => callDesktop<MonitorThresholds>("GetMonitorThresholds"),
  saveMonitorThresholds: (next: MonitorThresholds) => callDesktop<MonitorThresholds>("SaveMonitorThresholds", next),
  getPlugins: async () => normalizePlugins(await callDesktop<PluginState[] | null>("GetPlugins")),
  setPlugin: async (id: string, enabled: boolean | null, config: Record<string, unknown> | null) =>
    normalizePlugins(await callDesktop<PluginState[] | null>("SetPlugin", id, enabled, config)),
  resetFloatPosition: () => callDesktop<void>("ResetFloatPosition"),
  getTrayPopover: async (): Promise<TrayPopoverSnapshot> => normalizeTray(await callDesktop<Partial<TrayPopoverSnapshot>>("GetTrayPopover")),
  legacyTrayShape: (res: Partial<TrayPopoverSnapshot>): TrayPopoverSnapshot => normalizeTray(res),
  retryHealthSource: (source: string) => callDesktop<void>("RetryHealthSource", source),
  openLocalURL: (port: number) => callDesktop<void>("OpenLocalURL", port),
  openExternalURL: (url: string) => callDesktop<void>("OpenExternalURL", url),
  openDirectory: (dir: string) => callDesktop<void>("OpenDirectory", dir),
  getStripStatus: () => callDesktop<StripStatus>("StripStatus"),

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
  previewSync: (direction: SyncDirection) => callDesktop<SyncPreview>("PreviewSync", direction),
  startSync: (direction: SyncDirection, digest: string, confirmed: boolean) => callDesktop<ActionRun>("StartSync", direction, digest, confirmed),
  undoSyncPull: () => callDesktop<SyncStatus>("UndoSyncPull"),
  importRules: (name: string, raw: string) => callDesktop<void>("ImportRules", name, raw),
  exportSchema: (kind: "rules" | "project") => callDesktop<string>("ExportSchema", kind),
  setKeyringSecret: (name: string, value: string) => callDesktop<void>("SetKeyringSecret", name, value),
  startRestore: (confirmed: boolean) => callDesktop<ActionRun>("StartRestore", confirmed),
  injectSkill: (targets: string[], includePath: boolean) =>
    callDesktop<SkillStatus>("InjectSkill", targets, includePath),
  ejectSkill: (targets: string[]) => callDesktop<SkillStatus>("EjectSkill", targets),
  rollbackJournal: (opID: string) => callDesktop<JournalEntry>("RollbackJournal", opID),
  listJournals: async (): Promise<JournalEntry[]> =>
    ((await callDesktop<JournalEntry[] | null>("ListJournals")) ?? []).map((j) => ({ ...j, steps: j.steps ?? [] })),
  getTraceSpans: async (traceID: string): Promise<TraceSpanView[]> =>
    (await callDesktop<TraceSpanView[] | null>("GetTraceSpans", traceID)) ?? [],
  checkAllConfigs: async () =>
    (await callDesktop<ConfigDiagnostic[] | null>("CheckAllConfigs")) ?? [],
  reloadAllConfigs: async () =>
    (await callDesktop<ConfigDiagnostic[] | null>("ReloadAllConfigs")) ?? [],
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
  invokeExtPluginSidecar: (
    pluginID: string,
    requestID: string,
    method: string,
    params: Record<string, unknown>,
  ) => callDesktop<SidecarInvokeResult>("InvokeExtPluginSidecar", pluginID, requestID, method, params),
  cancelExtPluginSidecar: (pluginID: string, requestID: string) =>
    callDesktop<void>("CancelExtPluginSidecar", pluginID, requestID),
  stopExtPluginSidecar: (pluginID: string) =>
    callDesktop<void>("StopExtPluginSidecar", pluginID),

  getOpenersOverview: () => callDesktop<OpenersOverview>("GetOpenersOverview"),
  saveOpenersPreference: (pref: OpenersPreference, custom: OpenerSpec[] | null = null) =>
    callDesktop<OpenersOverview>("SaveOpenersPreference", pref, custom, true),
  launchOpener: (openerID: string, projectID: string, path: string, line = 0, hostID = "", url = "") =>
    callDesktop<void>("LaunchOpener", openerID, projectID, path, line, hostID, url),
  getActivityPolicy: () => callDesktop<EffectiveActivityPolicy>("GetActivityPolicy"),
  saveActivityPolicy: (policy: Record<string, unknown>) =>
    callDesktop<EffectiveActivityPolicy>("SaveActivityPolicy", policy, true),
};
