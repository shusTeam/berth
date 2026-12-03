import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  SSHHostOpsSnapshot,
  SSHHostView,
  SSHPersistentTunnelSpec,
  SSHRemoteDirListing,
  SSHRemoteFileContent,
  SSHTunnelView,
} from "../api/types";
import { useBerthStore } from "../state/BerthStore";
import { useI18n } from "../i18n";
import { DistroBadge } from "../ui/DistroBadge";
import { Checkbox, DirectoryPicker, Select, TextAreaField, TextField } from "../ui/controls";
import { MorphIcon } from "../ui/MorphIcon";
import { closePersistentPaneSession } from "../ui/sshSessionRegistry";
import {
  ActionButton,
  EmptyState,
  FeedbackBanner,
  InlineActivity,
  SegmentedPicker,
  StatusBadge,
  TagPill,
} from "../ui/primitives";
import { SSHHardeningPanel } from "./SSHHardeningPanel";
import { formatRemoteBytes, parentPosixPath, splitInlineCode } from "./sshFormatting";

const LazySSHTerminal = lazy(() => import("../ui/SSHTerminal"));

interface WorkbenchSessionTab {
  tabId: string;
  hostId: string;
  container?: string;
  splitMode: "none" | "horizontal" | "vertical";
  splitHostId: string;
}

