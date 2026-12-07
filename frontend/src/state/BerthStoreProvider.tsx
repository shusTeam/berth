import { useEffect, useRef, type ReactNode } from "react";
import { berthApi, consumePendingDockBackForWindow, onDesktopEvent, type DockBackPayload } from "../api/client";
import type { WorkspaceKey } from "../ui/shell";
import { ActivityProvider, useActivity } from "./activity";
import { flushCache, WORKSPACE_REUSE_MS } from "./cache";
import { FeedbackProvider } from "./feedback";
import { HostsProvider, useHosts } from "./hosts";
import { MachineProvider, useMachine, useMachineInternals } from "./machine";
import { NavProvider, useNav, useNavCore } from "./nav";
import { PluginsProvider, usePlugins } from "./plugins";
import { ProjectsProvider, useProjects } from "./projects";
import { SettingsProvider, useSettingsInternals, useSettingsStore } from "./settings";
import { SpaceProvider, useSpace } from "./space";
import type { RightPaneEntityType, SpaceSubTab } from "./types";

/**
 * 跨领域刷新与守护进程事件编排。领域自己的增量事件在各 Provider 内订阅；
 * 这里只保留必然跨多个领域的入口（工作区失效、导航回嵌、启动读取与缓存落盘）。
 */
function StateOrchestrator({ children }: { children: ReactNode }) {
  const nav = useNav();
  const navCore = useNavCore();
  const machine = useMachine();
  const machineInternals = useMachineInternals();
  const space = useSpace();
  const settings = useSettingsStore();
  const settingsInternals = useSettingsInternals();
  const plugins = usePlugins();
  const projects = useProjects();
  const hosts = useHosts();
  const activity = useActivity();
  const {
    setProjectsTab,
    setHostsTab,
    setSpaceTab,
    setMachineTab,
    setPluginsTab,
    setActivityTab,
    focusRightDock,
    clearRightDockFocus,
    openHostWorkbench,
    setActiveSSHHostId,
  } = nav;
  const { setWorkspace } = navCore;
  const workspaceReads = useRef(new Map<string, { running: boolean; pending: boolean }>());
  const workspaceReadAt = useRef(new Map<string, number>());

  useEffect(() => {
    void machine.refreshHeader();
    void activity.refreshActivityData();
    if (typeof berthApi.getActivityPolicy === "function") {
      void berthApi
        .getActivityPolicy()
        .then((pol) => {
          if (pol) settingsInternals.acceptActivityPolicy(pol);
        })
        .catch(() => undefined);
    }
    const flush = () => flushCache();
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [machine.refreshHeader, activity.refreshActivityData, settingsInternals.acceptActivityPolicy]);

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
        if (nav.workspace !== "overview" || scopes || readAt.has(key)) {
          read(key, request, aliases);
          return;
        }
        const timer = window.setTimeout(() => {
          deferredReads.delete(timer);
          if (document.visibilityState === "visible") read(key, request, aliases);
        }, delayMs);
        deferredReads.add(timer);
      };
      if (nav.workspace === "overview" || nav.workspace === "projects" || nav.workspace === "machine") read("runtime", machine.refreshRuntime);
      if (nav.workspace === "overview" || nav.workspace === "space" || nav.workspace === "env") deferOnOverview("storage", space.refreshStorage, ["memory"], 1500);
      // 本机页只要容器和内存，走轻量读取，不再连带 storage 的磁盘审计、项目扫描和工具缓存测量。
      if (nav.workspace === "machine") read("machine", machine.refreshMachine, ["docker", "memory", "storage"]);
      if (nav.workspace === "projects" || nav.workspace === "overview") deferOnOverview("fleet", projects.refreshFleet, [], 3000);
      if (nav.workspace === "hosts" || nav.workspace === "overview") read("ssh", hosts.refreshSSH);
      if (nav.workspace === "env" || nav.workspace === "settings") read("sync", settings.refreshSync);
      if (nav.workspace === "machine" || (nav.workspace === "settings" && nav.settingsTab === "statusbar")) {
        read("monitor", machineInternals.refreshMonitor);
      }
      // 插件页之外，带插件提示的页面（项目 dbview/gitgraph、本机 lazydocker、监视条传感器）也要读目录，
      // 否则没进过插件页时判断不出“未安装”，就不会提示去安装。
      if (
        nav.workspace === "plugins" ||
        nav.workspace === "projects" ||
        nav.workspace === "machine" ||
        nav.workspace === "hosts" ||
        (nav.workspace === "settings" && nav.settingsTab === "statusbar")
      ) {
        read("plugins", () => Promise.all([plugins.refreshExtPlugins(), plugins.refreshBuiltinPlugins()]));
      }
      if (nav.workspace === "plugins" || nav.workspace === "projects") read("openers", settings.refreshOpeners, ["plugins"]);
      if (nav.workspace === "activity" || nav.workspace === "hosts") read("activity", activity.refreshActivityData);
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
  }, [
    nav.workspace,
    nav.settingsTab,
    machine.refreshRuntime,
    machine.refreshMachine,
    machineInternals.refreshMonitor,
    space.refreshStorage,
    projects.refreshFleet,
    hosts.refreshSSH,
    settings.refreshSync,
    settings.refreshOpeners,
    plugins.refreshExtPlugins,
    plugins.refreshBuiltinPlugins,
    activity.refreshActivityData,
  ]);

  useEffect(() => {
    const offs = [
      onDesktopEvent<string>("nav:requested", () => void machine.refreshHeader()),
      onDesktopEvent<DockBackPayload>("main-window:dock-back", (payload) => {
        if (!payload) return;
        applyDockBack(payload);
        void consumePendingDockBackForWindow().catch(() => undefined);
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
        if (payload.tab === "workbench" || payload.tab === "sessions") {
          setHostsTab("sessions");
          if (payload.entity_id) openHostWorkbench(payload.entity_id);
          clearRightDockFocus();
          return;
        }
        if (payload.tab === "sftp") {
          setHostsTab("sessions");
          if (payload.entity_id) openHostWorkbench(payload.entity_id, "dual-sftp");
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
        if (payload.tab === "monitor" || payload.tab === "live") {
          setHostsTab("live");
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
          clearRightDockFocus();
          return;
        }
        if (payload.tab === "batch") {
          setHostsTab("batch");
          clearRightDockFocus();
          return;
        }
        setHostsTab("library");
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

    void consumePendingDockBackForWindow()
      .then((pending) => {
        if (!pending) return;
        applyDockBack(pending);
      })
      .catch(() => undefined);
    return () => offs.forEach((off) => off());
  }, [
    machine.refreshHeader,
    setWorkspace,
    setProjectsTab,
    setHostsTab,
    setSpaceTab,
    setMachineTab,
    setPluginsTab,
    setActivityTab,
    focusRightDock,
    clearRightDockFocus,
    openHostWorkbench,
    setActiveSSHHostId,
  ]);

  return <>{children}</>;
}

/** 按依赖方向组合领域 Provider；不再导出聚合 store hook。 */
export function BerthStoreProvider({ children }: { children: ReactNode }) {
  return (
    <FeedbackProvider>
      <NavProvider>
        <PluginsProvider>
          <MachineProvider>
            <SpaceProvider>
              <SettingsProvider>
                <ProjectsProvider>
                  <HostsProvider>
                    <ActivityProvider>
                      <StateOrchestrator>{children}</StateOrchestrator>
                    </ActivityProvider>
                  </HostsProvider>
                </ProjectsProvider>
              </SettingsProvider>
            </SpaceProvider>
          </MachineProvider>
        </PluginsProvider>
      </NavProvider>
    </FeedbackProvider>
  );
}
