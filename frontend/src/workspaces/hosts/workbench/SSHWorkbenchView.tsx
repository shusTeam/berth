import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type {
  SSHHostView, SSHPersistentTunnelSpec, } from "../../../api/types";

import { useNav } from "../../../state/nav";
import { useHosts } from "../../../state/hosts";
import { DistroBadge } from "../../../ui/readouts";
import { SegmentedPicker, Select } from "../../../ui/form";
import { MorphIcon } from "../../../ui/buttons";
import { closePersistentPaneSession } from "../shared/sshSessionRegistry";
import { SSHDualSftpView } from "../sftp/SSHDualSftpView";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { StatusBadge } from "../../../ui/readouts";
import { EmptyState, FeedbackBanner, InlineActivity } from "../../../ui/overlays";
import { SSHWorkbenchSidePanel, type WorkbenchSideTabKey } from "./SSHWorkbenchSidePanel";
import { useI18n } from "../../../i18n";

const LazySSHTerminal = lazy(() => import("../shared/SSHTerminal"));

interface WorkbenchSessionTab {
  tabId: string;
  hostId: string;
  container?: string;
  splitMode: "none" | "horizontal" | "vertical";
  splitHostId: string;
}

type SideTabKey = WorkbenchSideTabKey;
type SessionLayoutMode = "both" | "terminal" | "sftp";

function normalizeSideTab(raw?: string): SideTabKey {
  if (raw === "sftp" || raw === "files") return "sftp";
  if (raw === "security" || raw === "harden" || raw === "note") return "security";
  return "ops";
}