type SideTabKey = "ops" | "sftp" | "security";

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
  const store = useBerthStore();
  const hosts = store.sshHosts ?? [];

  const [tabs, setTabs] = useState<WorkbenchSessionTab[]>(() => {
    const seedIds = initialHostId
      ? [initialHostId]
      : store.workbenchHostIds.length > 0
        ? store.workbenchHostIds
        : store.activeSSHHostId
          ? [store.activeSSHHostId]
          : [];
    return seedIds.map((hid, idx) => ({
      tabId: `wb-${hid}-${idx + 1}`,
      hostId: hid,
      splitMode: "none",
      splitHostId: hid,
    }));
  });

  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]?.tabId ?? "");
  const [sideOpen, setSideOpen] = useState(true);
  const [sideTab, setSideTab] = useState<SideTabKey>(() =>
    normalizeSideTab(initialSideTab || store.workbenchSideTab),
  );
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
  const { sshHosts: storeSSHHosts, refreshSSH } = store;
  useEffect(() => {
    if (storeSSHHosts === null) {
      void refreshSSH();
    }
  }, [storeSSHHosts, refreshSSH]);

  useEffect(() => {
    if (detached) return;
    if (store.workbenchSideTab) {
      setSideTab(normalizeSideTab(store.workbenchSideTab));
    }
  }, [detached, store.workbenchSideTab]);

  const { workbenchContainerTarget, clearWorkbenchContainerTarget } = store;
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
    const targetId = initialHostId || store.activeSSHHostId;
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
  }, [initialHostId, store.activeSSHHostId]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.tabId === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId],
  );

  const activeHostId = focusedPane === "secondary" && activeTab?.splitMode !== "none"
    ? activeTab.splitHostId
    : activeTab?.hostId ?? hosts[0]?.id ?? "";

  const activeHost: SSHHostView | undefined = useMemo(
    () => hosts.find((h) => h.id === activeHostId) ?? hosts[0],
    [hosts, activeHostId],
  );
  const activeProbe = activeHost ? store.sshProbes[activeHost.id] : undefined;

  // Companion Ops State
  const [opsSnap, setOpsSnap] = useState<SSHHostOpsSnapshot | null>(null);
  const [opsBusy, setOpsBusy] = useState(false);
  const [tunnels, setTunnels] = useState<SSHTunnelView[]>([]);
  const [tunnelRemotePort, setTunnelRemotePort] = useState("");
  const [tunnelLocalPort, setTunnelLocalPort] = useState("");
  const [tunnelBusy, setTunnelBusy] = useState(false);

  const [quickCmd, setQuickCmd] = useState("");
  const [statefulMode, setStatefulMode] = useState(true);
  const [quickOut, setQuickOut] = useState<{ cwd?: string; exitCode: number; output: string } | null>(null);
  const [quickBusy, setQuickBusy] = useState(false);

  // Offline Script Push State
  const [pushLocalFile, setPushLocalFile] = useState("");
  const [pushPostCmd, setPushPostCmd] = useState("");
  const [pushBusy, setPushBusy] = useState(false);

  // Companion SFTP State
  const [compDir, setCompDir] = useState<SSHRemoteDirListing | null>(null);
  const [compBusy, setCompBusy] = useState(false);
  const [compFile, setCompFile] = useState<SSHRemoteFileContent | null>(null);
  const [compDraft, setCompDraft] = useState("");

  // Note State
  const [noteDraft, setNoteDraft] = useState("");
  const [noteSaving, setNoteSaving] = useState(false);

  useEffect(() => {
    setNoteDraft(activeHost?.note ?? "");
    setQuickOut(null);
    setCompFile(null);
  }, [activeHost?.id, activeHost?.note]);

  const loadCompanionOps = useCallback(async (hostId: string) => {
    if (!hostId) return;
    setOpsBusy(true);
    try {
      const [ops, tuns] = await Promise.all([
        berthApi.inspectSSHHostOps(hostId),
        berthApi.listSSHTunnels().catch(() => []),
      ]);
      setOpsSnap(ops);
      setTunnels(tuns);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setOpsBusy(false);
    }
  }, []);

  const loadCompanionSftp = useCallback(async (hostId: string, path = ".") => {
    if (!hostId) return;
    setCompBusy(true);
    try {
      const listing = await berthApi.listSSHRemoteDir(hostId, path);
      setCompDir(listing);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setCompBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!activeHost || !sideOpen) return;
    if (sideTab === "ops") {
      void loadCompanionOps(activeHost.id);
    } else if (sideTab === "sftp") {
      void loadCompanionSftp(activeHost.id, ".");
    }
  }, [activeHost, sideOpen, sideTab, loadCompanionOps, loadCompanionSftp]);

  const openNewSessionForHost = (hostId: string) => {
    const tab: WorkbenchSessionTab = {
      tabId: `wb-${hostId}-${Date.now()}`,
      hostId,
      splitMode: "none",
      splitHostId: hostId,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.tabId);
    store.setActiveSSHHostId(hostId);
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
        store.closeWorkbenchTab(target.hostId);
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

  const handleRunQuickCmd = async () => {
    if (!activeHost || !quickCmd.trim()) return;
    setQuickBusy(true);
    setLocalError(null);
    try {
      if (statefulMode) {
        const res = await berthApi.execSSHStateful(activeHost.id, quickCmd.trim(), true);
        setQuickOut({ cwd: res.cwd, exitCode: res.exit_code, output: res.output });
      } else {
        const res = await berthApi.execSSHHost(activeHost.id, quickCmd.trim(), true);
        setQuickOut({ exitCode: res.exit_code, output: res.output });
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setQuickBusy(false);
    }
  };

  const handleStartTunnel = async (remotePort: number, localPort = 0) => {
    if (!activeHost || remotePort <= 0) return;
    setTunnelBusy(true);
    setLocalError(null);
    try {
      const tun = await berthApi.startSSHTunnel(
        {
          host_id: activeHost.id,
          remote_port: remotePort,
          local_port: localPort > 0 ? localPort : undefined,
        },
        true,
      );
      setTunnels(await berthApi.listSSHTunnels());
      setTunnelRemotePort("");
      setTunnelLocalPort("");
      store.showToast(t("ssh.workbench.tunnelCreatedToast", { local: tun.local_addr, remote: tun.remote_addr }));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setTunnelBusy(false);
    }
  };

  if (hosts.length === 0) {
    return (
      <EmptyState
        summary={t("ssh.workbench.emptyHosts")}
        actionLabel={detached ? undefined : t("ssh.workbench.goVault")}
        onAction={detached ? undefined : () => store.setHostsTab("vault")}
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
  const hostTunnels = tunnels.filter((tun) => tun.host_id === activeHost?.id);

  return (
    <div className="ssh-workbench-shell" data-detached={detached ? "true" : undefined}>
      {/* Top session tab bar + split & sidebar toggles */}
      <div className="ssh-workbench-bar">
        <div className="ssh-workbench-tabs" role="tablist" aria-label={t("ssh.workbench.tabsAria")}>
          {tabs.map((tab, idx) => {
            const h = hosts.find((item) => item.id === tab.hostId);
            const p = h ? store.sshProbes[h.id] : undefined;
            const isActive = tab.tabId === activeTab.tabId;
            return (
              <div
                key={tab.tabId}
                role="tab"
                aria-selected={isActive}
                className="ssh-workbench-tab"
                data-active={isActive ? "true" : undefined}
                onClick={() => {
                  setActiveTabId(tab.tabId);
                  if (h) store.setActiveSSHHostId(h.id);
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
                  <button
                    type="button"
                    className="ssh-workbench-tab-close"
                    aria-label={t("ssh.workbench.closeSessionAria", { name: h?.name ?? tab.hostId })}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSessionTab(tab.tabId);
                    }}
                  >
                    <MorphIcon name="close" size={13} />
                  </button>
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
          <ActionButton
            size="sm"
            variant={sideOpen ? "secondary" : "ghost"}
            onClick={() => setSideOpen((v) => !v)}
          >
            <MorphIcon name={sideOpen ? "sidebar-open" : "sidebar-closed"} size={15} />
            <span>{sideOpen ? t("ssh.workbench.collapseSide") : t("ssh.workbench.openSide")}</span>
          </ActionButton>
        </div>
      </div>

      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <div className="ssh-workbench-body" data-side-open={sideOpen ? "true" : "false"}>
        {tabs.map((tab) => {
          const tabPrimary = hosts.find((h) => h.id === tab.hostId) ?? primaryHost;
          const tabSecondary = hosts.find((h) => h.id === tab.splitHostId) ?? tabPrimary;
          const isCurrentTab = tab.tabId === activeTab.tabId;
          return (
            <div
              key={tab.tabId}
              className="ssh-workbench-panes ssh-keepalive-layer"
              data-split={tab.splitMode}
              data-hidden={!isCurrentTab ? "true" : undefined}
            >
              <div
                className="ssh-workbench-pane"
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
                  />
                </Suspense>
              </div>

              {tab.splitMode !== "none" ? (
                <div
                  className="ssh-workbench-pane"
                  data-focused={focusedPane === "secondary" ? "true" : undefined}
                  onMouseDown={() => setFocusedPane("secondary")}
                >
                  <div
                    className="toolbar-row"
                    style={{
                      padding: "var(--space-1) var(--space-3)",
                      borderBottom: "var(--stroke-1) solid var(--mat-border-hairline)",
                    }}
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
                    />
                  </Suspense>
                </div>
              ) : null}
            </div>
          );
        })}

        {sideOpen && activeHost ? (
          <aside className="ssh-workbench-side" aria-label={t("ssh.workbench.sideAria")}>
            <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
              <SegmentedPicker
                ariaLabel={t("ssh.workbench.sideTabsAria")}
                value={sideTab}
                options={[
                  { value: "ops", label: t("ssh.workbench.tabOps") },
                  { value: "sftp", label: t("ssh.workbench.tabSftp") },
                  { value: "security", label: t("ssh.workbench.tabSecurity") },
                ]}
                onChange={setSideTab}
              />
            </div>

            {sideTab === "ops" ? (
              <div className="workspace-stack" style={{ gap: "var(--space-3)" }}>
                <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                  <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                    <strong>{t("ssh.workbench.quickCmdTitle")}</strong>
                    <label className="toolbar-row" style={{ cursor: "pointer" }}>
                      <Checkbox
                        checked={statefulMode}
                        onChange={setStatefulMode}
                        label={t("ssh.workbench.statefulAria")}
                      />
                      <span className="collection-note">{t("ssh.workbench.statefulLabel")}</span>
                    </label>
                  </div>
                  <div className="toolbar-row">
                    <TextField
                      aria-label={t("ssh.workbench.quickCmdAria")}
                      placeholder={t("ssh.workbench.quickCmdPlaceholder")}
                      style={{ flex: 1, fontFamily: "var(--font-mono)" }}
                      value={quickCmd}
                      onChange={(e) => setQuickCmd(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleRunQuickCmd();
                      }}
                    />
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={quickBusy}
                      onClick={() => void handleRunQuickCmd()}
                    >
                      {t("ssh.workbench.runBtn")}
                    </ActionButton>
                  </div>
                  {quickOut ? (
                    <div>
                      <div className="toolbar-row">
                        <StatusBadge
                          tone={quickOut.exitCode === 0 ? "ok" : "danger"}
                          label={t("ssh.common.exitCode", { code: quickOut.exitCode })}
                        />
                        {quickOut.cwd ? <code className="collection-note">{quickOut.cwd}</code> : null}
                      </div>
                      <pre className="log-terminal" style={{ maxHeight: "var(--chart-h-sm)" }}>
                        {quickOut.output || t("ssh.common.noOutput")}
                      </pre>
                    </div>
                  ) : null}
                </div>

                <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                  <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                    <strong>{t("ssh.workbench.localForwardTitle")}</strong>
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      busy={opsBusy}
                      onClick={() => void loadCompanionOps(activeHost.id)}
                    >
                      {t("ssh.common.refresh")}
                    </ActionButton>
                  </div>
                  <div className="toolbar-row">
                    <TextField
                      type="number"
                      aria-label={t("ssh.workbench.tunnelRemoteAria")}
                      placeholder={t("ssh.workbench.tunnelRemotePlaceholder")}
                      style={{ flex: 1 }}
                      value={tunnelRemotePort}
                      onChange={(e) => setTunnelRemotePort(e.target.value)}
                    />
                    <TextField
                      type="number"
                      aria-label={t("ssh.workbench.tunnelLocalAria")}
                      placeholder={t("ssh.workbench.tunnelLocalPlaceholder")}
                      style={{ width: "var(--col-metric)" }}
                      value={tunnelLocalPort}
                      onChange={(e) => setTunnelLocalPort(e.target.value)}
                    />
                    <ActionButton
                      size="sm"
                      variant="secondary"
                      busy={tunnelBusy}
                      onClick={() =>
                        void handleStartTunnel(
                          Number.parseInt(tunnelRemotePort, 10) || 0,
                          Number.parseInt(tunnelLocalPort, 10) || 0,
                        )
                      }
                    >
                      {t("ssh.workbench.forwardBtn")}
                    </ActionButton>
                  </div>

                  {hostTunnels.map((tun) => (
                    <div key={tun.id} className="toolbar-row" style={{ justifyContent: "space-between" }}>
                      <code className="collection-note tabular-nums">
                        {tun.local_addr} → {tun.remote_addr}
                      </code>
                      <div className="toolbar-row">
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => void berthApi.openLocalURL(tun.local_port).catch((e) => setLocalError(classifyError(e)))}
                        >
                          {t("ssh.workbench.openBtn")}
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={async () => {
                            await berthApi.stopSSHTunnel(tun.id);
                            setTunnels(await berthApi.listSSHTunnels());
                          }}
                        >
                          {t("ssh.workbench.disconnectBtn")}
                        </ActionButton>
                      </div>
                    </div>
                  ))}

                  {opsSnap?.ports && opsSnap.ports.length > 0 ? (
                    <div className="workspace-stack" style={{ gap: "var(--stroke-1)" }}>
                      <span className="collection-note">{t("ssh.workbench.remoteListenersHint")}</span>
                      <div className="ssh-ops-scroll">
                        {opsSnap.ports.map((pt, idx) => (
                          <div
                            key={`${pt.proto}-${pt.local_addr}-${pt.port}-${idx}`}
                            className="toolbar-row"
                            style={{ justifyContent: "space-between" }}
                          >
                            <span className="collection-note tabular-nums">
                              :{pt.port} · {pt.process || pt.proto}
                            </span>
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              disabled={tunnelBusy}
                              onClick={() => void handleStartTunnel(pt.port)}
                            >
                              {t("ssh.workbench.mapLocalBtn")}
                            </ActionButton>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>

                {(() => {
                  const allServices = opsSnap?.services ?? [];
                  const activeServices = allServices.filter(
                    (s) =>
                      s.sub === "running" ||
                      s.active === "failed" ||
                      s.active === "activating" ||
                      s.active === "reloading" ||
                      s.active === "deactivating",
                  );
                  const displayServices = activeServices.length > 0 ? activeServices : allServices;
                  const svcCountText = `${displayServices.length}${allServices.length !== displayServices.length ? `/${allServices.length}` : ""}`;
                  return (
                    <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                      <strong>{t("ssh.workbench.systemdHeading", { count: svcCountText })}</strong>
                      {displayServices.length > 0 ? (
                        <div className="ssh-ops-scroll">
                          {displayServices.map((svc) => (
                            <div key={svc.unit} className="toolbar-row" style={{ justifyContent: "space-between" }}>
                              <span
                                className="collection-note"
                                style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                              >
                                {svc.unit}
                              </span>
                              <div className="toolbar-row">
                                <StatusBadge
                                  tone={svc.sub === "running" ? "ok" : svc.active === "failed" ? "danger" : "warn"}
                                  label={svc.sub || svc.active}
                                />
                                <ActionButton
                                  size="sm"
                                  variant="ghost"
                                  onClick={async () => {
                                    await berthApi.controlSSHHostUnit(activeHost.id, "systemd", "restart", svc.unit, true);
                                    store.showToast(t("ssh.workbench.restartedServiceToast", { unit: svc.unit }));
                                    await loadCompanionOps(activeHost.id);
                                  }}
                                >
                                  {t("ssh.common.restart")}
                                </ActionButton>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <span className="collection-note">{t("ssh.workbench.noServices")}</span>
                      )}
                      {opsSnap && opsSnap.containers.length > 0 ? (
                        <>
                          <strong>{t("ssh.workbench.dockerHeading", { count: opsSnap.containers.length })}</strong>
                          <div className="ssh-ops-scroll">
                            {opsSnap.containers.map((c) => (
                              <div key={c.id || c.name} className="toolbar-row" style={{ justifyContent: "space-between" }}>
                                <span className="collection-note">{c.name}</span>
                                <div className="toolbar-row">
                                  <StatusBadge tone={c.state === "running" ? "ok" : "neutral"} label={c.state} />
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    onClick={async () => {
                                      await berthApi.controlSSHHostUnit(activeHost.id, "docker", "restart", c.name, true);
                                      store.showToast(t("ssh.workbench.restartedContainerToast", { name: c.name }));
                                      await loadCompanionOps(activeHost.id);
                                    }}
                                  >
                                    {t("ssh.common.restart")}
                                  </ActionButton>
                                </div>
                              </div>
                            ))}
                          </div>
                        </>
                      ) : null}
                    </div>
                  );
                })()}

                <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                  <strong>{t("ssh.workbench.pushTitle")}</strong>
                  <TextField
                    aria-label={t("ssh.workbench.pushFileAria")}
                    placeholder={t("ssh.workbench.pushFilePlaceholder")}
                    value={pushLocalFile}
                    onChange={(e) => setPushLocalFile(e.target.value)}
                  />
                  <div className="toolbar-row">
                    <TextField
                      aria-label={t("ssh.workbench.pushCmdAria")}
                      placeholder={t("ssh.workbench.pushCmdPlaceholder")}
                      style={{ flex: 1 }}
                      value={pushPostCmd}
                      onChange={(e) => setPushPostCmd(e.target.value)}
                    />
                    <DirectoryPicker
                      label={t("ssh.workbench.pickDirLabel")}
                      onPick={(dir) => setPushLocalFile(dir)}
                    />
                    <ActionButton
                      size="sm"
                      variant="secondary"
                      busy={pushBusy}
                      disabled={!pushLocalFile.trim()}
                      onClick={async () => {
                        setPushBusy(true);
                        try {
                          const run = await berthApi.pushAndRunSSHScript(
                            activeHost.id,
                            pushLocalFile.trim(),
                            "",
                            pushPostCmd.trim(),
                            true,
                          );
                          store.showToast(t("ssh.workbench.pushStartedToast", { title: run.title }));
                        } catch (err) {
                          setLocalError(classifyError(err as Error));
                        } finally {
                          setPushBusy(false);
                        }
                      }}
                    >
                      {t("ssh.workbench.pushBtn")}
                    </ActionButton>
                  </div>
                </div>
              </div>
            ) : sideTab === "sftp" ? (
              <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
                <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                  <code className="collection-note">{compDir?.path ?? "."}</code>
                  <div className="toolbar-row">
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      disabled={!compDir || compDir.path === "/"}
                      onClick={() => compDir && void loadCompanionSftp(activeHost.id, parentPosixPath(compDir.path))}
                    >
                      {t("ssh.common.parentDir")}
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        if (detached) {
                          void berthApi.openSSHSFTPWindow(activeHost.id);
                        } else {
                          store.setActiveSSHHostId(activeHost.id);
                          store.setHostsTab("sftp");
                        }
                      }}
                    >
                      {t("ssh.workbench.dualViewBtn")}
                    </ActionButton>
                  </div>
                </div>

                {compFile ? (
                  <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
                    <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                      <code className="collection-note">{compFile.path}</code>
                      <div className="toolbar-row">
                        <ActionButton size="sm" variant="ghost" onClick={() => setCompFile(null)}>
                          {t("ssh.common.back")}
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="primary"
                          onClick={async () => {
                            await berthApi.writeSSHRemoteFile(activeHost.id, compFile.path, compDraft, true, true);
                            store.showToast(t("ssh.workbench.savedConfigToast"));
                            setCompFile(null);
                          }}
                        >
                          {t("ssh.common.save")}
                        </ActionButton>
                      </div>
                    </div>
                    <TextAreaField
                      rows={12}
                      aria-label={t("ssh.workbench.sideEditorAria")}
                      style={{ fontFamily: "var(--font-mono)" }}
                      value={compDraft}
                      onChange={(e) => setCompDraft(e.target.value)}
                    />
                  </div>
                ) : compBusy && !compDir ? (
                  <InlineActivity label={t("ssh.workbench.loadingDir")} />
                ) : (
                  <div className="ssh-sftp-list" style={{ border: "var(--stroke-1) solid var(--mat-border-hairline)", borderRadius: "var(--radius-md)" }}>
                    {(compDir?.entries ?? []).map((entry) => (
                      <div
                        key={entry.path}
                        className="ssh-sftp-row"
                        onClick={async () => {
                          if (entry.is_dir) {
                            void loadCompanionSftp(activeHost.id, entry.path);
                          } else {
                            try {
                              const f = await berthApi.readSSHRemoteFile(activeHost.id, entry.path);
                              if (!f.binary) {
                                setCompFile(f);
                                setCompDraft(f.content);
                              }
                            } catch (err) {
                              setLocalError(classifyError(err as Error));
                            }
                          }
                        }}
                      >
                        <div className="ssh-sftp-row-main">
                          <MorphIcon name={entry.is_dir ? "folder" : "code"} size={15} />
                          <span className="ssh-sftp-row-name">{entry.name}</span>
                        </div>
                        <span className="collection-note tabular-nums">
                          {entry.is_dir ? t("ssh.common.enter") : formatRemoteBytes(entry.size)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="workspace-stack" style={{ gap: "var(--space-3)" }}>
                <SSHHardeningPanel host={activeHost} probe={activeProbe} />

                {activeHost.env_tag === "prod" || activeHost.require_confirm ? (
                  <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                    <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                      <strong>{t("ssh.workbench.agentApprovalTitle")}</strong>
                      <TagPill
                        tone={store.sshPoolStats?.approved_hosts?.[activeHost.id] ? "accent" : "neutral"}
                        label={
                          store.sshPoolStats?.approved_hosts?.[activeHost.id]
                            ? t("ssh.workbench.hostApproved")
                            : t("ssh.workbench.hostConfirmEach")
                        }
                      />
                    </div>
                    <div className="toolbar-row">
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        onClick={async () => {
                          await berthApi.grantSSHSessionApproval(30, `host:${activeHost.id}`);
                          await store.refreshSSH();
                          store.showToast(t("ssh.workbench.grant30Toast", { name: activeHost.name }));
                        }}
                      >
                        {t("ssh.workbench.grant30Btn")}
                      </ActionButton>
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          await berthApi.revokeSSHSessionApproval(`host:${activeHost.id}`);
                          await store.refreshSSH();
                          store.showToast(t("ssh.workbench.revokedToast"), "info");
                        }}
                      >
                        {t("ssh.workbench.revokeNowBtn")}
                      </ActionButton>
                    </div>
                  </div>
                ) : null}

                <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                  <strong>{t("ssh.workbench.notesTitle")}</strong>
                  <span className="collection-note">
                    {splitInlineCode(t("ssh.workbench.notesDesc")).map((seg, idx) =>
                      seg.code ? <code key={idx}>{seg.text}</code> : seg.text,
                    )}
                  </span>
                  <TextAreaField
                    rows={5}
                    aria-label={t("ssh.workbench.notesAria")}
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                  />
                  <div className="toolbar-row" style={{ justifyContent: "flex-end" }}>
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={noteSaving}
                      onClick={async () => {
                        setNoteSaving(true);
                        try {
                          await berthApi.saveSSHHost({ ...activeHost, note: noteDraft }, "");
                          await store.refreshSSH();
                          store.showToast(t("ssh.workbench.notesSavedToast"));
                        } catch (err) {
                          setLocalError(classifyError(err as Error));
                        } finally {
                          setNoteSaving(false);
                        }
                      }}
                    >
                      {t("ssh.workbench.saveNotesBtn")}
                    </ActionButton>
                  </div>
                </div>
              </div>
            )}
          </aside>
        ) : null}
      </div>
    </div>
  );
}
