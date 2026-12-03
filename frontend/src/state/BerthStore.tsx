import { FEEDBACK_MS } from "../ui/designTokens";
import { t } from "../i18n";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  actionApi,
  berthApi,
  classifyError,
  consumePendingDockBack,
  detectClientPlatform,
  normalizeRuntime,
  onDesktopEvent,
  type DockBackPayload,
  type StructuredUIError,
} from "../api/client";
import type { ActionRun, ApprovalRequest } from "../api/actions";
import type {
  DetectedAgentPreset,
  DiskGauge,
  DockerInventory,
  EffectiveActivityPolicy,
  ExtPluginActionSpec,
  ExtPluginMarketOverview,
  DeviceFlowPurpose,
  DeviceFlowSession,
  ExtPluginView,
  GitHubDeviceAuth,
  GitHubRepoItem,
  GitWorkspace,
  HeaderSummary,
  JournalEntry,
  InspectFacts,
  ManagedServiceView,
  MemorySample,
  MonitorView,
  OpenersOverview,
  PluginState,
  PortPulse,
  PortPulseEvent,
  ProjectGateReport,
  RemoteRecipeSpec,
  RuntimeSnapshot,
  SSHHostProbe,
  SSHHostView,
  SSHPoolStats,
  StarredRepoItem,
  StatusLayoutConfig,
  StorageWorkspaceRaw,
  SyncWorkspaceRaw,
} from "../api/types";
import type { FleetResponseRaw } from "../api/viewModels";
import { useOperations } from "../ui/useOperations";
import type { ToastTone, WorkspaceKey } from "../ui/primitives";

export type ProjectsSubTab = "local" | "remote" | "starred";
export type MachineSubTab = "resources" | "gate" | "ports" | "docker";
export type HostsSubTab = "vault" | "workbench" | "monitor" | "sftp" | "backup";
export type SpaceSubTab = "volumes" | "recycle";
export type EnvSubTab = "toolchains" | "rules" | "path" | "agent";
export type PluginsSubTab = "discover" | "installed" | "openers";
export type SettingsSubTab = "appearance" | "statusbar" | "activity_win" | "sync" | "accounts" | "startup";
export type ActivitySubTab = "running" | "history" | "agent";
export type FleetFilter = "all" | "running" | "dirty" | "artifacts" | "unregistered";
/** 有首屏骨架的分区：读取失败记在分区上，由该页就地说明并重试，不走全局横幅。 */
export type ReadErrorKey = "fleet" | "storage" | "sync" | "statusLayout" | "extPlugins" | "builtinPlugins";

/** 功能入口对插件的统一判断：ready 可用；disabled 已安装未启用或未就绪；not_installed 目录里有但未安装；unsupported 目录里没有；unknown 目录尚未读到，不下结论。 */
export type PluginCapabilityState = "ready" | "disabled" | "not_installed" | "unsupported" | "unknown";
export interface PluginCapability {
  state: PluginCapabilityState;
  plugin: ExtPluginView | null;
  name: string | null;
}

/** 先查外部插件目录，再查内置插件（如传感器）；内置插件只有“未启用 / 异常 / 本平台不支持 / 就绪”几种。 */
export function resolvePluginCapability(
  plugins: ExtPluginView[] | undefined,
  builtins: PluginState[] | null | undefined,
  id: string,
): PluginCapability {
  const plugin = plugins?.find((p) => p.id === id) ?? null;
  if (plugin) {
    const name = plugin.name;
    if (!plugin.installed) return { state: "not_installed", plugin, name };
    if (!plugin.enabled || !plugin.ready) return { state: "disabled", plugin, name };
    return { state: "ready", plugin, name };
  }
  const builtin = builtins?.find((p) => p.id === id);
  if (!builtin) {
    // 外部目录或内置列表还没读到时不能断言“没有提供”，交给调用方暂不提示。
    if (!plugins || !builtins) return { state: "unknown", plugin: null, name: null };
    return { state: "unsupported", plugin: null, name: null };
  }
  if (builtin.status === "unsupported") return { state: "unsupported", plugin: null, name: builtin.name };
  if (!builtin.enabled || builtin.status === "failed" || builtin.status === "off") {
    return { state: "disabled", plugin: null, name: builtin.name };
  }
  return { state: "ready", plugin: null, name: builtin.name };
}

export interface NavIntent {
  workspace: WorkspaceKey;
  projectsTab?: ProjectsSubTab;
  machineTab?: MachineSubTab;
  hostsTab?: HostsSubTab;
  spaceTab?: SpaceSubTab;
  envTab?: EnvSubTab;
  pluginsTab?: PluginsSubTab;
  /** 插件页滚动并展开该插件的卡片。 */
  pluginId?: string;
  settingsTab?: SettingsSubTab;
  activityTab?: ActivitySubTab;
  fleetFilter?: FleetFilter;
  highlightPid?: number;
  openProjectId?: string;
  openHostId?: string;
}

export interface ProjectWorkbenchEntry {
  facts: InspectFacts;
  gate: ProjectGateReport | null;
}

export type ServiceIntent = "start" | "stop" | "restart";
export const serviceControlKey = (project: string, service?: string) => JSON.stringify([project, service ?? ""]);

export interface PendingStartApproval {
  project: string;
  service?: string;
  services: ManagedServiceView[];
}

const CACHE_PREFIX = "berth.cache.v2.";
const WORKSPACE_REUSE_MS = 30_000;

function readCached<T>(key: string): T | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { v?: number; d?: T };
    return parsed && parsed.v === 2 && parsed.d !== undefined ? parsed.d : null;
  } catch {
    return null;
  }
}

const pendingCache = new Map<string, unknown>();
let cacheTimer: number | undefined;

function flushCache(): void {
  cacheTimer = undefined;
  for (const [key, value] of pendingCache) {
    try {
      localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ v: 2, d: value }));
    } catch {
      // Keep the active snapshot when storage is unavailable.
    }
  }
  pendingCache.clear();
}

function writeCached<T>(key: string, value: T): void {
  if (typeof localStorage === "undefined") return;
  pendingCache.set(key, value);
  if (cacheTimer === undefined) {
    cacheTimer = window.setTimeout(flushCache, 500);
  }
}