export function SSHWorkbenchView({
  initialHostId,
  initialSideTab,
  detached = false,
}: {
  initialHostId?: string;
  initialSideTab?: string;
  detached?: boolean;
}) {
  const { t } = useI18n();
  const navStore = useNav();
  const hostsStore = useHosts();
  const hosts = hostsStore.sshHosts ?? [];

  const [tabs, setTabs] = useState<WorkbenchSessionTab[]>(() => {
    const seedIds = initialHostId
      ? [initialHostId]
      : navStore.workbenchHostIds.length > 0
        ? navStore.workbenchHostIds
        : navStore.activeSSHHostId
          ? [navStore.activeSSHHostId]
          : [];
    return seedIds.map((hid, idx) => ({
      tabId: `wb-${hid}-${idx + 1}`,
      hostId: hid,
      splitMode: "none",
      splitHostId: hid,
    }));
  });

  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]?.tabId ?? "");
  const [layoutMode, setLayoutMode] = useState<SessionLayoutMode>(() =>
    navStore.workbenchSideTab === "dual-sftp" ? "sftp" : "both",
  );
  const [sideOpen, setSideOpen] = useState(true);
  const [sideTab, setSideTab] = useState<SideTabKey>(() =>
    normalizeSideTab(initialSideTab || navStore.workbenchSideTab),
  );
  const [followCwd, setFollowCwd] = useState(true);
  const [cwdByHost, setCwdByHost] = useState<Record<string, string>>({});
  const [focusedPane, setFocusedPane] = useState<"primary" | "secondary">("primary");
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const hydratedRef = useRef(false);
  const persistentTunnelsRef = useRef<SSHPersistentTunnelSpec[]>([]);

  // Hydrate persistent SSH workspace layout (tabs, split panes, side drawer, persistent tunnels)
  useEffect(() => {
    if (detached || hydratedRef.current) return;
    hydratedRef.current = true;
    void berthApi
      .getSSHWorkspaceState()
      .then((saved) => {
        persistentTunnelsRef.current = saved.persistent_tunnels ?? [];
        if (typeof saved.side_open === "boolean") setSideOpen(saved.side_open);
        if (saved.side_tab && !initialSideTab) setSideTab(normalizeSideTab(saved.side_tab));
        if (saved.tabs && saved.tabs.length > 0) {
          setTabs((prev) => {
            if (prev.length > 0) return prev;
            const restored: WorkbenchSessionTab[] = saved.tabs.map((tabItem, idx) => ({
              tabId: tabItem.tab_id || `wb-${tabItem.host_id}-${idx + 1}`,
              hostId: tabItem.host_id,
              splitMode:
                tabItem.split_mode === "horizontal" || tabItem.split_mode === "vertical" ? tabItem.split_mode : "none",
              splitHostId: tabItem.split_host_id || tabItem.host_id,
            }));
            if (saved.active_tab_id && restored.some((r) => r.tabId === saved.active_tab_id)) {
              setActiveTabId(saved.active_tab_id);
            } else if (restored[0]) {
              setActiveTabId(restored[0].tabId);
            }
            return restored;
          });
        }
      })
      .catch(() => undefined);
  }, [detached, initialSideTab]);

  // Persist SSH workspace layout debounced when tabs/split/side state changes
  useEffect(() => {
    if (detached || !hydratedRef.current) return undefined;
    const timer = window.setTimeout(() => {
      const hostTabs = tabs
        .filter((tabItem) => !tabItem.container)
        .map((tabItem) => ({
          tab_id: tabItem.tabId,
          host_id: tabItem.hostId,
          split_mode: tabItem.splitMode,
          split_host_id: tabItem.splitHostId,
        }));
      void berthApi
        .saveSSHWorkspaceState({
          schema: 1,
          tabs: hostTabs,
          active_tab_id: activeTabId,
          side_open: sideOpen,
          side_tab: sideTab,
          persistent_tunnels: persistentTunnelsRef.current,
        })
        .catch(() => undefined);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [detached, tabs, activeTabId, sideOpen, sideTab]);

  // Sync newly opened hosts from BerthStore when embedded
  const { sshHosts: storeSSHHosts, refreshSSH } = hostsStore;
  useEffect(() => {
    if (storeSSHHosts === null) {
      void refreshSSH();
    }
  }, [storeSSHHosts, refreshSSH]);

  useEffect(() => {
    if (detached) return;
    if (navStore.workbenchSideTab === "dual-sftp") {
      setLayoutMode("sftp");
      return;
    }
    if (navStore.workbenchSideTab) {
      setSideTab(normalizeSideTab(navStore.workbenchSideTab));
      setSideOpen(true);
      setLayoutMode("both");
    }
  }, [detached, navStore.workbenchSideTab]);

  const { workbenchContainerTarget, clearWorkbenchContainerTarget } = navStore;
  useEffect(() => {
    const ctrTarget = workbenchContainerTarget;
    if (!ctrTarget) return;
    clearWorkbenchContainerTarget();
    setTabs((prev) => {
      const existing = prev.find(
        (tabItem) => tabItem.hostId === ctrTarget.hostId && tabItem.container === ctrTarget.container,
      );
      if (existing) {
        setActiveTabId(existing.tabId);
        return prev;
      }
      const created: WorkbenchSessionTab = {
        tabId: `wb-${ctrTarget.hostId}-ctr-${ctrTarget.container}-${Date.now()}`,
        hostId: ctrTarget.hostId,
        container: ctrTarget.container,
        splitMode: "none",
        splitHostId: ctrTarget.hostId,
      };
      setActiveTabId(created.tabId);
      return [...prev, created];
    });
  }, [workbenchContainerTarget, clearWorkbenchContainerTarget]);

  useEffect(() => {
    const targetId = initialHostId || navStore.activeSSHHostId;
    if (!targetId) return;
    setTabs((prev) => {
      const existing = prev.find((tabItem) => tabItem.hostId === targetId && !tabItem.container);
      if (existing) {
        setActiveTabId(existing.tabId);
        return prev;
      }
      const created: WorkbenchSessionTab = {
        tabId: `wb-${targetId}-${Date.now()}`,
        hostId: targetId,
        splitMode: "none",
        splitHostId: targetId,
      };
      setActiveTabId(created.tabId);
      return [...prev, created];
    });
  }, [initialHostId, navStore.activeSSHHostId]);

  const activeTab = useMemo(
    () => tabs.find((tabItem) => tabItem.tabId === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId],
  );

  const activeHostId = focusedPane === "secondary" && activeTab?.splitMode !== "none"
    ? activeTab.splitHostId
    : activeTab?.hostId ?? hosts[0]?.id ?? "";

  const activeHost: SSHHostView | undefined = useMemo(
    () => hosts.find((h) => h.id === activeHostId) ?? hosts[0],
    [hosts, activeHostId],
  );
  const activeProbe = activeHost ? hostsStore.sshProbes[activeHost.id] : undefined;

  const openNewSessionForHost = (hostId: string) => {
    const tab: WorkbenchSessionTab = {
      tabId: `wb-${hostId}-${Date.now()}`,
      hostId,
      splitMode: "none",
      splitHostId: hostId,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.tabId);
    navStore.setActiveSSHHostId(hostId);
  };

  const closeSessionTab = (tabId: string) => {
    setTabs((prev) => {
      const target = prev.find((tabItem) => tabItem.tabId === tabId);
      if (target) {
        closePersistentPaneSession(`wb:${target.tabId}:primary`);
        closePersistentPaneSession(`wb:${target.tabId}:secondary:${target.splitHostId}`);
      }
      const next = prev.filter((tabItem) => tabItem.tabId !== tabId);
      if (activeTabId === tabId) {
        setActiveTabId(next[next.length - 1]?.tabId ?? "");
      }
      if (target && !next.some((tabItem) => tabItem.hostId === target.hostId)) {
        navStore.closeWorkbenchTab(target.hostId);
      }
      return next;
    });
  };

  const toggleSplit = (mode: "horizontal" | "vertical") => {
    if (!activeTab) return;
    setTabs((prev) =>
      prev.map((tabItem) =>
        tabItem.tabId === activeTab.tabId
          ? {
              ...tabItem,
              splitMode: tabItem.splitMode === mode ? "none" : mode,
              splitHostId: tabItem.splitHostId || tabItem.hostId,
            }
          : tabItem,
      ),
    );
  };

  if (hosts.length === 0) {
    return (
      <EmptyState
        summary={t("ssh.workbench.emptyHosts")}
        actionLabel={detached ? undefined : t("ssh.workbench.goVault")}
        onAction={detached ? undefined : () => navStore.setHostsTab("library")}
      />
    );
  }

  if (!activeTab) {
    return (
      <div className="workspace-stack">
        <EmptyState
          summary={t("ssh.workbench.emptyTabs")}
          actionLabel={t("ssh.workbench.connectHost", { name: hosts[0].name })}
          onAction={() => openNewSessionForHost(hosts[0].id)}
        />
      </div>
    );
  }

  const primaryHost = hosts.find((h) => h.id === activeTab.hostId) ?? hosts[0];

  return (
    <div className="hs-workbench-shell" data-detached={detached ? "true" : undefined}>
      {/* 顶部多会话标签栏 + 分屏与侧栏控制 */}
      <div className="hs-workbench-bar">
        <div className="hs-workbench-tabs" role="tablist" aria-label={t("ssh.workbench.tabsAria")}>
          {tabs.map((tab, idx) => {
            const h = hosts.find((item) => item.id === tab.hostId);
            const p = h ? hostsStore.sshProbes[h.id] : undefined;
            const isActive = tab.tabId === activeTab.tabId;
            return (
              <div
                key={tab.tabId}
                role="tab"
                aria-selected={isActive}
                className="hs-workbench-tab"
                data-active={isActive ? "true" : undefined}
                onClick={() => {
                  setActiveTabId(tab.tabId);
                  if (h) navStore.setActiveSSHHostId(h.id);
                }}
              >
                <DistroBadge distroId={p?.distro_id} osText={p?.os} compact />
                <span>
                  {h?.name ?? tab.hostId}
                  {tab.container ? t("ssh.workbench.containerSuffix", { name: tab.container }) : ""}
                </span>
                {!tab.container && tabs.filter((x) => x.hostId === tab.hostId && !x.container).length > 1 ? (
                  <span className="collection-note">#{idx + 1}</span>
                ) : null}
                {tab.splitMode !== "none" ? <StatusBadge tone="info" label={t("ssh.workbench.splitBadge")} /> : null}
                {tabs.length > 1 || !detached ? (
                  <span className="hs-workbench-tab-close">
                    <IconButton
                      icon="close"
                      label={t("ssh.workbench.closeSessionAria", { name: h?.name ?? tab.hostId })}
                      onClick={(e) => {
                        e.stopPropagation();
                        closeSessionTab(tab.tabId);
                      }}
                    />
                  </span>
                ) : null}
              </div>
            );
          })}
          <Select
            label={t("ssh.workbench.newTabAria")}
            value={primaryHost.id}
            options={hosts.map((h) => ({ value: h.id, label: `+ ${h.name}` }))}
            onChange={(hid) => openNewSessionForHost(hid)}
          />
        </div>

        <div className="toolbar-row">
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.v2.sessions.layoutAria")}
            value={layoutMode}
            onChange={(next) => {
              setLayoutMode(next);
              if (next === "both") setSideOpen(true);
              else if (next === "terminal") setSideOpen(false);
            }}
            options={[
              { value: "both", label: t("ssh.v2.sessions.modeBoth") },
              { value: "terminal", label: t("ssh.v2.sessions.modeTerm") },
              { value: "sftp", label: t("ssh.v2.sessions.modeSftp") },
            ]}
          />
          {layoutMode !== "sftp" ? (
            <>
              <ActionButton
                size="sm"
                variant={activeTab.splitMode === "horizontal" ? "primary" : "ghost"}
                onClick={() => toggleSplit("horizontal")}
              >
                <MorphIcon name={activeTab.splitMode === "vertical" ? "split-v" : "split-h"} size={15} />
                <span>{t("ssh.workbench.splitH")}</span>
              </ActionButton>
              <ActionButton
                size="sm"
                variant={activeTab.splitMode === "vertical" ? "primary" : "ghost"}
                onClick={() => toggleSplit("vertical")}
              >
                {t("ssh.workbench.splitV")}
              </ActionButton>
            </>
          ) : null}
          {activeHost ? (
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() => void berthApi.openSSHHostSystemTerminal(activeHost.id).catch((e) => setLocalError(classifyError(e)))}
            >
              {t("ssh.common.systemTerminal")}
            </ActionButton>
          ) : null}
          {!detached && activeHost ? (
            <ActionButton
              size="sm"
              variant="secondary"
              onClick={() => void berthApi.openSSHWorkbenchWindow(activeHost.id, sideTab).catch((e) => setLocalError(classifyError(e)))}
            >
              {t("ssh.common.standaloneWindow")}
            </ActionButton>
          ) : null}
          {layoutMode !== "sftp" ? (
            <ActionButton
              size="sm"
              variant={sideOpen ? "secondary" : "ghost"}
              onClick={() => {
                const next = !sideOpen;
                setSideOpen(next);
                setLayoutMode(next ? "both" : "terminal");
              }}
            >
              <MorphIcon name={sideOpen ? "sidebar-open" : "sidebar-closed"} size={15} />
              <span>{sideOpen ? t("ssh.workbench.collapseSide") : t("ssh.workbench.openSide")}</span>
            </ActionButton>
          ) : null}
        </div>
      </div>

      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {/* 主体：左多标签常驻分屏终端（0ms 瞬切） + 右可折叠伴随运维/SFTP/安全侧栏（支持一键切双栏 SFTP） */}
      <div className="hs-workbench-body" data-side-open={layoutMode !== "sftp" && sideOpen ? "true" : "false"}>
        {tabs.map((tab) => {
          const tabPrimary = hosts.find((h) => h.id === tab.hostId) ?? primaryHost;
          const tabSecondary = hosts.find((h) => h.id === tab.splitHostId) ?? tabPrimary;
          const isCurrentTab = tab.tabId === activeTab.tabId;
          const showTerminal = isCurrentTab && layoutMode !== "sftp";
          return (
            <div
              key={tab.tabId}
              className="hs-workbench-panes hs-keepalive-layer"
              data-split={tab.splitMode}
              data-hidden={!showTerminal ? "true" : undefined}
            >
              <div
                className="hs-workbench-pane"
                data-focused={tab.splitMode !== "none" && focusedPane === "primary" ? "true" : undefined}
                onMouseDown={() => setFocusedPane("primary")}
              >
                <Suspense fallback={<InlineActivity label={t("ssh.workbench.connectingPrimary")} />}>
                  <LazySSHTerminal
                    key={`${tab.tabId}-p`}
                    sessionKey={`wb:${tab.tabId}:primary`}
                    hostId={tabPrimary.id}
                    hostName={tabPrimary.name}
                    containerName={tab.container}
                    detached
                    onCwdChange={(cwd) => setCwdByHost((prev) => (prev[tabPrimary.id] === cwd ? prev : { ...prev, [tabPrimary.id]: cwd }))}
                  />
                </Suspense>
              </div>

              {tab.splitMode !== "none" ? (
                <div
                  className="hs-workbench-pane"
                  data-focused={focusedPane === "secondary" ? "true" : undefined}
                  onMouseDown={() => setFocusedPane("secondary")}
                >
                  <div
                    className="toolbar-row hs-pane-headbar"
                  >
                    <span className="collection-note">{t("ssh.workbench.secondaryHostLabel")}</span>
                    <Select
                      label={t("ssh.workbench.secondaryHostAria")}
                      value={tabSecondary.id}
                      options={hosts.map((h) => ({ value: h.id, label: h.name }))}
                      onChange={(hid) => {
                        if (hid !== tab.splitHostId) {
                          closePersistentPaneSession(`wb:${tab.tabId}:secondary:${tab.splitHostId}`);
                        }
                        setTabs((prev) =>
                          prev.map((tabItem) => (tabItem.tabId === tab.tabId ? { ...tabItem, splitHostId: hid } : tabItem)),
                        );
                      }}
                    />
                  </div>
                  <Suspense fallback={<InlineActivity label={t("ssh.workbench.connectingSecondary")} />}>
                    <LazySSHTerminal
                      key={`${tab.tabId}-s-${tabSecondary.id}`}
                      sessionKey={`wb:${tab.tabId}:secondary:${tabSecondary.id}`}
                      hostId={tabSecondary.id}
                      hostName={tabSecondary.name}
                      detached
                      onCwdChange={(cwd) => setCwdByHost((prev) => (prev[tabSecondary.id] === cwd ? prev : { ...prev, [tabSecondary.id]: cwd }))}
                    />
                  </Suspense>
                </div>
              ) : null}
            </div>
          );
        })}

        {layoutMode === "sftp" ? (
          <div className="hs-workbench-sftp-wrap">
            <SSHDualSftpView initialHostId={activeHost?.id} detached={detached} embedded />
          </div>
        ) : sideOpen && activeHost ? (
          <SSHWorkbenchSidePanel
            activeHost={activeHost}
            activeProbe={activeProbe}
            sideTab={sideTab}
            setSideTab={setSideTab}
            detached={detached}
            terminalCwd={cwdByHost[activeHost.id]}
            followCwd={followCwd}
            onToggleFollowCwd={setFollowCwd}
            onExpandDualSftp={() => setLayoutMode("sftp")}
            onCwdDetected={(cwd) => setCwdByHost((prev) => (prev[activeHost.id] === cwd ? prev : { ...prev, [activeHost.id]: cwd }))}
            onError={setLocalError}
          />
        ) : null}
      </div>
    </div>
  );
}
