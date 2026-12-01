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
import { formatRemoteBytes, parentPosixPath } from "./sshFormatting";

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
            const restored: WorkbenchSessionTab[] = saved.tabs.map((t, idx) => ({
              tabId: t.tab_id || `wb-${t.host_id}-${idx + 1}`,
              hostId: t.host_id,
              splitMode:
                t.split_mode === "horizontal" || t.split_mode === "vertical" ? t.split_mode : "none",
              splitHostId: t.split_host_id || t.host_id,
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
        .filter((t) => !t.container)
        .map((t) => ({
          tab_id: t.tabId,
          host_id: t.hostId,
          split_mode: t.splitMode,
          split_host_id: t.splitHostId,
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
        (t) => t.hostId === ctrTarget.hostId && t.container === ctrTarget.container,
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
      const existing = prev.find((t) => t.hostId === targetId && !t.container);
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
      const target = prev.find((t) => t.tabId === tabId);
      if (target) {
        closePersistentPaneSession(`wb:${target.tabId}:primary`);
        closePersistentPaneSession(`wb:${target.tabId}:secondary:${target.splitHostId}`);
      }
      const next = prev.filter((t) => t.tabId !== tabId);
      if (activeTabId === tabId) {
        setActiveTabId(next[next.length - 1]?.tabId ?? "");
      }
      if (target && !next.some((t) => t.hostId === target.hostId)) {
        store.closeWorkbenchTab(target.hostId);
      }
      return next;
    });
  };

  const toggleSplit = (mode: "horizontal" | "vertical") => {
    if (!activeTab) return;
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === activeTab.tabId
          ? {
              ...t,
              splitMode: t.splitMode === mode ? "none" : mode,
              splitHostId: t.splitHostId || t.hostId,
            }
          : t,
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
      store.showToast(`已建立本地安全隧道 ${tun.local_addr} → ${tun.remote_addr}`);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setTunnelBusy(false);
    }
  };

  if (hosts.length === 0) {
    return (
      <EmptyState
        summary="尚未配置远程主机，先在主机库添加一台服务器即可开启多标签分屏终端工作台"
        actionLabel={detached ? undefined : "前往主机库"}
        onAction={detached ? undefined : () => store.setHostsTab("vault")}
      />
    );
  }

  if (!activeTab) {
    return (
      <div className="workspace-stack">
        <EmptyState
          summary="当前没有打开的 SSH 会话标签，选择一台远程主机立即建立交互终端"
          actionLabel={`连接 ${hosts[0].name}`}
          onAction={() => openNewSessionForHost(hosts[0].id)}
        />
      </div>
    );
  }

  const primaryHost = hosts.find((h) => h.id === activeTab.hostId) ?? hosts[0];
  const hostTunnels = tunnels.filter((t) => t.host_id === activeHost?.id);

  return (
    <div className="ssh-workbench-shell" data-detached={detached ? "true" : undefined}>
      {/* 顶部多会话标签栏 + 分屏与侧栏控制 */}
      <div className="ssh-workbench-bar">
        <div className="ssh-workbench-tabs" role="tablist" aria-label="SSH 终端会话标签">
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
                  {tab.container ? ` · 容器 ${tab.container}` : ""}
                </span>
                {!tab.container && tabs.filter((x) => x.hostId === tab.hostId && !x.container).length > 1 ? (
                  <span className="collection-note">#{idx + 1}</span>
                ) : null}
                {tab.splitMode !== "none" ? <StatusBadge tone="info" label="分屏" /> : null}
                {tabs.length > 1 || !detached ? (
                  <button
                    type="button"
                    className="ssh-workbench-tab-close"
                    aria-label={`关闭会话 ${h?.name ?? tab.hostId}`}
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
            label="新建主机终端标签"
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
            <span>左右分屏</span>
          </ActionButton>
          <ActionButton
            size="sm"
            variant={activeTab.splitMode === "vertical" ? "primary" : "ghost"}
            onClick={() => toggleSplit("vertical")}
          >
            上下分屏
          </ActionButton>
          {activeHost ? (
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() => void berthApi.openSSHHostSystemTerminal(activeHost.id).catch((e) => setLocalError(classifyError(e)))}
            >
              系统终端
            </ActionButton>
          ) : null}
          {!detached && activeHost ? (
            <ActionButton
              size="sm"
              variant="secondary"
              onClick={() => void berthApi.openSSHWorkbenchWindow(activeHost.id, sideTab).catch((e) => setLocalError(classifyError(e)))}
            >
              独立窗口
            </ActionButton>
          ) : null}
          <ActionButton
            size="sm"
            variant={sideOpen ? "secondary" : "ghost"}
            onClick={() => setSideOpen((v) => !v)}
          >
            <MorphIcon name={sideOpen ? "sidebar-open" : "sidebar-closed"} size={15} />
            <span>{sideOpen ? "收起侧栏" : "伴随运维"}</span>
          </ActionButton>
        </div>
      </div>

      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {/* 主体：左多标签常驻分屏终端（0ms 瞬切） + 右可折叠伴随运维/SFTP/安全侧栏 */}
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
                <Suspense fallback={<InlineActivity label="正在连接主终端…" />}>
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
                    <span className="collection-note">副屏主机：</span>
                    <Select
                      label="切换副屏连接主机"
                      value={tabSecondary.id}
                      options={hosts.map((h) => ({ value: h.id, label: h.name }))}
                      onChange={(hid) => {
                        if (hid !== tab.splitHostId) {
                          closePersistentPaneSession(`wb:${tab.tabId}:secondary:${tab.splitHostId}`);
                        }
                        setTabs((prev) =>
                          prev.map((t) => (t.tabId === tab.tabId ? { ...t, splitHostId: hid } : t)),
                        );
                      }}
                    />
                  </div>
                  <Suspense fallback={<InlineActivity label="正在连接分屏终端…" />}>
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
          <aside className="ssh-workbench-side" aria-label="伴随运维与安全侧栏">
            <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
              <SegmentedPicker
                ariaLabel="伴随侧栏切换"
                value={sideTab}
                options={[
                  { value: "ops", label: "运维与隧道" },
                  { value: "sftp", label: "伴随文件" },
                  { value: "security", label: "安全与备注" },
                ]}
                onChange={setSideTab}
              />
            </div>

            {sideTab === "ops" ? (
              <div className="workspace-stack" style={{ gap: "var(--space-3)" }}>
                {/* 有状态快捷命令执行 */}
                <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                  <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                    <strong>快捷命令执行</strong>
                    <label className="toolbar-row" style={{ cursor: "pointer" }}>
                      <Checkbox
                        checked={statefulMode}
                        onChange={setStatefulMode}
                        label="保持工作目录与环境变量"
                      />
                      <span className="collection-note">保持 cd 状态</span>
                    </label>
                  </div>
                  <div className="toolbar-row">
                    <TextField
                      aria-label="工作台快捷远程命令"
                      placeholder="如 cd /var/log && ls -lh"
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
                      执行
                    </ActionButton>
                  </div>
                  {quickOut ? (
                    <div>
                      <div className="toolbar-row">
                        <StatusBadge
                          tone={quickOut.exitCode === 0 ? "ok" : "danger"}
                          label={`退出码 ${quickOut.exitCode}`}
                        />
                        {quickOut.cwd ? <code className="collection-note">{quickOut.cwd}</code> : null}
                      </div>
                      <pre className="log-terminal" style={{ maxHeight: "var(--chart-h-sm)" }}>
                        {quickOut.output || "(无输出)"}
                      </pre>
                    </div>
                  ) : null}
                </div>

                {/* 127.0.0.1 本地端口转发隧道 */}
                <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                  <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                    <strong>本地端口转发 (127.0.0.1)</strong>
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      busy={opsBusy}
                      onClick={() => void loadCompanionOps(activeHost.id)}
                    >
                      刷新
                    </ActionButton>
                  </div>
                  <div className="toolbar-row">
                    <TextField
                      type="number"
                      aria-label="远端转发目标端口"
                      placeholder="远端端口 如 5432"
                      style={{ flex: 1 }}
                      value={tunnelRemotePort}
                      onChange={(e) => setTunnelRemotePort(e.target.value)}
                    />
                    <TextField
                      type="number"
                      aria-label="本机回环监听端口"
                      placeholder="本地端口(可空)"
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
                      转发
                    </ActionButton>
                  </div>

                  {hostTunnels.map((t) => (
                    <div key={t.id} className="toolbar-row" style={{ justifyContent: "space-between" }}>
                      <code className="collection-note tabular-nums">
                        {t.local_addr} → {t.remote_addr}
                      </code>
                      <div className="toolbar-row">
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => void berthApi.openLocalURL(t.local_port).catch((e) => setLocalError(classifyError(e)))}
                        >
                          打开
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={async () => {
                            await berthApi.stopSSHTunnel(t.id);
                            setTunnels(await berthApi.listSSHTunnels());
                          }}
                        >
                          断开
                        </ActionButton>
                      </div>
                    </div>
                  ))}

                  {opsSnap?.ports && opsSnap.ports.length > 0 ? (
                    <div className="workspace-stack" style={{ gap: "var(--stroke-1)" }}>
                      <span className="collection-note">远端监听端口（点击一键映射回本机）：</span>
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
                              映射本地
                            </ActionButton>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>

                {/* systemd 服务与 Docker 容器 */}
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
                  return (
                    <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                      <strong>
                        systemd 运行与异常服务 ({displayServices.length}
                        {allServices.length !== displayServices.length ? `/${allServices.length}` : ""})
                      </strong>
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
                                    store.showToast(`已重启 ${svc.unit}`);
                                    await loadCompanionOps(activeHost.id);
                                  }}
                                >
                                  重启
                                </ActionButton>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <span className="collection-note">暂无已采集服务</span>
                      )}
                      {opsSnap && opsSnap.containers.length > 0 ? (
                        <>
                          <strong>Docker 容器 ({opsSnap.containers.length})</strong>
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
                                      store.showToast(`已重启容器 ${c.name}`);
                                      await loadCompanionOps(activeHost.id);
                                    }}
                                  >
                                    重启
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

                {/* 离线包 / 脚本一键推送执行 */}
                <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                  <strong>推送本机脚本/离线包并执行</strong>
                  <TextField
                    aria-label="本机脚本或离线包路径"
                    placeholder="本机脚本或离线包绝对路径"
                    value={pushLocalFile}
                    onChange={(e) => setPushLocalFile(e.target.value)}
                  />
                  <div className="toolbar-row">
                    <TextField
                      aria-label="推送后执行命令"
                      placeholder="可选执行命令（{remote} 代表远端路径）"
                      style={{ flex: 1 }}
                      value={pushPostCmd}
                      onChange={(e) => setPushPostCmd(e.target.value)}
                    />
                    <DirectoryPicker
                      label="选目录"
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
                          store.showToast(`已启动远程推送执行任务：${run.title}`);
                        } catch (err) {
                          setLocalError(classifyError(err as Error));
                        } finally {
                          setPushBusy(false);
                        }
                      }}
                    >
                      推送执行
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
                      上级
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
                      双栏视图
                    </ActionButton>
                  </div>
                </div>

                {compFile ? (
                  <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
                    <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                      <code className="collection-note">{compFile.path}</code>
                      <div className="toolbar-row">
                        <ActionButton size="sm" variant="ghost" onClick={() => setCompFile(null)}>
                          返回
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="primary"
                          onClick={async () => {
                            await berthApi.writeSSHRemoteFile(activeHost.id, compFile.path, compDraft, true, true);
                            store.showToast("已备份并保存远端配置");
                            setCompFile(null);
                          }}
                        >
                          保存
                        </ActionButton>
                      </div>
                    </div>
                    <TextAreaField
                      rows={12}
                      aria-label="伴随侧栏远端文件编辑"
                      style={{ fontFamily: "var(--font-mono)" }}
                      value={compDraft}
                      onChange={(e) => setCompDraft(e.target.value)}
                    />
                  </div>
                ) : compBusy && !compDir ? (
                  <InlineActivity label="正在读取远端目录…" />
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
                          {entry.is_dir ? "进入" : formatRemoteBytes(entry.size)}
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
                      <strong>Agent 临时免审授权</strong>
                      <TagPill
                        tone={store.sshPoolStats?.approved_hosts?.[activeHost.id] ? "accent" : "neutral"}
                        label={store.sshPoolStats?.approved_hosts?.[activeHost.id] ? "本机已放行" : "每次需确认"}
                      />
                    </div>
                    <div className="toolbar-row">
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        onClick={async () => {
                          await berthApi.grantSSHSessionApproval(30, `host:${activeHost.id}`);
                          await store.refreshSSH();
                          store.showToast(`已为 ${activeHost.name} 开启 30 分钟免审窗口`);
                        }}
                      >
                        放行 30 分钟
                      </ActionButton>
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          await berthApi.revokeSSHSessionApproval(`host:${activeHost.id}`);
                          await store.refreshSSH();
                          store.showToast("已撤回临时授权", "info");
                        }}
                      >
                        立即撤回
                      </ActionButton>
                    </div>
                  </div>
                ) : null}

                <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
                  <strong>人机共享主机台账备注</strong>
                  <span className="collection-note">
                    记录业务目录、端口约定与禁区，Agent 执行 <code>berth ssh inspect</code> 时会自动读取遵守。
                  </span>
                  <TextAreaField
                    rows={5}
                    aria-label="工作台主机备注编辑"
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
                          store.showToast("已保存主机台账备注");
                        } catch (err) {
                          setLocalError(classifyError(err as Error));
                        } finally {
                          setNoteSaving(false);
                        }
                      }}
                    >
                      保存备注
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
