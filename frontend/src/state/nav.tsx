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
import { onDesktopEvent } from "../api/client";
import type { WorkspaceKey, RightPaneContextKey } from "../ui/shell";
import type {
  ActivitySubTab,
  EnvSubTab,
  FleetFilter,
  HostsSubTab,
  MachineSubTab,
  NavIntent,
  PluginsSubTab,
  ProjectsSubTab,
  RightDockFocusTarget,
  SettingsSubTab,
  SpaceSubTab,
} from "./types";

export interface NavValue {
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
  highlightPid: number | null;
  openProjectId: string | null;
  activeProjectId: string | null;
  setActiveProjectId: (id: string | null) => void;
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
  rightDockFocus: RightDockFocusTarget | null;
  focusRightDock: (req: Omit<RightDockFocusTarget, "nonce">) => void;
  clearRightDockFocus: () => void;
  rightPaneCloseNonce: number;
  closeRightPane: () => void;
  /** 各右栏 contextKey 当前页面过滤后的可见实体 id 列表（由列表页通过 usePaneVisibleEntities 登记）；未登记时不参与默认目标筛选。 */
  paneVisibleIds: Partial<Record<RightPaneContextKey, string[]>>;
  /** 登记/清除某 contextKey 的可见实体 id 列表；ids 传 null 表示清除登记。内容相同的时候不触发状态更新。 */
  setPaneVisibleIds: (key: RightPaneContextKey, ids: string[] | null) => void;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  clearHighlight: () => void;
  /** 导航带来的待定位插件 id，插件页消费后清空。 */
  pluginFocusId: string | null;
  clearPluginFocus: () => void;
  navigate: (intent: NavIntent) => void;
}

interface NavCoreValue {
  setWorkspace: (workspace: WorkspaceKey) => void;
}

const NavCtx = createContext<NavValue | null>(null);
const NavCoreCtx = createContext<NavCoreValue | null>(null);

export function NavProvider({ children }: { children: ReactNode }) {
  const [workspace, setWorkspace] = useState<WorkspaceKey>("overview");
  const [projectsTab, setProjectsTab] = useState<ProjectsSubTab>("local");
  const [machineTab, setMachineTab] = useState<MachineSubTab>("resources");
  const [hostsTab, setHostsTab] = useState<HostsSubTab>("library");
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
  const [rightPaneCloseNonce, setRightPaneCloseNonce] = useState(0);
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

  const closeRightPane = useCallback(() => {
    setRightDockFocus(null);
    setRightPaneCloseNonce((prev) => prev + 1);
  }, []);

  const [paneVisibleIds, setPaneVisibleIdsState] = useState<Partial<Record<RightPaneContextKey, string[]>>>({});
  const setPaneVisibleIds = useCallback((key: RightPaneContextKey, ids: string[] | null) => {
    setPaneVisibleIdsState((prev) => {
      const cur = prev[key];
      if (ids === null) {
        if (cur === undefined) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      if (cur && cur.length === ids.length && cur.every((v, i) => v === ids[i])) return prev;
      return { ...prev, [key]: ids };
    });
  }, []);
  const [searchQuery, setSearchQuery] = useState("");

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
      if (intent.workspace === "hosts" && intent.hostsTab !== "sessions") {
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

  const clearHighlight = useCallback(() => {
    setHighlightPid(null);
    setOpenProjectId(null);
  }, []);

  const clearPluginFocus = useCallback(() => setPluginFocusId(null), []);

  const openHostWorkbench = useCallback((hostId: string, sideTab?: string) => {
    const clean = hostId.trim();
    if (!clean) return;
    setWorkspace("hosts");
    setHostsTab("sessions");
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
    setHostsTab("sessions");
    setActiveSSHHostId(cleanHost);
    setTerminalUnreadCount(0);
    setWorkbenchContainerTarget({ hostId: cleanHost, container: cleanContainer });
    setWorkbenchHostIds((prev) => (prev.includes(cleanHost) ? prev : [...prev, cleanHost]));
  }, []);

  const closeWorkbenchTab = useCallback((hostId: string) => {
    setWorkbenchHostIds((prev) => {
      const next = prev.filter((id) => id !== hostId);
      setActiveSSHHostId((cur) => (cur === hostId ? (next[next.length - 1] ?? null) : cur));
      return next;
    });
  }, []);

  const clearWorkbenchContainerTarget = useCallback(() => {
    setWorkbenchContainerTarget(null);
  }, []);

  const clearTerminalUnread = useCallback(() => {
    setTerminalUnreadCount(0);
  }, []);

  useEffect(() => {
    if (workspace === "hosts" && hostsTab === "sessions") {
      setTerminalUnreadCount(0);
    }
  }, [workspace, hostsTab]);

  useEffect(() => {
    return onDesktopEvent<{ session_id: string; data: string }>("ssh-term:data", (payload) => {
      if (!payload?.data) return;
      if (workspace !== "hosts" || hostsTab !== "sessions") {
        setTerminalUnreadCount((c) => Math.min(99, c + 1));
      }
    });
  }, [workspace, hostsTab]);

  const value = useMemo<NavValue>(
    () => ({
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
      highlightPid,
      openProjectId,
      activeProjectId,
      setActiveProjectId,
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
      rightDockFocus,
      focusRightDock,
      clearRightDockFocus,
      rightPaneCloseNonce,
      closeRightPane,
      paneVisibleIds,
      setPaneVisibleIds,
      searchQuery,
      setSearchQuery,
      clearHighlight,
      pluginFocusId,
      clearPluginFocus,
      navigate,
    }),
    [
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
      highlightPid,
      openProjectId,
      activeProjectId,
      activeSSHHostId,
      workbenchHostIds,
      workbenchSideTab,
      openHostWorkbench,
      closeWorkbenchTab,
      workbenchContainerTarget,
      openContainerWorkbench,
      clearWorkbenchContainerTarget,
      terminalUnreadCount,
      clearTerminalUnread,
      rightDockFocus,
      focusRightDock,
      clearRightDockFocus,
      rightPaneCloseNonce,
      closeRightPane,
      paneVisibleIds,
      setPaneVisibleIds,
      searchQuery,
      clearHighlight,
      pluginFocusId,
      clearPluginFocus,
      navigate,
    ],
  );

  const core = useMemo<NavCoreValue>(() => ({ setWorkspace }), []);

  return (
    <NavCoreCtx.Provider value={core}>
      <NavCtx.Provider value={value}>{children}</NavCtx.Provider>
    </NavCoreCtx.Provider>
  );
}

export function useNav(): NavValue {
  const ctx = useContext(NavCtx);
  if (!ctx) throw new Error("useNav must be used inside NavProvider");
  return ctx;
}

/** state 内部跨领域协作使用；页面组件统一走 useNav / useHosts。 */
export function useNavCore(): NavCoreValue {
  const ctx = useContext(NavCoreCtx);
  if (!ctx) throw new Error("useNavCore must be used inside NavProvider");
  return ctx;
}