function mergeActionRuns(incoming: ActionRun[], existing: ActionRun[]): ActionRun[] {
  const byId = new Map<string, ActionRun>();
  for (const item of [...existing, ...incoming]) {
    const prev = byId.get(item.run_id);
    if (!prev || (prev.status === "running" &&
      (item.status !== "running" || (item.progress_pct ?? 0) >= (prev.progress_pct ?? 0)))) {
      byId.set(item.run_id, item);
    }
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
}

export type RightPaneEntityType =
  | "project"
  | "project-import"
  | "host"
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

/** ADR 0040：仅本地项目、远程主机（主机库/监控墙/备份与迁移）、空间启用右侧上下文操作面板。 */
export function isRightPaneEnabledView(view: {
  workspace: WorkspaceKey;
  projectsTab: ProjectsSubTab;
  hostsTab: HostsSubTab;
}): boolean {
  if (view.workspace === "projects") return view.projectsTab === "local";
  if (view.workspace === "hosts") {
    return view.hostsTab === "vault" || view.hostsTab === "monitor" || view.hostsTab === "backup";
  }
  if (view.workspace === "space") return true;
  return false;
}

export interface RightDockFocusTarget {
  entityType: RightPaneEntityType;
  entityId: string;
  tab?: string;
  workspace?: WorkspaceKey;
  title?: string;
  extra?: Record<string, string>;
  forceOpen?: boolean;
  fullscreen?: boolean;
  nonce: number;
}

interface BerthStoreValue {
  workspace: WorkspaceKey;
  projectsTab: ProjectsSubTab;
  machineTab: MachineSubTab;
  hostsTab: HostsSubTab;
  spaceTab: SpaceSubTab;
  envTab: EnvSubTab;
  pluginsTab: PluginsSubTab;
  settingsTab: SettingsSubTab;
  activityTab: ActivitySubTab;
  fleetFilter: FleetFilter;
  setProjectsTab: (t: ProjectsSubTab) => void;
  setMachineTab: (t: MachineSubTab) => void;
  setHostsTab: (t: HostsSubTab) => void;
  setSpaceTab: (t: SpaceSubTab) => void;
  setEnvTab: (t: EnvSubTab) => void;
  setPluginsTab: (t: PluginsSubTab) => void;
  setSettingsTab: (t: SettingsSubTab) => void;
  setActivityTab: (t: ActivitySubTab) => void;
  setFleetFilter: (f: FleetFilter) => void;

  activeSSHHostId: string | null;
  setActiveSSHHostId: (id: string | null) => void;
  workbenchHostIds: string[];
  workbenchSideTab: string;
  setWorkbenchSideTab: (tab: string) => void;
  openHostWorkbench: (hostId: string, sideTab?: string) => void;
  closeWorkbenchTab: (hostId: string) => void;
  workbenchContainerTarget: { hostId: string; container: string } | null;
  openContainerWorkbench: (hostId: string, container: string) => void;
  clearWorkbenchContainerTarget: () => void;
  terminalUnreadCount: number;
  clearTerminalUnread: () => void;

  highlightPid: number | null;
  openProjectId: string | null;
  activeProjectId: string | null;
  setActiveProjectId: (id: string | null) => void;
  rightDockFocus: RightDockFocusTarget | null;
  focusRightDock: (req: Omit<RightDockFocusTarget, "nonce">) => void;
  clearRightDockFocus: () => void;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  livePorts: PortPulse[];
  livePortMap: ReadonlyMap<number, PortPulse>;
  clearHighlight: () => void;

  processPaused: boolean;
  setProcessPaused: (paused: boolean) => void;
  sortMode: "stable" | "realtime";
  setSortMode: (mode: "stable" | "realtime") => void;

  summary: HeaderSummary | null;
  platform: "windows" | "darwin";
  monitor: MonitorView | null;
  runtime: RuntimeSnapshot | null;
  runtimeReadError: StructuredUIError | null;
  readErrors: Partial<Record<ReadErrorKey, StructuredUIError>>;
  serviceStates: ManagedServiceView[];
  serviceOperations: ReturnType<typeof useOperations>["states"];
  controlServices: (action: ServiceIntent, project: string, service?: string) => Promise<boolean>;
  /** 待确认的启动命令；App 统一展示确认框。 */
  pendingStartApproval: PendingStartApproval | null;
  confirmStartApproval: () => Promise<boolean>;
  cancelStartApproval: () => void;
  dismissServiceError: (key: string) => void;

  storage: StorageWorkspaceRaw | null;
  volumes: DiskGauge[] | null;
  memory: MemorySample | null;
  /** 本机页用的容器列表；storage 全量刷新时也会顺带更新。 */
  docker: DockerInventory | null;
  fleet: FleetResponseRaw | null;
  sync: SyncWorkspaceRaw | null;
  sshHosts: SSHHostView[] | null;
  sshProbes: Record<string, SSHHostProbe>;
  updateSSHProbe: (snap: SSHHostProbe) => void;
  sshPoolStats: SSHPoolStats | null;
  remoteRecipes: RemoteRecipeSpec[];
  extPlugins: ExtPluginMarketOverview | null;
  builtinPlugins: PluginState[] | null;
  openersOverview: OpenersOverview | null;
  activityPolicy: EffectiveActivityPolicy | null;
  middleClickNewWindow: boolean;
  ignoredPatterns: string[];
  runs: ActionRun[];
  approvals: ApprovalRequest[];
  activityJournals: JournalEntry[];
  autostart: boolean | null;
  githubAuth: GitHubDeviceAuth | null;
  githubRepos: GitHubRepoItem[];
  starredRepos: StarredRepoItem[];
  githubReadError: StructuredUIError | null;
  clearGitHubReadError: () => void;
  detectedAgents: DetectedAgentPreset[] | null;
  projectWorkbenchCache: Record<string, ProjectWorkbenchEntry>;
  gitWorkspaceCache: Record<string, GitWorkspace>;
  wincReady: boolean;
  pluginCapability: (id: string) => PluginCapability;
  /** 导航带来的待定位插件 id，插件页消费后清空。 */
  pluginFocusId: string | null;
  clearPluginFocus: () => void;
  activeMenuActions: (menu: ExtPluginActionSpec["menu"]) => { plugin: ExtPluginView; action: ExtPluginActionSpec }[];
  invokePluginAction: (pluginId: string, actionId: string, params: Record<string, string>) => Promise<void>;
  statusLayout: StatusLayoutConfig | null;

  reloadingCount: number;
  quietRefreshing: boolean;
  lastUpdatedLabel: string;
  error: StructuredUIError | null;
  setError: (err: StructuredUIError | null) => void;
  toastMsg: string | null;
  toastTone: ToastTone;
  /** 成功只提示一次；tone 默认 ok，中性提示用 info。失败不要走 toast。 */
  showToast: (msg: string, tone?: ToastTone) => void;

  navigate: (intent: NavIntent) => void;
  refreshHeader: () => Promise<void>;
  refreshRuntime: (fresh?: boolean, nextSnap?: RuntimeSnapshot) => Promise<void>;
  refreshStorage: (fresh?: boolean) => Promise<StorageWorkspaceRaw | null>;
  /** 本机页轻量刷新：容器列表 + 内存采样。 */
  refreshMachine: (fresh?: boolean) => Promise<void>;
  refreshFleet: (fresh?: boolean) => Promise<void>;
  refreshSync: (fresh?: boolean) => Promise<void>;
  refreshSSH: () => Promise<void>;
  refreshExtPlugins: () => Promise<void>;
  refreshBuiltinPlugins: () => Promise<void>;
  setBuiltinPlugins: (rows: PluginState[]) => void;
  refreshOpeners: () => Promise<void>;
  acceptOpenersOverview: (overview: OpenersOverview) => void;
  refreshActivityData: () => Promise<void>;
  /** 默认视为手动刷新；切页签触发的读取传 reuse，在复用窗口内不重复调用 gh。 */
  refreshGitHubCatalog: (owner?: string, opts?: { reuse?: boolean }) => Promise<void>;
  /** 远端仓库删除成功后局部移除内存与缓存条目，不触发整页或全表重拉。 */
  removeGitHubRepoState: (repo: string) => void;
  refreshAutostart: () => Promise<void>;
  setAutostartState: (val: boolean) => void;
  refreshGitHubAuth: () => Promise<GitHubDeviceAuth | null>;
  setGitHubAuthState: (auth: GitHubDeviceAuth) => void;
  /** 按用途启动 GitHub 设备码授权，会话写入 githubAuth.device_flow，后续由 auth:changed 更新。失败时抛出。 */
  startGitHubDeviceAuth: (purpose: DeviceFlowPurpose) => Promise<DeviceFlowSession>;
  /** 取消进行中的设备码授权。 */
  cancelGitHubDeviceAuth: () => Promise<void>;
  refreshDetectedAgents: () => Promise<void>;
  cacheProjectWorkbench: (projectId: string, entry: ProjectWorkbenchEntry) => void;
  cacheGitWorkspace: (path: string, ws: GitWorkspace) => void;
  openWithWinc: (pathOrFile: string, line?: number, column?: number) => Promise<void>;
  saveStatusLayout: (patch: Partial<StatusLayoutConfig>) => Promise<void>;
}

const BerthStoreCtx = createContext<BerthStoreValue | null>(null);

export function BerthStoreProvider({ children }: { children: ReactNode }) {
  const [workspace, setWorkspace] = useState<WorkspaceKey>("overview");
  const [projectsTab, setProjectsTab] = useState<ProjectsSubTab>("local");
  const [machineTab, setMachineTab] = useState<MachineSubTab>("resources");
  const [hostsTab, setHostsTab] = useState<HostsSubTab>("vault");
  const [spaceTab, setSpaceTab] = useState<SpaceSubTab>("volumes");
  const [envTab, setEnvTab] = useState<EnvSubTab>("toolchains");
  const [pluginsTab, setPluginsTab] = useState<PluginsSubTab>("discover");
  const [pluginFocusId, setPluginFocusId] = useState<string | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsSubTab>("appearance");
  const [activityTab, setActivityTab] = useState<ActivitySubTab>("running");
  const [fleetFilter, setFleetFilter] = useState<FleetFilter>("all");

  const [activeSSHHostId, setActiveSSHHostId] = useState<string | null>(null);
  const [workbenchHostIds, setWorkbenchHostIds] = useState<string[]>([]);
  const [workbenchSideTab, setWorkbenchSideTab] = useState<string>("ops");
  const [workbenchContainerTarget, setWorkbenchContainerTarget] = useState<{ hostId: string; container: string } | null>(null);
  const [terminalUnreadCount, setTerminalUnreadCount] = useState(0);

  const [highlightPid, setHighlightPid] = useState<number | null>(null);
  const [openProjectId, setOpenProjectId] = useState<string | null>(null);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [rightDockFocus, setRightDockFocus] = useState<RightDockFocusTarget | null>(null);
  const dockNonceRef = useRef(0);

  const focusRightDock = useCallback((req: Omit<RightDockFocusTarget, "nonce">) => {
    dockNonceRef.current += 1;
    if (req.entityType === "host" && req.entityId) {
      setActiveSSHHostId(req.entityId);
    } else if (req.entityType === "project" && req.entityId) {
      setActiveProjectId(req.entityId);
    }
    setRightDockFocus({ ...req, nonce: dockNonceRef.current });
  }, []);

  const clearRightDockFocus = useCallback(() => {
    setRightDockFocus(null);
  }, []);
  const [searchQuery, setSearchQuery] = useState("");
  const [livePorts, setLivePorts] = useState<PortPulse[]>([]);
  const [processPaused, setProcessPaused] = useState(false);
  const [sortMode, setSortMode] = useState<"stable" | "realtime">("stable");

  const [summary, setSummary] = useState<HeaderSummary | null>(() => readCached<HeaderSummary>("summary"));
  const [monitor, setMonitor] = useState<MonitorView | null>(() => readCached<MonitorView>("monitor"));
  const [runtime, setRuntime] = useState<RuntimeSnapshot | null>(() => readCached<RuntimeSnapshot>("runtime"));
  const [observedServices, setObservedServices] = useState<ManagedServiceView[] | null>(null);
  const [runtimeReadError, setRuntimeReadError] = useState<StructuredUIError | null>(null);
  const [readErrors, setReadErrors] = useState<Partial<Record<ReadErrorKey, StructuredUIError>>>({});
  const setReadError = useCallback((key: ReadErrorKey, err: StructuredUIError | null) => {
    setReadErrors((cur) => {
      if (!err && !cur[key]) return cur;
      const next = { ...cur };
      if (err) next[key] = err;
      else delete next[key];
      return next;
    });
  }, []);
  const serviceOperations = useOperations();
  const serviceReads = useRef(0);
  const runtimeReads = useRef(0);

  const [storage, setStorage] = useState<StorageWorkspaceRaw | null>(() => readCached<StorageWorkspaceRaw>("storage"));
  const [volumes, setVolumes] = useState<DiskGauge[] | null>(() => readCached<DiskGauge[]>("volumes"));
  const storageRequest = useRef<{ fresh: boolean; promise: Promise<StorageWorkspaceRaw | null> } | null>(null);
  const storageReads = useRef(0);
  const workspaceReads = useRef(new Map<string, { running: boolean; pending: boolean }>());
  const workspaceReadAt = useRef(new Map<string, number>());
  const [memory, setMemory] = useState<MemorySample | null>(() => readCached<MemorySample>("memory"));
  const [docker, setDocker] = useState<DockerInventory | null>(() => readCached<DockerInventory>("docker"));
  const [fleet, setFleet] = useState<FleetResponseRaw | null>(() => readCached<FleetResponseRaw>("fleet"));
  const [sync, setSync] = useState<SyncWorkspaceRaw | null>(() => readCached<SyncWorkspaceRaw>("sync"));
  const [sshHosts, setSshHosts] = useState<SSHHostView[] | null>(() => readCached<SSHHostView[]>("sshHosts"));
  const [sshProbes, setSshProbes] = useState<Record<string, SSHHostProbe>>(() => readCached<Record<string, SSHHostProbe>>("sshProbes") ?? {});
  const [sshPoolStats, setSshPoolStats] = useState<SSHPoolStats | null>(null);
  const [remoteRecipes, setRemoteRecipes] = useState<RemoteRecipeSpec[]>([]);
  const [extPlugins, setExtPlugins] = useState<ExtPluginMarketOverview | null>(() => readCached<ExtPluginMarketOverview>("extPlugins"));
  const [builtinPlugins, setBuiltinPluginsState] = useState<PluginState[] | null>(() => readCached<PluginState[]>("builtinPlugins"));
  const [openersOverview, setOpenersOverview] = useState<OpenersOverview | null>(() => readCached<OpenersOverview>("openers"));
  const [activityPolicy, setActivityPolicy] = useState<EffectiveActivityPolicy | null>(null);
  const [ignoredPatterns, setIgnoredPatterns] = useState<string[]>([]);
  const [runs, setRuns] = useState<ActionRun[]>(() => readCached<ActionRun[]>("runs") ?? []);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [activityJournals, setActivityJournals] = useState<JournalEntry[]>([]);
  const [autostart, setAutostart] = useState<boolean | null>(() => readCached<boolean>("autostart"));
  const [githubAuth, setGithubAuth] = useState<GitHubDeviceAuth | null>(() => readCached<GitHubDeviceAuth>("githubAuth"));
  const [githubRepos, setGithubRepos] = useState<GitHubRepoItem[]>(() => readCached<GitHubRepoItem[]>("githubRepos") ?? []);
  const [starredRepos, setStarredRepos] = useState<StarredRepoItem[]>(() => readCached<StarredRepoItem[]>("starredRepos") ?? []);
  const [githubReadError, setGithubReadError] = useState<StructuredUIError | null>(null);
  const [detectedAgents, setDetectedAgents] = useState<DetectedAgentPreset[] | null>(() => readCached<DetectedAgentPreset[]>("detectedAgents"));
  const [projectWorkbenchCache, setProjectWorkbenchCache] = useState<Record<string, ProjectWorkbenchEntry>>({});
  const [gitWorkspaceCache, setGitWorkspaceCache] = useState<Record<string, GitWorkspace>>({});
  const [statusLayout, setStatusLayout] = useState<StatusLayoutConfig | null>(() => readCached<StatusLayoutConfig>("statusLayout"));
  const statusLayoutDraft = useRef(statusLayout);
  const statusLayoutDirty = useRef(false);
  const statusLayoutWrites = useRef(Promise.resolve());

  const [reloadingCount, setReloadingCount] = useState(0);
  const [quietRefreshing, setQuietRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number>(() => Date.now());
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [toastTone, setToastTone] = useState<ToastTone>("ok");
  const toastTimer = useRef<number>(0);

  useEffect(() => {
    if (reloadingCount <= 0) {
      setQuietRefreshing(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setQuietRefreshing(true), 205);
    return () => window.clearTimeout(timer);
  }, [reloadingCount]);

  const trackLoad = async <T,>(fn: () => Promise<T>): Promise<T> => {
    setReloadingCount((c) => c + 1);
    try {
      const res = await fn();
      setLastUpdatedAt(Date.now());
      return res;
    } finally {
      setReloadingCount((c) => Math.max(0, c - 1));
    }
  };

  const showToast = useCallback((msg: string, tone: ToastTone = "ok") => {
    setToastTone(tone);
    setToastMsg(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), FEEDBACK_MS.toast);
  }, []);

  const openHostWorkbench = useCallback((hostId: string, sideTab?: string) => {
    const clean = hostId.trim();
    if (!clean) return;
    setWorkspace("hosts");
    setHostsTab("workbench");
    setActiveSSHHostId(clean);
    setTerminalUnreadCount(0);
    if (sideTab) setWorkbenchSideTab(sideTab);
    setWorkbenchHostIds((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
  }, []);

  const openContainerWorkbench = useCallback((hostId: string, container: string) => {
    const cleanHost = hostId.trim();
    const cleanContainer = container.trim();
    if (!cleanHost || !cleanContainer) return;
    setWorkspace("hosts");
    setHostsTab("workbench");
    setActiveSSHHostId(cleanHost);
    setTerminalUnreadCount(0);
    setWorkbenchContainerTarget({ hostId: cleanHost, container: cleanContainer });
    setWorkbenchHostIds((prev) => (prev.includes(cleanHost) ? prev : [...prev, cleanHost]));
  }, []);

  const clearWorkbenchContainerTarget = useCallback(() => {
    setWorkbenchContainerTarget(null);
  }, []);

  const clearTerminalUnread = useCallback(() => {
    setTerminalUnreadCount(0);
  }, []);

  useEffect(() => {
    if (workspace === "hosts" && hostsTab === "workbench") {
      setTerminalUnreadCount(0);
    }
  }, [workspace, hostsTab]);

  useEffect(() => {
    return onDesktopEvent<{ session_id: string; data: string }>("ssh-term:data", (payload) => {
      if (!payload?.data) return;
      if (workspace !== "hosts" || hostsTab !== "workbench") {
        setTerminalUnreadCount((c) => Math.min(99, c + 1));
      }
    });
  }, [workspace, hostsTab]);

  const closeWorkbenchTab = useCallback((hostId: string) => {
    setWorkbenchHostIds((prev) => {
      const next = prev.filter((id) => id !== hostId);
      setActiveSSHHostId((cur) => (cur === hostId ? (next[next.length - 1] ?? null) : cur));
      return next;
    });
  }, []);

  const navigate = useCallback((intent: NavIntent) => {
    setWorkspace(intent.workspace);
    if (intent.projectsTab) setProjectsTab(intent.projectsTab);
    if (intent.machineTab) setMachineTab(intent.machineTab);
    if (intent.hostsTab) setHostsTab(intent.hostsTab);
    if (intent.spaceTab) setSpaceTab(intent.spaceTab);
    if (intent.envTab) setEnvTab(intent.envTab);
    if (intent.pluginsTab) setPluginsTab(intent.pluginsTab);
    if (intent.pluginId) setPluginFocusId(intent.pluginId);
    if (intent.settingsTab) setSettingsTab(intent.settingsTab);
    if (intent.activityTab) setActivityTab(intent.activityTab);
    if (intent.fleetFilter) setFleetFilter(intent.fleetFilter);
    setHighlightPid(intent.highlightPid ?? null);
    setOpenProjectId(intent.openProjectId ?? null);
    if (intent.openHostId) {
      setActiveSSHHostId(intent.openHostId);
      if (intent.workspace === "hosts" && intent.hostsTab !== "workbench" && intent.hostsTab !== "sftp") {
        focusRightDock({
          entityType: "host",
          entityId: intent.openHostId,
          workspace: "hosts",
          forceOpen: true,
        });
      }
    }
    if (intent.workspace === "projects" && intent.openProjectId) {
      setProjectsTab("local");
      setActiveProjectId(intent.openProjectId);
      focusRightDock({
        entityType: "project",
        entityId: intent.openProjectId,
        workspace: "projects",
        forceOpen: true,
      });
    }
  }, [focusRightDock]);

  const refreshHeader = useCallback(async () => {
    try {
      const hdr = await berthApi.getHeaderSummary();
      setSummary(hdr);
      writeCached("summary", { ...hdr, pending_nav: undefined });
      if (hdr.pending_nav) {
        const [rawWs, rawSub] = hdr.pending_nav.split(":");
        if (rawWs === "settings" || rawWs === "sync") {
          navigate({ workspace: "settings", settingsTab: (rawSub as SettingsSubTab) || "statusbar" });
        } else if (rawWs === "machine" || rawWs === "runtime") {
          navigate({ workspace: "machine", machineTab: rawSub === "processes" ? "resources" : (rawSub as MachineSubTab) || "resources" });
        } else if (rawWs === "projects" || rawWs === "fleet") {
          navigate({ workspace: "projects" });
        } else if (rawWs === "space" || rawWs === "storage") {
          navigate({ workspace: "space", spaceTab: rawSub === "recycle" ? "recycle" : "volumes" });
        } else if (rawWs === "hosts" || rawWs === "ssh") {
          navigate({ workspace: "hosts" });
        } else if (rawWs === "plugins") {
          navigate({ workspace: "plugins" });
        } else if (rawWs === "activity") {
          navigate({ workspace: "activity" });
        } else {
          navigate({ workspace: "overview" });
        }
      }
    } catch {
      // keep optimistic state
    }
  }, [navigate]);

  const refreshRuntime = useCallback(async (fresh = false, nextSnap?: RuntimeSnapshot) => {
    const sequence = ++runtimeReads.current;
    if (nextSnap) {
      setRuntime((current) => {
        const chosen = !current || nextSnap.sampled_at >= current.sampled_at ? nextSnap : current;
        writeCached("runtime", chosen);
        return chosen;
      });
      setRuntimeReadError(null);
      setLastUpdatedAt(Date.now());
      void refreshHeader();
      return;
    }
    try {
      const snap = await (fresh ? trackLoad(() => berthApi.getRuntime(true)) : berthApi.getRuntime(false));
      if (sequence !== runtimeReads.current) return;
      setRuntime((current) => {
        if (current && current.sampled_at > snap.sampled_at) return current;
        writeCached("runtime", snap);
        return snap;
      });
      setRuntimeReadError(null);
      void refreshHeader();
    } catch (err) {
      if (sequence === runtimeReads.current) setRuntimeReadError(classifyError(err as Error));
    }
  }, [refreshHeader]);

  const readServices = useCallback(async () => {
    const sequence = ++serviceReads.current;
    const rows = await berthApi.getServiceStates();
    if (sequence === serviceReads.current) setObservedServices(rows);
  }, []);

  const [pendingStartApproval, setPendingStartApproval] = useState<PendingStartApproval | null>(null);

  const runControl = (action: ServiceIntent, project: string, service: string | undefined, approved: boolean) =>
    serviceOperations.run(serviceControlKey(project, service), async () => {
      const snapshot =
        action === "start"
          ? await berthApi.startProject(project, service ? [service] : [], approved)
          : action === "restart" && service
            ? await berthApi.restartService(project, service)
            : service
              ? await berthApi.stopService(project, service)
              : await berthApi.stopProject(project);
      await refreshRuntime(false, snapshot);
      await readServices().catch(() => undefined);
    });

  // 启动命令需确认一次（ADR 0006）：要启动的服务里有未批准命令时，先交给全局确认框展示命令，确认后才带批准启动。
  const controlServices = (action: ServiceIntent, project: string, service?: string) => {
    if (action === "start") {
      const needs = (runtime?.managed_services ?? []).filter(
        (s) => s.project_id === project && s.approval_required && (!service || s.name === service),
      );
      if (needs.length > 0) {
        setPendingStartApproval({ project, service, services: needs });
        return Promise.resolve(false);
      }
    }
    return runControl(action, project, service, false);
  };

  const confirmStartApproval = () => {
    const pending = pendingStartApproval;
    setPendingStartApproval(null);
    if (!pending) return Promise.resolve(false);
    return runControl("start", pending.project, pending.service, true);
  };
  const cancelStartApproval = useCallback(() => setPendingStartApproval(null), []);

  const refreshStorage = useCallback((fresh = false) => {
    const inflight = storageRequest.current;
    if (inflight && (!fresh || inflight.fresh)) return inflight.promise;
    const sequence = ++storageReads.current;
    const request = trackLoad(async () => {
      const [volRes, memRes, stRes] = await Promise.all([
        berthApi.getVolumes().catch(() => null),
        berthApi.sampleMemory(fresh).catch(() => null),
        berthApi.getStorage(fresh, true),
      ]);
      if (sequence !== storageReads.current) return stRes;
      if (memRes) {
        setMemory(memRes);
        writeCached("memory", memRes);
      }
      const nextVolumes = stRes.placement.disks?.length ? stRes.placement.disks : volRes;
      if (nextVolumes) {
        setVolumes(nextVolumes);
        writeCached("volumes", nextVolumes);
      }
      setStorage(stRes);
      writeCached("storage", stRes);
      setReadError("storage", null);
      const dk: DockerInventory = { ...stRes.docker, images: [], volumes: [], notes: [], build_cache: undefined };
      setDocker(dk);
      writeCached("docker", dk);
      void refreshHeader();
      return stRes;
    })
      .catch((err: Error) => {
        if (sequence === storageReads.current) setReadError("storage", classifyError(err));
        return null;
      })
      .finally(() => {
        if (storageRequest.current?.promise === request) {
          storageRequest.current = null;
        }
      });
    storageRequest.current = { fresh, promise: request };
    return request;
  }, [refreshHeader]);

  const refreshMachine = useCallback(async (fresh = false) => {
    try {
      const [dk, mem] = await trackLoad(() =>
        Promise.all([berthApi.getDockerContainers(fresh), berthApi.sampleMemory(fresh).catch(() => null)]),
      );
      setDocker(dk);
      writeCached("docker", dk);
      if (mem) {
        setMemory(mem);
        writeCached("memory", mem);
      }
    } catch (err) {
      setError(classifyError(err as Error));
    }
  }, []);

  const refreshFleet = useCallback(async (fresh = false) => {
    try {
      const fl = await trackLoad(() => berthApi.getFleet(fresh));
      setFleet(fl);
      writeCached("fleet", fl);
      setReadError("fleet", null);
    } catch (err) {
      setReadError("fleet", classifyError(err as Error));
    }
  }, []);

  const refreshSync = useCallback(async (fresh = false) => {
    try {
      const [sy, ly, pol, ign] = await trackLoad(() =>
        Promise.all([
          berthApi.getSyncWorkspace(fresh),
          berthApi.getStatusLayout().catch((err: Error) => {
            setReadError("statusLayout", classifyError(err));
            return null;
          }),
          berthApi.getActivityPolicy().catch(() => null),
          berthApi.getIgnoredPatterns().catch(() => null),
        ]),
      );
      setSync(sy);
      writeCached("sync", sy);
      setReadError("sync", null);
      if (ly) setReadError("statusLayout", null);
      if (ly && !statusLayoutDirty.current) {
        statusLayoutDraft.current = ly;
        setStatusLayout(ly);
        writeCached("statusLayout", ly);
      }
      if (pol) setActivityPolicy(pol);
      if (ign) setIgnoredPatterns(ign);
      void refreshHeader();
    } catch (err) {
      setReadError("sync", classifyError(err as Error));
    }
  }, [refreshHeader]);

  const updateSSHProbe = useCallback((snap: SSHHostProbe) => {
    if (!snap?.host_id) return;
    setSshProbes((prev) => {
      const next = { ...prev, [snap.host_id]: snap };
      writeCached("sshProbes", next);
      return next;
    });
  }, []);

  const refreshSSH = useCallback(async () => {
    try {
      const [rows, pool, recipes, cachedProbes] = await trackLoad(() =>
        Promise.all([
          berthApi.listSSHHosts(),
          berthApi.getSSHPoolStats().catch(() => null),
          berthApi.getRemoteRecipes().catch(() => null),
          berthApi.getCachedSSHProbes().catch(() => null),
        ]),
      );
      setSshHosts(rows);
      writeCached("sshHosts", rows);
      if (pool) setSshPoolStats(pool);
      if (recipes) setRemoteRecipes(recipes);
      if (cachedProbes && Object.keys(cachedProbes).length > 0) {
        setSshProbes((prev) => {
          const merged = { ...prev, ...cachedProbes };
          writeCached("sshProbes", merged);
          return merged;
        });
      }
    } catch (err) {
      setError(classifyError(err as Error));
    }
  }, []);

  const refreshExtPlugins = useCallback(async () => {
    try {
      const ov = await berthApi.getExtPlugins();
      setExtPlugins(ov);
      writeCached("extPlugins", ov);
      setReadError("extPlugins", null);
    } catch (err) {
      // 保留缓存，失败原因记在分区上，由插件页就地说明
      setReadError("extPlugins", classifyError(err as Error));
    }
  }, [setReadError]);

  const refreshBuiltinPlugins = useCallback(async () => {
    try {
      const rows = await berthApi.getPlugins();
      setBuiltinPluginsState(rows);
      writeCached("builtinPlugins", rows);
      setReadError("builtinPlugins", null);
    } catch (err) {
      setBuiltinPluginsState((prev) => prev ?? []);
      setReadError("builtinPlugins", classifyError(err as Error));
    }
  }, [setReadError]);

  const setBuiltinPlugins = useCallback((rows: PluginState[]) => {
    setBuiltinPluginsState(rows);
    writeCached("builtinPlugins", rows);
  }, []);

  const openersRevision = useRef(0);
  const acceptOpenersOverview = useCallback((overview: OpenersOverview) => {
    openersRevision.current++;
    setOpenersOverview(overview);
    writeCached("openers", overview);
  }, []);

  const refreshOpeners = useCallback(async () => {
    const revision = openersRevision.current;
    try {
      const ov = await berthApi.getOpenersOverview();
      if (revision === openersRevision.current) acceptOpenersOverview(ov);
    } catch {
      // keep cached
    }
  }, [acceptOpenersOverview]);

  const refreshActivityData = useCallback(async () => {
    try {
      const [runRows, appRows, journalRows] = await Promise.all([
        actionApi.runs(""),
        actionApi.approvals().catch(() => null),
        berthApi.listJournals().catch(() => null),
      ]);
      setRuns((cur) => {
        const merged = mergeActionRuns(runRows, cur);
        writeCached("runs", merged.slice(0, 40));
        return merged;
      });
      if (appRows) setApprovals(appRows);
      if (journalRows) setActivityJournals(journalRows);
    } catch {
      // keep cached
    }
  }, []);

  const refreshGitHubCatalog = useCallback(async (owner = "", opts: { reuse?: boolean } = {}) => {
    const readAt = workspaceReadAt.current;
    const lastRead = readAt.get("github");
    if (opts.reuse && lastRead !== undefined && Date.now() - lastRead < WORKSPACE_REUSE_MS) return;
    try {
      const [repos, starred] = await trackLoad(() =>
        Promise.all([
          berthApi.listManagedGitHubRepos(owner, 80),
          berthApi.listStarredGitHubRepos(80),
        ]),
      );
      // 只有读取成功才覆盖列表和缓存，空列表也是有效结果。
      setGithubRepos(repos ?? []);
      writeCached("githubRepos", repos ?? []);
      setStarredRepos(starred ?? []);
      writeCached("starredRepos", starred ?? []);
      setGithubReadError(null);
      readAt.set("github", Date.now());
    } catch (err) {
      // 失败时保留内存列表与缓存，只记录带分类的错误供页面展示。
      setGithubReadError(classifyError(err as Error));
    }
  }, []);

  const clearGitHubReadError = useCallback(() => setGithubReadError(null), []);

  const removeGitHubRepoState = useCallback((repo: string) => {
    const key = repo.trim().toLowerCase();
    if (!key) return;
    setGithubRepos((prev) => {
      const next = prev.filter((item) => item.name_with_owner.toLowerCase() !== key);
      writeCached("githubRepos", next);
      return next;
    });
    setStarredRepos((prev) => {
      const next = prev.filter((item) => item.full_name.toLowerCase() !== key);
      writeCached("starredRepos", next);
      return next;
    });
  }, []);

  const refreshAutostart = useCallback(async () => {
    try {
      const val = await berthApi.getAutostart();
      setAutostart(val);
      writeCached("autostart", val);
    } catch {
      // keep cached
    }
  }, []);

  const setAutostartState = useCallback((val: boolean) => {
    setAutostart(val);
    writeCached("autostart", val);
  }, []);

  const refreshGitHubAuth = useCallback(async (): Promise<GitHubDeviceAuth | null> => {
    try {
      const auth = await berthApi.inspectGitHubAuth();
      setGithubAuth(auth);
      writeCached("githubAuth", auth);
      return auth;
    } catch {
      const fallback: GitHubDeviceAuth = { state: "unreachable", repository: "shusfun/berth-state" };
      setGithubAuth((prev) => prev ?? fallback);
      return null;
    }
  }, []);

  const setGitHubAuthState = useCallback((auth: GitHubDeviceAuth) => {
    setGithubAuth(auth);
    writeCached("githubAuth", auth);
  }, []);

  const startGitHubDeviceAuth = useCallback(async (purpose: DeviceFlowPurpose): Promise<DeviceFlowSession> => {
    const sess = await berthApi.startGitHubDeviceFlow(purpose);
    setGithubAuth((prev) => {
      const next: GitHubDeviceAuth = {
        ...(prev ?? { state: "signed_out", repository: "shusfun/berth-state" }),
        device_flow: sess,
      };
      writeCached("githubAuth", next);
      return next;
    });
    return sess;
  }, []);

  const cancelGitHubDeviceAuth = useCallback(async () => {
    await berthApi.cancelGitHubDeviceFlow();
    setGithubAuth((prev) => {
      if (!prev?.device_flow) return prev;
      const next: GitHubDeviceAuth = {
        ...prev,
        device_flow: { ...prev.device_flow, active: false, status: "cancelled" },
      };
      writeCached("githubAuth", next);
      return next;
    });
  }, []);

  const refreshDetectedAgents = useCallback(async () => {
    try {
      const rows = await berthApi.getDetectedAgents();
      setDetectedAgents(rows);
      writeCached("detectedAgents", rows);
    } catch {
      setDetectedAgents((prev) => prev ?? []);
    }
  }, []);

  const cacheProjectWorkbench = useCallback((projectId: string, entry: ProjectWorkbenchEntry) => {
    setProjectWorkbenchCache((prev) => ({ ...prev, [projectId]: entry }));
  }, []);

  const cacheGitWorkspace = useCallback((path: string, ws: GitWorkspace) => {
    setGitWorkspaceCache((prev) => ({ ...prev, [path]: ws }));
  }, []);

  const openWithWinc = useCallback(async (pathOrFile: string, line?: number) => {
    try {
      await berthApi.launchOpener("", "", pathOrFile, line ?? 0);
    } catch (err) {
      setError(classifyError(err as Error));
    }
  }, []);

  const saveStatusLayout = useCallback((patch: Partial<StatusLayoutConfig>) => {
    if (!statusLayoutDraft.current) return Promise.reject(new Error(t("common.store.monitorNotLoaded")));
    const next = { ...statusLayoutDraft.current, ...patch };
    statusLayoutDirty.current = true;
    statusLayoutDraft.current = next;
    setStatusLayout(next);
    const write = statusLayoutWrites.current.then(async () => {
      const saved = await berthApi.saveStatusLayout(next);
      writeCached("statusLayout", saved);
      if (statusLayoutDraft.current === next) {
        statusLayoutDirty.current = false;
        statusLayoutDraft.current = saved;
        setStatusLayout(saved);
      }
    });
    statusLayoutWrites.current = write.catch(() => undefined);
    return write;
  }, []);

  useEffect(() => {
    if (!statusLayout) return;
    document.documentElement.setAttribute("data-compact", statusLayout.compact ? "true" : "false");
  }, [statusLayout]);

  useEffect(() => {
    const pushDemand = () => {
      const visible = document.visibilityState === "visible";
      void berthApi.setSamplingDemand(visible, workspace, processPaused).catch(() => undefined);
    };
    pushDemand();
    document.addEventListener("visibilitychange", pushDemand);
    return () => document.removeEventListener("visibilitychange", pushDemand);
  }, [workspace, processPaused]);

  useEffect(() => {
    void refreshHeader();
    void refreshActivityData();
    if (typeof berthApi.getActivityPolicy === "function") {
      void berthApi
        .getActivityPolicy()
        .then((pol) => {
          if (pol) setActivityPolicy(pol);
        })
        .catch(() => undefined);
    }
    const flush = () => {
      window.clearTimeout(cacheTimer);
      flushCache();
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [refreshHeader, refreshActivityData]);

  useEffect(() => {
    const deferredReads = new Set<number>();
    const refreshWorkspace = (scopes?: string[]) => {
      const readAt = workspaceReadAt.current;
      if (scopes?.includes("all")) readAt.clear();
      else for (const scope of scopes ?? []) readAt.delete(scope === "memory" ? "storage" : scope);
      if (document.visibilityState !== "visible") return;
      const read = (key: string, request: () => Promise<unknown>, aliases: string[] = []) => {
        if (scopes && !scopes.some((scope) => scope === "all" || scope === key || aliases.includes(scope))) return;
        const lastRead = readAt.get(key);
        if (!scopes && lastRead !== undefined && Date.now() - lastRead < WORKSPACE_REUSE_MS) return;
        const reads = workspaceReads.current;
        const state = reads.get(key) ?? { running: false, pending: false };
        if (state.running) {
          state.pending ||= Boolean(scopes);
          return;
        }
        reads.set(key, state);
        state.running = true;
        void (async () => {
          try {
            do {
              state.pending = false;
              await request();
              readAt.set(key, Date.now());
            } while (state.pending);
          } finally {
            reads.delete(key);
          }
        })().catch(() => undefined);
      };
      // 概览页首次读取时错开两路重扫描（storage 含磁盘审计与工具缓存测量，fleet 含全部项目的 git 检查），
      // 先让 runtime / ssh 出结果；收到失效推送或此前已读过时不再延后。
      const deferOnOverview = (key: string, request: () => Promise<unknown>, aliases: string[], delayMs: number) => {
        if (workspace !== "overview" || scopes || readAt.has(key)) {
          read(key, request, aliases);
          return;
        }
        const timer = window.setTimeout(() => {
          deferredReads.delete(timer);
          if (document.visibilityState === "visible") read(key, request, aliases);
        }, delayMs);
        deferredReads.add(timer);
      };
      if (workspace === "overview" || workspace === "projects" || workspace === "machine") read("runtime", refreshRuntime);
      if (workspace === "overview" || workspace === "space" || workspace === "env") deferOnOverview("storage", refreshStorage, ["memory"], 1500);
      // 本机页只要容器和内存，走轻量读取，不再连带 storage 的磁盘审计、项目扫描和工具缓存测量。
      if (workspace === "machine") read("machine", refreshMachine, ["docker", "memory", "storage"]);
      if (workspace === "projects" || workspace === "overview") deferOnOverview("fleet", refreshFleet, [], 3000);
      if (workspace === "hosts" || workspace === "overview") read("ssh", refreshSSH);
      if (workspace === "env" || workspace === "settings") read("sync", refreshSync);
      if (workspace === "machine" || (workspace === "settings" && settingsTab === "statusbar")) {
        read("monitor", async () => {
          const next = await berthApi.getMonitor(0);
          setMonitor(next);
          writeCached("monitor", next);
        });
      }
      // 插件页之外，带插件提示的页面（项目 dbview/gitgraph、本机 lazydocker、监视条传感器）也要读目录，
      // 否则没进过插件页时判断不出“未安装”，就不会提示去安装。
      if (
        workspace === "plugins" ||
        workspace === "projects" ||
        workspace === "machine" ||
        workspace === "hosts" ||
        (workspace === "settings" && settingsTab === "statusbar")
      ) {
        read("plugins", () => Promise.all([refreshExtPlugins(), refreshBuiltinPlugins()]));
      }
      if (workspace === "plugins" || workspace === "projects") read("openers", refreshOpeners, ["plugins"]);
      if (workspace === "activity" || workspace === "hosts") read("activity", refreshActivityData);
    };
    const visible = () => refreshWorkspace();
    const off = onDesktopEvent<string[]>("workspace:invalidated", refreshWorkspace);
    refreshWorkspace();
    document.addEventListener("visibilitychange", visible);
    return () => {
      off();
      document.removeEventListener("visibilitychange", visible);
      for (const timer of deferredReads) window.clearTimeout(timer);
      deferredReads.clear();
    };
  }, [workspace, settingsTab, refreshRuntime, refreshStorage, refreshMachine, refreshFleet, refreshSSH, refreshSync, refreshExtPlugins, refreshBuiltinPlugins, refreshOpeners, refreshActivityData]);

  useEffect(() => {
    const offs = [
      onDesktopEvent<HeaderSummary>("header:changed", (hdr) => {
        setSummary((current) => {
          const next = { ...hdr, pending_nav: current?.pending_nav };
          writeCached("summary", { ...hdr, pending_nav: undefined });
          return next;
        });
      }),
      onDesktopEvent<MonitorView>("monitor:changed", (m) => {
        if (workspace !== "machine" && workspace !== "settings") return;
        setMonitor(m);
        writeCached("monitor", m);
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [workspace]);

  useEffect(() => {
    const offs = [
      onDesktopEvent<PortPulseEvent>("ports:pulse", (evt) => {
        setLivePorts(evt?.ports ?? []);
        setLastUpdatedAt(Date.now());
      }),
      onDesktopEvent<Partial<RuntimeSnapshot>>("runtime:changed", (snap) => {
        const next = normalizeRuntime(snap);
        setRuntime((current) => {
          const chosen = !current || next.sampled_at >= current.sampled_at ? next : current;
          writeCached("runtime", chosen);
          return chosen;
        });
        setRuntimeReadError(null);
        setLastUpdatedAt(Date.now());
      }),
      onDesktopEvent<RuntimeSnapshot["managed_services"]>("services:changed", (rows) =>
        setObservedServices(normalizeRuntime({ managed_services: rows }).managed_services),
      ),
      onDesktopEvent<ActionRun>("job:changed", (run) => {
        setRuns((cur) => {
          const next = mergeActionRuns([run], cur);
          writeCached("runs", next.slice(0, 40));
          return next;
        });
        // 后台写操作进入失败终态时给出全局反馈横幅（失败不走 toast），
        // 否则自动回滚完成后界面毫无感知。
        if (run.status === "failed") {
          setError({
            kind: "business",
            message: t("common.store.taskFailedWithError", {
              title: run.title,
              error: run.error || t("common.store.autoRolledBack"),
            }),
            detail: run.error,
          });
        }
      }),
      onDesktopEvent<GitHubDeviceAuth>("auth:changed", (auth) => {
        setGithubAuth((prev) => {
          if (auth.state === "authorized" && !auth.device_flow?.active) {
            if (!prev?.has_delete_scope && auth.has_delete_scope && prev?.state === "authorized") {
              showToast(t("common.store.ghDeleteScopeGranted", { username: auth.username ?? "" }));
            } else if (prev?.state !== "authorized") {
              showToast(t("common.store.ghAuthorized", { username: auth.username ?? "" }));
            }
          }
          return auth;
        });
        writeCached("githubAuth", auth);
      }),
      onDesktopEvent<Record<string, SSHHostProbe>>("ssh:probes", (incoming) => {
        if (!incoming) return;
        setSshProbes((prev) => {
          const next = { ...prev, ...incoming };
          writeCached("sshProbes", next);
          return next;
        });
        setLastUpdatedAt(Date.now());
      }),
      onDesktopEvent<string>("nav:requested", () => void refreshHeader()),
      onDesktopEvent<DockBackPayload>("main-window:dock-back", (payload) => {
        if (!payload) return;
        applyDockBack(payload);
        void consumePendingDockBack().catch(() => undefined);
      }),
    ];
    function applyDockBack(payload: DockBackPayload) {
      const ws = (payload.workspace || "overview") as WorkspaceKey;
      setWorkspace(ws);
      if (ws === "projects") {
        setProjectsTab("local");
        if (payload.entity_id) {
          focusRightDock({
            entityType: "project",
            entityId: payload.entity_id,
            tab: payload.tab,
            title: payload.title,
            workspace: "projects",
            forceOpen: true,
          });
        } else {
          clearRightDockFocus();
        }
        return;
      }
      if (ws === "hosts") {
        if (payload.tab === "workbench") {
          setHostsTab("workbench");
          if (payload.entity_id) openHostWorkbench(payload.entity_id);
          clearRightDockFocus();
          return;
        }
        if (payload.tab === "sftp") {
          setHostsTab("sftp");
          if (payload.entity_id) setActiveSSHHostId(payload.entity_id);
          clearRightDockFocus();
          return;
        }
        if (payload.tab === "backup") {
          setHostsTab("backup");
          const kind: RightPaneEntityType =
            payload.entity_type === "ssh-migrate"
              ? "ssh-migrate"
              : payload.entity_type === "ssh-backup-snaps"
                ? "ssh-backup-snaps"
                : "ssh-backup-create";
          focusRightDock({
            entityType: kind,
            entityId: payload.entity_id || "create",
            title: payload.title,
            workspace: "hosts",
            forceOpen: true,
          });
          return;
        }
        if (payload.tab === "monitor") {
          setHostsTab("monitor");
          if (payload.entity_type === "host" && payload.entity_id) {
            focusRightDock({
              entityType: "host",
              entityId: payload.entity_id,
              title: payload.title,
              workspace: "hosts",
              forceOpen: true,
            });
          } else {
            clearRightDockFocus();
          }
          return;
        }
        if (payload.tab === "vault") {
          setHostsTab("vault");
          focusRightDock({
            entityType: "host-vault-extras",
            entityId: payload.entity_id || "vault-extras",
            title: payload.title,
            workspace: "hosts",
            forceOpen: true,
          });
          return;
        }
        setHostsTab("vault");
        if (payload.entity_type === "host" && payload.entity_id) {
          focusRightDock({
            entityType: "host",
            entityId: payload.entity_id,
            tab: payload.tab,
            title: payload.title,
            workspace: "hosts",
            forceOpen: true,
          });
        } else {
          clearRightDockFocus();
        }
        return;
      }
      if (ws === "space") {
        const spaceSub: SpaceSubTab = payload.tab === "recycle" ? "recycle" : "volumes";
        setSpaceTab(spaceSub);
        if (
          payload.entity_type === "space-placement" ||
          payload.entity_type === "space-relocate" ||
          payload.entity_type === "space-category"
        ) {
          focusRightDock({
            entityType: payload.entity_type,
            entityId: payload.entity_id || "cache",
            title: payload.title,
            workspace: "space",
            forceOpen: true,
          });
        } else if (spaceSub === "recycle") {
          focusRightDock({
            entityType: "space-category",
            entityId: "cache",
            title: payload.title,
            workspace: "space",
            forceOpen: true,
          });
        } else {
          clearRightDockFocus();
        }
        return;
      }
      if (
        ws === "machine" &&
        (payload.tab === "ports" || payload.tab === "docker" || payload.tab === "gate" || payload.tab === "resources")
      ) {
        setMachineTab(payload.tab);
      } else if (
        ws === "plugins" &&
        (payload.tab === "discover" || payload.tab === "installed" || payload.tab === "openers")
      ) {
        setPluginsTab(payload.tab);
      } else if (
        ws === "activity" &&
        (payload.tab === "running" || payload.tab === "history" || payload.tab === "agent")
      ) {
        setActivityTab(payload.tab);
      }
      clearRightDockFocus();
    }
    void consumePendingDockBack()
      .then((pending) => {
        if (!pending) return;
        applyDockBack(pending);
      })
      .catch(() => undefined);
    return () => offs.forEach((off) => off());
  }, [refreshHeader, showToast, focusRightDock, clearRightDockFocus, openHostWorkbench]);

  const lastUpdatedLabel = useMemo(() => {
    const d = new Date(lastUpdatedAt);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
  }, [lastUpdatedAt]);

  const livePortMap = useMemo(() => {
    const map = new Map<number, PortPulse>();
    for (const p of livePorts) map.set(p.port, p);
    return map;
  }, [livePorts]);

  const clearHighlight = useCallback(() => {
    setHighlightPid(null);
    setOpenProjectId(null);
  }, []);

  const platform: "windows" | "darwin" = useMemo(() => {
    if (summary?.platform === "darwin") return "darwin";
    if (summary?.platform === "windows") return "windows";
    return detectClientPlatform();
  }, [summary?.platform]);

  const pluginCapability = useCallback(
    (id: string) => resolvePluginCapability(extPlugins?.plugins, builtinPlugins, id),
    [extPlugins, builtinPlugins],
  );
  const clearPluginFocus = useCallback(() => setPluginFocusId(null), []);
  const wincReady = pluginCapability("winc").state === "ready";

  const activeMenuActions = useCallback(
    (menu: ExtPluginActionSpec["menu"]) => {
      const out: { plugin: ExtPluginView; action: ExtPluginActionSpec }[] = [];
      for (const p of extPlugins?.plugins ?? []) {
        if (!p.installed || !p.enabled || !p.ready) continue;
        for (const a of p.actions ?? []) {
          if (a.menu === menu) out.push({ plugin: p, action: a });
        }
      }
      return out;
    },
    [extPlugins],
  );

  const invokePluginAction = useCallback(
    async (pluginId: string, actionId: string, params: Record<string, string>) => {
      try {
        await berthApi.invokeExtPluginAction(pluginId, actionId, params);
      } catch (err) {
        setError(classifyError(err as Error));
      }
    },
    [],
  );

  const val: BerthStoreValue = {
    workspace,
    projectsTab,
    machineTab,
    hostsTab,
    spaceTab,
    envTab,
    pluginsTab,
    settingsTab,
    activityTab,
    fleetFilter,
    setProjectsTab,
    setMachineTab,
    setHostsTab,
    setSpaceTab,
    setEnvTab,
    setPluginsTab,
    setSettingsTab,
    setActivityTab,
    setFleetFilter,
    activeSSHHostId,
    setActiveSSHHostId,
    workbenchHostIds,
    workbenchSideTab,
    setWorkbenchSideTab,
    openHostWorkbench,
    closeWorkbenchTab,
    workbenchContainerTarget,
    openContainerWorkbench,
    clearWorkbenchContainerTarget,
    terminalUnreadCount,
    clearTerminalUnread,
    highlightPid,
    openProjectId,
    activeProjectId,
    setActiveProjectId,
    rightDockFocus,
    focusRightDock,
    clearRightDockFocus,
    searchQuery,
    setSearchQuery,
    livePorts,
    livePortMap,
    clearHighlight,
    processPaused,
    setProcessPaused,
    sortMode,
    setSortMode,
    summary,
    platform,
    monitor,
    runtime,
    runtimeReadError,
    readErrors,
    serviceStates: observedServices ?? runtime?.managed_services ?? [],
    serviceOperations: serviceOperations.states,
    controlServices,
    pendingStartApproval,
    confirmStartApproval,
    cancelStartApproval,
    dismissServiceError: serviceOperations.dismiss,
    storage,
    volumes,
    memory,
    docker,
    fleet,
    sync,
    sshHosts,
    sshProbes,
    updateSSHProbe,
    sshPoolStats,
    remoteRecipes,
    extPlugins,
    builtinPlugins,
    openersOverview,
    activityPolicy,
    middleClickNewWindow: activityPolicy?.middle_click_new_window ?? true,
    ignoredPatterns,
    runs,
    approvals,
    activityJournals,
    autostart,
    githubAuth,
    githubRepos,
    starredRepos,
    githubReadError,
    clearGitHubReadError,
    detectedAgents,
    projectWorkbenchCache,
    gitWorkspaceCache,
    wincReady,
    pluginCapability,
    pluginFocusId,
    clearPluginFocus,
    activeMenuActions,
    invokePluginAction,
    statusLayout,
    reloadingCount,
    quietRefreshing,
    lastUpdatedLabel,
    error,
    setError,
    toastMsg,
    toastTone,
    showToast,
    navigate,
    refreshHeader,
    refreshRuntime,
    refreshStorage,
    refreshMachine,
    refreshFleet,
    refreshSync,
    refreshSSH,
    refreshExtPlugins,
    refreshBuiltinPlugins,
    setBuiltinPlugins,
    refreshOpeners,
    acceptOpenersOverview,
    refreshActivityData,
    refreshGitHubCatalog,
    removeGitHubRepoState,
    refreshAutostart,
    setAutostartState,
    refreshGitHubAuth,
    setGitHubAuthState,
    startGitHubDeviceAuth,
    cancelGitHubDeviceAuth,
    refreshDetectedAgents,
    cacheProjectWorkbench,
    cacheGitWorkspace,
    openWithWinc,
    saveStatusLayout,
  };

  return <BerthStoreCtx.Provider value={val}>{children}</BerthStoreCtx.Provider>;
}

export function useBerthStore(): BerthStoreValue {
  const ctx = useContext(BerthStoreCtx);
  if (!ctx) throw new Error("useBerthStore must be used inside BerthStoreProvider");
  return ctx;
}
