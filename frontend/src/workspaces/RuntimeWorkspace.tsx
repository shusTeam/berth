import { Fragment, useEffect, useMemo, useState, type MouseEvent } from "react";
import { berthApi, classifyError, detectClientPlatform, type StructuredUIError } from "../api/client";
import type { ManagedServiceView, PortPulse, PortSlot, ProjectSummary, RuntimeSnapshot, UnregisteredService } from "../api/types";
import {
  buildUnifiedRecycleItems,
  describeService,
  formatBytes,
  formatShortRate,
  groupUnregisteredByProject,
  isDaemonLikeProcess,
} from "../api/viewModels";
import { t, useI18n } from "../i18n";
import { MemoryBreakdownBar } from "../charts/MediaFlowSankey";
import { listenerKey, PortBandStrip } from "../charts/PortBandStrip";
import { TuckStrip } from "../ui/RightOpsDock";
import { useBerthStore } from "../state/BerthStore";
import { AnchoredMenu, menuAnchor, type AnchoredMenuItem, type MenuAnchorPoint } from "../ui/AnchoredMenu";
import { CopyPill } from "../ui/CopyPill";
import { PluginHint } from "../ui/PluginHint";
import { IconTile, ListRow, MetricStrip, SearchField, Select } from "../ui/controls";
import { MorphIcon } from "../ui/MorphIcon";
import {
  ActionButton,
  CollapsibleGroup,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  FilterChipBar,
  IconButton,
  MeterRow,
  SkeletonPanel,
  StatusBadge,
  SurfacePanel,
  Tooltip,
  ViewStage,
} from "../ui/primitives";
import { TaskManager } from "./TaskManager";

export interface AppEnvironmentCardModel {
  key: string;
  projectId?: string;
  title: string;
  tileTone: "ok" | "starting" | "warn" | "danger" | "neutral";
  webEntryPort?: number;
  items: { portLabel?: string; status: { label: string; tone: string } }[];
}

export function buildAppEnvironmentCards(args: {
  data: RuntimeSnapshot;
  serviceStates: ManagedServiceView[];
  fleetProjects: ProjectSummary[];
  livePortMap: ReadonlyMap<number, PortPulse>;
  query: string;
  filterMode: "overview" | "processes";
}): AppEnvironmentCardModel[] {
  const out: AppEnvironmentCardModel[] = [];
  const usedPorts = new Set<number>();

  for (const proj of args.fleetProjects) {
    const svcs = args.serviceStates.filter((s) => s.project_id === proj.id);
    const previewMatch = proj.preview_url?.match(/:(\d+)/);
    const previewPort = previewMatch ? Number(previewMatch[1]) : undefined;
    const pulseHit = previewPort ? args.livePortMap.get(previewPort) : undefined;
    if (svcs.length === 0 && !pulseHit) continue;
    if (previewPort && pulseHit) usedPorts.add(previewPort);
    const items =
      svcs.length > 0
        ? svcs.map((s) => ({ portLabel: s.port ? `:${s.port}` : undefined, status: describeService(s) }))
        : [{ portLabel: previewPort ? `:${previewPort}` : undefined, status: { label: t("runtime.env.listeningPulse"), tone: "starting" } }];
    out.push({
      key: `proj:${proj.id}`,
      projectId: proj.id,
      title: proj.name,
      tileTone: pulseHit && svcs.length === 0 ? "starting" : svcs.some((s) => s.pid > 0) ? "ok" : "neutral",
      webEntryPort: previewPort,
      items,
    });
  }

  for (const [port] of args.livePortMap) {
    if (usedPorts.has(port)) continue;
    out.push({
      key: `pulse:${port}`,
      title: t("runtime.env.portTitle", { port }),
      tileTone: "starting",
      webEntryPort: port,
      items: [{ portLabel: `:${port}`, status: { label: t("runtime.env.listening"), tone: "starting" } }],
    });
  }
  return out;
}

function workloadLabel(kind?: string): string {
  switch (kind) {
    case "listener":
      return t("runtime.workload.listener");
    case "build":
      return t("runtime.workload.build");
    case "test":
      return t("runtime.workload.test");
    case "worker":
      return t("runtime.workload.worker");
    default:
      return t("runtime.workload.unregistered");
  }
}

/**
 * 一级菜单「概览」工作区（对齐原型 P.home 与 ADR 0020 / 0022）：
 * 顶部 4 张态势卡 + 独立语义行动卡（未登记进程带项目分布胶囊）+ 5 列运行中项目表格。
 */
export function OverviewWorkspace() {
  const { t: tr } = useI18n();
  const store = useBerthStore();
  const [showAllRunning, setShowAllRunning] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [projMenu, setProjMenu] = useState<{ project: ProjectSummary; anchor: MenuAnchorPoint } | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const projects = useMemo(() => (store.fleet?.projects ?? []).filter((p) => !p.archived), [store.fleet?.projects]);
  const runningProjects = useMemo(() => projects.filter((p) => p.running_count > 0), [projects]);
  const dirtyProjects = useMemo(
    () => projects.filter((p) => p.git.dirty_count > 0 || p.git.unpushed_count > 0),
    [projects],
  );
  const unreg = useMemo(() => store.runtime?.unregistered ?? [], [store.runtime?.unregistered]);
  const inferable = useMemo(() => unreg.filter((u) => Boolean(u.project_id && u.project_dir)), [unreg]);
  const unknownUnreg = useMemo(() => unreg.filter((u) => !u.project_id), [unreg]);
  const daemonUnreg = useMemo(() => unreg.filter(isDaemonLikeProcess), [unreg]);
  const allListeners = useMemo(
    () => (store.runtime?.port_listeners ?? []).filter((p) => p.kind !== "reserved"),
    [store.runtime?.port_listeners],
  );
  const devListeners = useMemo(() => allListeners.filter((p) => p.kind !== "external"), [allListeners]);
  const placementItems = useMemo(
    () => (store.storage?.placement.items ?? []).filter((i) => i.problem && i.decision !== "declined"),
    [store.storage?.placement.items],
  );
  const reclaimableBytes = useMemo(
    () => buildUnifiedRecycleItems(store.storage).filter((i) => i.grade === "safe").reduce((s, i) => s + i.bytes, 0),
    [store.storage],
  );
  const syncBehind = store.summary?.sync_behind ?? 0;
  const lowDisk = Boolean(
    store.summary && store.summary.hot_free_gb >= 0 && store.summary.hot_free_gb < store.summary.min_free_gb,
  );
  const hasSpaceIssue = lowDisk || placementItems.length > 0;

  const unregProjectCounts = useMemo(() => {
    const map = new Map<string, { label: string; count: number }>();
    for (const u of inferable) {
      const key = u.project_id || u.project_name || "";
      if (!key) continue;
      const cur = map.get(key) ?? { label: u.project_name || key, count: 0 };
      cur.count += 1;
      map.set(key, cur);
    }
    return [...map.values()].sort((a, b) => b.count - a.count);
  }, [inferable]);

  const unregCountByProjectId = useMemo(() => {
    const map = new Map<string, number>();
    for (const u of unreg) {
      if (!u.project_id) continue;
      map.set(u.project_id, (map.get(u.project_id) ?? 0) + 1);
    }
    return map;
  }, [unreg]);

  const projectMemMb = useMemo(() => {
    const map = new Map<string, number>();
    for (const svc of store.serviceStates) {
      const latest = svc.sparkline[svc.sparkline.length - 1];
      if (latest && latest.mem_mb > 0) {
        map.set(svc.project_id, (map.get(svc.project_id) ?? 0) + latest.mem_mb);
      }
    }
    for (const u of unreg) {
      if (u.project_id && u.mem_mb > 0) {
        map.set(u.project_id, (map.get(u.project_id) ?? 0) + u.mem_mb);
      }
    }
    return map;
  }, [store.serviceStates, unreg]);

  const expiringSSHHosts = useMemo(
    () => (store.sshHosts ?? []).filter((h) => h.days_until_expiry !== undefined && h.days_until_expiry <= 7),
    [store.sshHosts],
  );
  const alertSSHHosts = useMemo(
    () =>
      (store.sshHosts ?? []).filter((h) => {
        const pr = store.sshProbes[h.id];
        return Boolean(pr && (!pr.reachable || pr.alert || pr.disk_pct >= 90));
      }),
    [store.sshHosts, store.sshProbes],
  );

  const pendingCategories =
    (unreg.length > 0 ? 1 : 0) +
    (dirtyProjects.length > 0 ? 1 : 0) +
    (hasSpaceIssue ? 1 : 0) +
    (syncBehind > 0 ? 1 : 0) +
    (expiringSSHHosts.length > 0 ? 1 : 0) +
    (alertSSHHosts.length > 0 ? 1 : 0);

  const adoptAllInferable = async () => {
    setBusyAction("adoptAll");
    setLocalError(null);
    try {
      for (const u of inferable) {
        if (!u.project_name || !u.project_dir) continue;
        await berthApi.adoptUnregistered(
          u.project_name,
          u.project_dir,
          u.short_label,
          u.cmdline || u.short_label,
          u.ports[0] ?? 0,
        );
      }
      await store.refreshRuntime(true);
      await store.refreshFleet(true);
      store.showToast(tr("runtime.overview.toastAdopted", { count: inferable.length }));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyAction(null);
    }
  };

  const ignoreDaemonKind = async () => {
    setBusyAction("ignoreDaemon");
    setLocalError(null);
    try {
      const next = Array.from(new Set([...store.ignoredPatterns, "gradle", "kotlin", "esbuild"]));
      await berthApi.setIgnoredPatterns(next);
      await store.refreshRuntime(true);
      await store.refreshSync(false);
      store.showToast(tr("runtime.overview.toastIgnoredDaemon"));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyAction(null);
    }
  };

  const sortedRunning = useMemo(() => {
    return [...runningProjects].sort((a, b) => {
      const ua = unregCountByProjectId.get(a.id) ?? 0;
      const ub = unregCountByProjectId.get(b.id) ?? 0;
      if (ub !== ua) return ub - ua;
      return b.running_count - a.running_count;
    });
  }, [runningProjects, unregCountByProjectId]);

  const activePortByProjectId = useMemo(() => {
    const map = new Map<string, number>();
    for (const svc of store.serviceStates) {
      if (svc.status === "running" && svc.port && svc.port > 0 && !map.has(svc.project_id)) {
        map.set(svc.project_id, svc.port);
      }
    }
    for (const u of unreg) {
      if (u.project_id && u.ports.length > 0 && !map.has(u.project_id)) {
        map.set(u.project_id, u.ports[0]);
      }
    }
    return map;
  }, [store.serviceStates, unreg]);

  const recentProjects = useMemo(() => {
    return [...projects]
      .sort((a, b) => (b.git.last_commit_at || "").localeCompare(a.git.last_commit_at || ""))
      .slice(0, 3);
  }, [projects]);

  const hotDiskPct = useMemo(() => {
    const disks = store.volumes ?? store.storage?.placement.disks ?? [];
    const hot = disks.find((d) => d.media === "ssd") ?? disks[0];
    const total = hot?.total_bytes ?? 0;
    const free = hot?.free_bytes ?? 0;
    if (total <= 0) return undefined;
    return Math.round(((total - free) / total) * 100);
  }, [store.volumes, store.storage?.placement.disks]);

  const shownRunning = showAllRunning ? sortedRunning : sortedRunning.slice(0, 5);

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError ?? store.runtimeReadError} onDismiss={() => setLocalError(null)} />

      <MetricStrip
        ariaLabel={tr("runtime.overview.metricAriaLabel")}
        items={[
          {
            key: "projects",
            label: tr("runtime.overview.metricRunningProjects"),
            value: `${runningProjects.length} / ${projects.length}`,
            sub:
              runningProjects.length > 0
                ? tr("runtime.overview.metricManagedServices", {
                    count: store.serviceStates.filter((s) => s.status === "running").length,
                  })
                : tr("runtime.overview.metricGoProjects"),
            tone: runningProjects.length > 0 ? "ok" : undefined,
            onClick: () => store.navigate({ workspace: "projects" }),
          },
          {
            key: "ports",
            label: tr("runtime.overview.metricDevPorts"),
            value: String(devListeners.length),
            sub: tr("runtime.overview.metricTotalListeners", { count: allListeners.length }),
            onClick: () => store.navigate({ workspace: "machine", machineTab: "ports" }),
          },
          {
            key: "pending",
            label: tr("runtime.overview.metricPending"),
            value: pendingCategories === 0 ? tr("runtime.overview.metricHealthy") : tr("runtime.overview.metricItems", { count: pendingCategories }),
            sub:
              pendingCategories === 0
                ? tr("runtime.overview.metricAllHealthySub")
                : tr("runtime.overview.metricPendingSub", { unreg: unreg.length, dirty: dirtyProjects.length }),
            tone: unreg.length > 0 || lowDisk || expiringSSHHosts.length > 0 || alertSSHHosts.length > 0 ? "warn" : pendingCategories > 0 ? "neutral" : "ok",
            onClick: () => document.getElementById("overview-pending-section")?.scrollIntoView({ behavior: "smooth", block: "start" }),
          },
          {
            key: "disk",
            label: tr("runtime.overview.metricHotDisk"),
            value:
              store.summary && store.summary.hot_free_gb >= 0
                ? `${Math.round(store.summary.hot_free_gb)} GB`
                : tr("runtime.common.unknown"),
            sub:
              store.summary?.placement_state === "ok"
                ? tr("runtime.overview.metricPlacementOk")
                : tr("runtime.overview.metricCheckSpace"),
            tone: lowDisk ? "warn" : "ok",
            progressPct: hotDiskPct,
            onClick: () => store.navigate({ workspace: "space", spaceTab: "volumes" }),
          },
        ]}
      />

      <div className="desktop-dual-pane">
      <div id="overview-pending-section">
        <SurfacePanel title={tr("runtime.overview.pendingPanel")} flush>
          {pendingCategories === 0 ? (
            <ListRow
              leading={<IconTile icon="check" tone="ok" />}
              title={tr("runtime.overview.noPendingTitle")}
              detail={tr("runtime.overview.noPendingDetail")}
            />
          ) : (
            <>
              {unreg.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="terminal" tone="danger" />}
                  title={tr("runtime.overview.unregTitle", { count: unreg.length })}
                  meta={
                    unregProjectCounts.length > 0
                      ? unregProjectCounts
                          .slice(0, 3)
                          .map((it) => tr("runtime.overview.unregProjectCount", { label: it.label, count: it.count }))
                          .join(" · ")
                      : undefined
                  }
                  detail={
                    daemonUnreg.length > 0
                      ? tr("runtime.overview.unregDetailDaemons", {
                          inferable: inferable.length,
                          unknown: unknownUnreg.length,
                          daemons: daemonUnreg.length,
                        })
                      : tr("runtime.overview.unregDetail", {
                          inferable: inferable.length,
                          unknown: unknownUnreg.length,
                        })
                  }
                  actions={
                    <>
                      {inferable.length > 0 ? (
                        <ActionButton
                          size="sm"
                          variant="primary"
                          title={tr("runtime.overview.adoptAllTitle")}
                          busy={busyAction === "adoptAll"}
                          onClick={() => void adoptAllInferable()}
                        >
                          {tr("runtime.overview.adoptAllBtn", { count: inferable.length })}
                        </ActionButton>
                      ) : null}
                      {daemonUnreg.length > 0 ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          title={tr("runtime.overview.ignoreDaemonsTitle")}
                          busy={busyAction === "ignoreDaemon"}
                          onClick={() => void ignoreDaemonKind()}
                        >
                          {tr("runtime.overview.ignoreDaemonsBtn")}
                        </ActionButton>
                      ) : null}
                      <ActionButton
                        size="sm"
                        onClick={() => store.navigate({ workspace: "machine", machineTab: "gate" })}
                      >
                        {tr("runtime.overview.viewMore")}
                      </ActionButton>
                    </>
                  }
                />
              ) : null}

              {dirtyProjects.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="code" tone="blue" />}
                  title={tr("runtime.overview.dirtyTitle", { count: dirtyProjects.length })}
                  detail={
                    dirtyProjects
                      .slice(0, 3)
                      .map((p) =>
                        p.git.dirty_count > 0
                          ? tr("runtime.overview.dirtyProjectItem", { name: p.name, count: p.git.dirty_count })
                          : tr("runtime.overview.unpushedProjectItem", { name: p.name, count: p.git.unpushed_count }),
                      )
                      .join(" · ") +
                    (dirtyProjects.length > 3 ? tr("runtime.overview.dirtyMore", { count: dirtyProjects.length - 3 }) : "")
                  }
                  actions={
                    <ActionButton
                      size="sm"
                      onClick={() => store.navigate({ workspace: "projects", fleetFilter: "dirty" })}
                    >
                      {tr("runtime.overview.viewMore")}
                    </ActionButton>
                  }
                />
              ) : null}

              {hasSpaceIssue ? (
                <ListRow
                  leading={<IconTile icon="storage" tone={lowDisk ? "warn" : "blue"} />}
                  title={
                    tr("runtime.overview.spaceTitle", {
                      free:
                        store.summary && store.summary.hot_free_gb >= 0
                          ? `${Math.round(store.summary.hot_free_gb)} GB`
                          : tr("runtime.common.unknown"),
                    }) +
                    (reclaimableBytes > 0
                      ? tr("runtime.overview.spaceReclaimSuffix", { size: formatBytes(reclaimableBytes) })
                      : "")
                  }
                  detail={
                    placementItems.length > 0
                      ? tr("runtime.overview.spacePlacementDetail", { count: placementItems.length })
                      : tr("runtime.overview.spaceLowDetail")
                  }
                  actions={
                    <>
                      <ActionButton
                        size="sm"
                        onClick={() => store.navigate({ workspace: "space", spaceTab: "recycle" })}
                      >
                        {tr("runtime.overview.goRecycle")}
                      </ActionButton>
                      {placementItems.length > 0 ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => store.navigate({ workspace: "space", spaceTab: "volumes" })}
                        >
                          {tr("runtime.overview.placementCount", { count: placementItems.length })}
                        </ActionButton>
                      ) : null}
                    </>
                  }
                />
              ) : null}

              {syncBehind > 0 ? (
                <ListRow
                  leading={<IconTile icon="refresh" tone="accent" />}
                  title={tr("runtime.overview.syncBehindTitle", { count: syncBehind })}
                  detail={tr("runtime.overview.syncBehindDetail")}
                  actions={
                    <ActionButton
                      size="sm"
                      onClick={() => store.navigate({ workspace: "settings", settingsTab: "sync" })}
                    >
                      {tr("runtime.overview.goSync")}
                    </ActionButton>
                  }
                />
              ) : null}

              {expiringSSHHosts.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="server" tone="danger" />}
                  title={tr("runtime.overview.sshExpiringTitle", { count: expiringSSHHosts.length })}
                  detail={expiringSSHHosts
                    .slice(0, 3)
                    .map((h) =>
                      (h.days_until_expiry ?? 0) < 0
                        ? tr("runtime.overview.sshExpiredItem", { name: h.name, days: Math.abs(h.days_until_expiry ?? 0) })
                        : `${tr("runtime.overview.sshExpiringItem", { name: h.name, days: h.days_until_expiry ?? 0 })}${h.provider ? ` (${h.provider})` : ""}`,
                    )
                    .join(" · ")}
                  actions={
                    <>
                      {expiringSSHHosts[0]?.renew_url ? (
                        <ActionButton
                          size="sm"
                          variant="primary"
                          onClick={() =>
                            void berthApi
                              .launchOpener(
                                "system",
                                expiringSSHHosts[0].project_id ?? "",
                                "",
                                0,
                                expiringSSHHosts[0].id,
                                expiringSSHHosts[0].renew_url,
                              )
                              .catch((e) => setLocalError(classifyError(e as Error)))
                          }
                        >
                          {tr("runtime.overview.sshRenewBtn")}
                        </ActionButton>
                      ) : null}
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          store.setActiveSSHHostId(expiringSSHHosts[0].id);
                          store.navigate({ workspace: "hosts", hostsTab: "backup" });
                        }}
                      >
                        {tr("runtime.overview.sshMigrateOutBtn")}
                      </ActionButton>
                    </>
                  }
                />
              ) : null}

              {alertSSHHosts.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="server" tone="warn" />}
                  title={tr("runtime.overview.sshAlertTitle", { count: alertSSHHosts.length })}
                  detail={alertSSHHosts
                    .slice(0, 3)
                    .map((h) => {
                      const pr = store.sshProbes[h.id];
                      const detail =
                        pr?.alert ||
                        (!pr?.reachable
                          ? tr("runtime.overview.sshUnreachable")
                          : tr("runtime.overview.sshDiskPct", { pct: pr.disk_pct }));
                      return tr("runtime.overview.sshAlertDetail", { name: h.name, detail });
                    })
                    .join(" · ")}
                  actions={
                    <ActionButton
                      size="sm"
                      onClick={() => store.navigate({ workspace: "hosts", hostsTab: "vault" })}
                    >
                      {tr("runtime.overview.viewHosts")}
                    </ActionButton>
                  }
                />
              ) : null}
            </>
          )}
        </SurfacePanel>
      </div>

      <SurfacePanel
        title={runningProjects.length > 0 ? tr("runtime.overview.runningPanelTitle") : tr("runtime.overview.recentPanelTitle")}
        meta={runningProjects.length > 0 ? tr("runtime.overview.runningMeta", { count: runningProjects.length }) : undefined}
        actions={
          <ActionButton size="sm" variant="ghost" onClick={() => store.navigate({ workspace: "projects" })}>
            {tr("runtime.overview.allProjectsBtn")}
          </ActionButton>
        }
        flush
      >
        {runningProjects.length === 0 ? (
          recentProjects.length === 0 ? (
            <EmptyState
              summary={tr("runtime.overview.emptyRunning")}
              actionLabel={tr("runtime.overview.emptyRunningAction")}
              onAction={() => store.navigate({ workspace: "projects" })}
            />
          ) : (
            recentProjects.map((p) => (
              <ListRow
                key={p.id}
                leading={<IconTile icon="fleet" iconSrc={p.logo_data_url} />}
                title={p.name}
                meta={p.git.branch || p.kind}
                detail={p.local_path}
                actions={
                  <ActionButton
                    size="sm"
                    onClick={() => store.navigate({ workspace: "projects", openProjectId: p.id })}
                  >
                    {tr("runtime.common.open")}
                  </ActionButton>
                }
                onContextMenu={(e) => {
                  e.preventDefault();
                  setProjMenu({ project: p, anchor: menuAnchor(e) });
                }}
              />
            ))
          )
        ) : (
          <>
            {shownRunning.map((p) => {
              const projUnreg = unregCountByProjectId.get(p.id) ?? 0;
              const memMb = projectMemMb.get(p.id) ?? 0;
              const port = activePortByProjectId.get(p.id);
              return (
                <ListRow
                  key={p.id}
                  leading={
                    <IconTile
                      icon="fleet"
                      iconSrc={p.logo_data_url}
                      dotTone={projUnreg > 0 ? "warn" : "ok"}
                    />
                  }
                  title={p.name}
                  meta={
                    <span className="tabular-nums">
                      {tr("runtime.overview.projectServiceCount", { count: p.running_count })}
                      {memMb > 0 ? ` · ${Math.round(memMb)} MB` : ""}
                      {projUnreg > 0 ? tr("runtime.overview.projectUnregCount", { count: projUnreg }) : ""}
                    </span>
                  }
                  detail={p.git.branch || p.local_path}
                  status={
                    <span className="toolbar-row">
                      <StatusBadge tone="ok" label={tr("runtime.overview.projectRunningBadge", { count: p.running_count })} />
                      {port ? (
                        <CopyPill
                          label={`:${port}`}
                          value={`http://localhost:${port}`}
                          title={tr("runtime.common.openInBrowserTitle", { port })}
                          onActivate={() =>
                            void berthApi.openLocalURL(port).catch((e) => setLocalError(classifyError(e as Error)))
                          }
                        />
                      ) : null}
                    </span>
                  }
                  actions={
                    <span className="toolbar-row">
                      <IconButton
                        icon="external"
                        label={tr("runtime.overview.openNewWindow", { name: p.name })}
                        onClick={() =>
                          void berthApi
                            .openProjectWindow(p.id, p.name, "services")
                            .catch((e) => setLocalError(classifyError(e as Error)))
                        }
                      />
                      <ActionButton
                        size="sm"
                        onClick={() => store.navigate({ workspace: "projects", openProjectId: p.id })}
                      >
                        {tr("runtime.common.open")}
                      </ActionButton>
                    </span>
                  }
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setProjMenu({ project: p, anchor: menuAnchor(e) });
                  }}
                />
              );
            })}
            {runningProjects.length > 5 ? (
              <div className="table-foot-row">
                <ActionButton size="sm" variant="ghost" onClick={() => setShowAllRunning((v) => !v)}>
                  {showAllRunning ? tr("runtime.common.collapse") : tr("runtime.overview.showAllRunning", { count: runningProjects.length })}
                </ActionButton>
              </div>
            ) : null}
          </>
        )}
      </SurfacePanel>
      </div>

      {projMenu ? (
        <AnchoredMenu
          anchor={projMenu.anchor}
          label={tr("runtime.overview.projMenuLabel", { name: projMenu.project.name })}
          onClose={() => setProjMenu(null)}
          items={[
            {
              label: tr("runtime.overview.menuOpenWindow"),
              action: () =>
                void berthApi
                  .openProjectWindow(projMenu.project.id, projMenu.project.name, "services")
                  .catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: tr("runtime.overview.menuOpenDetails"),
              action: () => store.navigate({ workspace: "projects", openProjectId: projMenu.project.id }),
            },
            {
              label: tr("runtime.overview.menuOpenDir"),
              action: () =>
                void berthApi
                  .openDirectory(projMenu.project.local_path)
                  .catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: tr("runtime.overview.menuCopyPath"),
              action: () => {
                void navigator.clipboard
                  .writeText(projMenu.project.local_path)
                  .then(() => store.showToast(tr("runtime.overview.toastCopiedPath")))
                  .catch(() => undefined);
              },
            },
            {
              label: tr("runtime.overview.menuStopAll"),
              danger: true,
              dividerBefore: true,
              action: () =>
                void store
                  .controlServices("stop", projMenu.project.id)
                  .catch((e) => setLocalError(classifyError(e as Error))),
            },
          ]}
        />
      ) : null}
    </div>
  );
}

/**
 * 一级菜单「设备 · 本机」工作区（ADR 0020 / 0022 / 0031）：
 * 子页签：资源（去重单卡 MeterRow + 稳定防跳进程表）/ 进程与门禁 / 端口 / Docker 引擎。
 */
export function MachineWorkspace({
  standaloneTab,
}: {
  standaloneTab?: "ports" | "docker";
} = {}) {
  const { t: tr, locale } = useI18n();
  const store = useBerthStore();
  const { setMachineTab, refreshRuntime, refreshMachine } = store;
  useEffect(() => {
    if (!standaloneTab) return;
    setMachineTab(standaloneTab);
    void refreshRuntime(false);
    void refreshMachine(false);
  }, [standaloneTab, setMachineTab, refreshRuntime, refreshMachine]);
  const [portScope, setPortScope] = useState<"dev" | "unreg" | "sys" | "all">("dev");
  const [portQuery, setPortQuery] = useState("");
  const [dockerScope, setDockerScope] = useState<"all" | "running" | "stopped">("all");
  const [dockerQuery, setDockerQuery] = useState("");
  const [killTarget, setKillTarget] = useState<{ u: UnregisteredService; port?: number } | null>(null);
  const [killError, setKillError] = useState<StructuredUIError | null>(null);
  const [adoptRestartTarget, setAdoptRestartTarget] = useState<{
    u: UnregisteredService;
    projectName: string;
    projectDir: string;
  } | null>(null);
  const [adoptRestartError, setAdoptRestartError] = useState<StructuredUIError | null>(null);
  const [busyGateKey, setBusyGateKey] = useState<string | null>(null);
  const [busyContainerId, setBusyContainerId] = useState<string | null>(null);
  const [assignTargetProj, setAssignTargetProj] = useState<Record<string, string>>({});
  const [rowMenu, setRowMenu] = useState<{ label: string; anchor: MenuAnchorPoint; items: AnchoredMenuItem[] } | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const openContextMenu = (event: MouseEvent<HTMLElement>, label: string, items: AnchoredMenuItem[]) => {
    event.preventDefault();
    setRowMenu({ label, anchor: menuAnchor(event), items });
  };

  const copyText = (text: string, toastText: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => store.showToast(toastText))
      .catch(() => undefined);
  };

  const mon = store.monitor;
  const unregList = useMemo(() => store.runtime?.unregistered ?? [], [store.runtime?.unregistered]);
  const unregByPid = useMemo(() => new Map(unregList.map((u) => [u.identity.pid, u])), [unregList]);
  const unregGroups = useMemo(() => groupUnregisteredByProject(unregList), [unregList]);

  const portListeners = store.runtime?.port_listeners;
  const portBands = store.runtime?.port_bands;
  const driftPorts = useMemo(() => {
    const set = new Set<number>();
    for (const v of store.runtime?.gate_violations ?? []) {
      if (v.port && v.port > 0 && (v.code === "port_drift" || v.code.includes("drift"))) {
        set.add(v.port);
      }
    }
    return set;
  }, [store.runtime?.gate_violations]);
  // 只依赖端口字段：runtime 里进程、服务等其他字段变化时不重算端口列表。
  const allSlots = useMemo(() => {
    const raw = portListeners ?? portBands?.flatMap((b) => b.slots) ?? [];
    return raw.filter((s) => s.kind !== "reserved");
  }, [portListeners, portBands]);

  const portCounts = useMemo(
    () => ({
      dev: allSlots.filter((s) => s.kind !== "external").length,
      unreg: allSlots.filter((s) => s.kind === "unregistered").length,
      sys: allSlots.filter((s) => s.kind === "external").length,
      all: allSlots.length,
    }),
    [allSlots],
  );

  const filteredPorts = useMemo(() => {
    const q = portQuery.trim().toLowerCase();
    return allSlots.filter((s: PortSlot) => {
      if (portScope === "dev" && s.kind === "external") return false;
      if (portScope === "unreg" && s.kind !== "unregistered") return false;
      if (portScope === "sys" && s.kind !== "external") return false;
      if (q && !`${s.port} ${s.owner_label} ${s.project_id ?? ""} ${s.container_name ?? ""}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [allSlots, portScope, portQuery]);

  const portGroups = useMemo(() => {
    const map = new Map<string, PortSlot[]>();
    for (const s of filteredPorts) {
      const key =
        s.group_label ||
        s.project_id ||
        (s.container_name
          ? tr("runtime.machine.dockerContainersGroup")
          : s.owner_label || tr("runtime.machine.otherProcessesGroup"));
      const list = map.get(key) ?? [];
      list.push(s);
      map.set(key, list);
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [filteredPorts, locale, tr]);

  const containers = useMemo(() => store.docker?.containers ?? [], [store.docker?.containers]);
  const filteredContainers = useMemo(() => {
    const q = dockerQuery.trim().toLowerCase();
    return containers.filter((c) => {
      if (dockerScope === "running" && !c.running) return false;
      if (dockerScope === "stopped" && c.running) return false;
      if (q && !`${c.name} ${c.image_name} ${c.project ?? ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [containers, dockerScope, dockerQuery]);

  const projects = useMemo(() => (store.fleet?.projects ?? []).filter((p) => !p.archived), [store.fleet?.projects]);
  // 归属项目下拉的选项只算一次，所有未注册进程分组共用，不在每个分组渲染时重新 map。
  const projectOptions = useMemo(() => projects.map((p) => ({ value: p.id, label: p.name })), [projects]);

  const adoptItemsToProject = async (
    busyKey: string,
    projName: string,
    projDir: string,
    items: UnregisteredService[],
  ) => {
    setBusyGateKey(busyKey);
    setLocalError(null);
    try {
      for (const u of items) {
        await berthApi.adoptUnregistered(
          projName,
          projDir,
          u.short_label,
          u.cmdline || u.short_label,
          u.ports[0] ?? 0,
        );
      }
      await store.refreshRuntime(true);
      await store.refreshFleet(true);
      store.showToast(
        items.length > 1
          ? tr("runtime.machine.toastAdoptedMulti", { count: items.length, project: projName })
          : tr("runtime.machine.toastAdoptedOne", {
              label: items[0]?.short_label ?? tr("runtime.common.process"),
              project: projName,
            }),
      );
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyGateKey(null);
    }
  };

  const ignoreProcessLabel = async (label: string) => {
    setLocalError(null);
    try {
      const next = Array.from(new Set([...store.ignoredPatterns, label]));
      await berthApi.setIgnoredPatterns(next);
      await store.refreshRuntime(true);
      await store.refreshSync(false);
      store.showToast(tr("runtime.common.toastIgnoredRule", { label }));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    }
  };

  const stopProcess = async (u: UnregisteredService) => {
    setBusyGateKey(`kill:${u.identity.pid}`);
    setKillError(null);
    try {
      const snap = await berthApi.stopUnregistered(u.identity);
      setKillTarget(null);
      await store.refreshRuntime(false, snap);
      store.showToast(tr("runtime.machine.toastStoppedProc", { label: u.short_label, pid: u.identity.pid }));
    } catch (err) {
      setKillError(classifyError(err as Error));
    } finally {
      setBusyGateKey(null);
    }
  };

  if (!store.runtime && !mon) {
    return <SkeletonPanel rows={4} error={store.runtimeReadError} onRetry={() => void store.refreshRuntime(true)} />;
  }

  const memPct = mon?.mem_pct ?? store.memory?.used_pct ?? 0;
  const memValueText =
    store.memory && Number.isFinite(store.memory.total_gb) && Number.isFinite(store.memory.available_gb)
      ? `${Math.max(0, store.memory.total_gb - store.memory.available_gb).toFixed(1)} / ${store.memory.total_gb.toFixed(0)} GB`
      : mon
        ? `${Math.round(mon.mem_pct)}%`
        : tr("runtime.common.unknown");
  const diskBps = mon ? mon.disk_read_bps + mon.disk_write_bps : 0;
  const diskPct = mon ? Math.min(100, (diskBps / (200 * 1024 * 1024)) * 100) : 0;
  const netBps = mon ? mon.net_rx_bps + mon.net_tx_bps : 0;
  const netPct = mon ? Math.min(100, (netBps / (50 * 1024 * 1024)) * 100) : 0;

  const activeMachineTab = standaloneTab ?? store.machineTab;

  return (
    <ViewStage activeKey={activeMachineTab} className="workspace-stack">
      <div className="workspace-stack">
      <FeedbackBanner error={localError ?? store.runtimeReadError} onDismiss={() => setLocalError(null)} />

      {activeMachineTab === "resources" ? (
        <>
          <SurfacePanel
            title={tr("runtime.machine.hardwareLoad")}
            actions={
              <ActionButton
                size="sm"
                variant="ghost"
                icon="external"
                onClick={() =>
                  void berthApi
                    .openToolWindow("task-manager", "/?view=task-manager", tr("common.win.taskManager"), 681, 581, true)
                    .catch((e) => setLocalError(classifyError(e as Error)))
                }
              >
                {tr("common.win.taskManager")}
              </ActionButton>
            }
          >
            <div className="meter-list">
              <MeterRow label="CPU" pct={mon?.cpu_pct ?? 0} valueText={mon ? `${Math.round(mon.cpu_pct)}%` : tr("runtime.common.unknown")} />
              <MeterRow label={tr("runtime.common.memory")} pct={memPct} valueText={memValueText} />
              {mon?.gpu_pct != null ? (
                <MeterRow label="GPU" pct={mon.gpu_pct} valueText={`${Math.round(mon.gpu_pct)}%`} />
              ) : null}
              <MeterRow
                label={tr("runtime.machine.diskIo")}
                pct={diskPct}
                valueText={mon ? `${formatShortRate(mon.disk_read_bps)} / ${formatShortRate(mon.disk_write_bps)}` : tr("runtime.common.unknown")}
                tone="accent"
              />
              <MeterRow
                label={tr("runtime.machine.netIo")}
                pct={netPct}
                valueText={mon ? `↓${formatShortRate(mon.net_rx_bps)} ↑${formatShortRate(mon.net_tx_bps)}` : tr("runtime.common.unknown")}
                tone="ok"
              />
            </div>
            {store.memory ? (
              <MemoryBreakdownBar sample={store.memory} platform={detectClientPlatform()} />
            ) : null}
          </SurfacePanel>

          <TaskManager embedded />
        </>
      ) : null}

      {activeMachineTab === "gate" ? (
        <>
          {(store.runtime?.gate_violations ?? []).length > 0 ? (
            <SurfacePanel title={tr("runtime.machine.gateViolationsTitle", { count: store.runtime?.gate_violations.length ?? 0 })} flush>
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>{tr("runtime.common.project")}</th>
                      <th>{tr("runtime.machine.colIssue")}</th>
                      <th>{tr("runtime.machine.colRemediation")}</th>
                      <th className="col-center">{tr("runtime.machine.colSeverity")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(store.runtime?.gate_violations ?? []).map((v, i) => (
                      <tr key={`${v.project_id}-${i}`}>
                        <td><strong>{v.project_name}</strong></td>
                        <td>{v.summary}</td>
                        <td><span className="collection-note">{v.remediation}</span></td>
                        <td className="col-center">
                          <StatusBadge
                            tone={v.severity === "blocked" ? "danger" : "warn"}
                            label={v.severity === "blocked" ? tr("runtime.common.blocked") : tr("runtime.common.warn")}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </SurfacePanel>
          ) : null}

          {unregGroups.length === 0 ? (
            <div className="att-card">
              <div className="att-card-head">
                <span className="att-icon" data-tone="ok" aria-hidden="true">
                  <MorphIcon name="check" />
                </span>
                <div className="att-copy">
                  <strong>{tr("runtime.machine.noUnregTitle")}</strong>
                  <small>{tr("runtime.machine.noUnregDesc")}</small>
                </div>
              </div>
            </div>
          ) : (
            unregGroups.map((grp) => {
              const selectedProjId = assignTargetProj[grp.key] ?? projects[0]?.id ?? "";
              const selectedProj = projects.find((p) => p.id === selectedProjId) ?? projects[0];
              return (
                <CollapsibleGroup
                  key={grp.key}
                  title={grp.label}
                  count={grp.items.length}
                  defaultOpen={grp.items.length <= 5}
                  summary={grp.items.slice(0, 3).map((x) => x.short_label).join(" · ")}
                  actions={
                    grp.projectId ? (
                      <ActionButton
                        size="sm"
                        variant="primary"
                        busy={busyGateKey === `grp:${grp.key}`}
                        onClick={() =>
                          void adoptItemsToProject(
                            `grp:${grp.key}`,
                            grp.items[0]?.project_name || grp.label,
                            grp.items[0]?.project_dir || "",
                            grp.items,
                          )
                        }
                      >
                        {tr("runtime.machine.adoptAllTo", { label: grp.label })}
                      </ActionButton>
                    ) : projects.length > 0 ? (
                      <>
                        <Select
                          label={tr("runtime.machine.selectAdoptProject")}
                          value={selectedProjId}
                          onChange={(val) => setAssignTargetProj((cur) => ({ ...cur, [grp.key]: val }))}
                          options={projectOptions}
                        />
                        <ActionButton
                          size="sm"
                          variant="primary"
                          disabled={!selectedProj}
                          disabledReason={!selectedProj ? tr("runtime.machine.selectProjectFirst") : undefined}
                          busy={busyGateKey === `grp:${grp.key}`}
                          onClick={() => {
                            if (!selectedProj) return;
                            void adoptItemsToProject(`grp:${grp.key}`, selectedProj.name, selectedProj.local_path, grp.items);
                          }}
                        >
                          {tr("runtime.machine.adoptToSelected")}
                        </ActionButton>
                      </>
                    ) : null
                  }
                >
                  <SurfacePanel flush>
                    <div className="table-scroll">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>{tr("runtime.common.process")}</th>
                            <th>{tr("runtime.machine.colKind")}</th>
                            <th className="col-num">PID</th>
                            <th className="col-num">{tr("runtime.common.port")}</th>
                            <th className="col-num">{tr("runtime.common.memory")}</th>
                            <th className="col-actions">{tr("runtime.common.actions")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {grp.items.map((u) => {
                            const adoptName = grp.projectId ? u.project_name || grp.label : selectedProj?.name || "";
                            const adoptDir = grp.projectId ? u.project_dir || "" : selectedProj?.local_path || "";
                            return (
                              <Fragment key={u.identity.pid}>
                                <tr
                                  onContextMenu={(e) =>
                                    openContextMenu(e, tr("runtime.machine.procMenuLabel", { label: u.short_label }), [
                                      ...(adoptName
                                        ? [
                                            {
                                              label: tr("runtime.machine.menuStopAdopt", { name: adoptName }),
                                              action: () => {
                                                setAdoptRestartError(null);
                                                setAdoptRestartTarget({
                                                  u,
                                                  projectName: adoptName,
                                                  projectDir: adoptDir,
                                                });
                                              },
                                            },
                                            {
                                              label: tr("runtime.machine.menuAdoptTo", { name: adoptName }),
                                              action: () =>
                                                void adoptItemsToProject(`one:${u.identity.pid}`, adoptName, adoptDir, [u]),
                                            },
                                          ]
                                        : []),
                                      {
                                        label: tr("runtime.common.copyPidLabel", { pid: u.identity.pid }),
                                        action: () =>
                                          copyText(
                                            String(u.identity.pid),
                                            tr("runtime.common.toastCopiedPid", { pid: u.identity.pid }),
                                          ),
                                      },
                                      ...(u.cmdline
                                        ? [
                                            {
                                              label: tr("runtime.machine.menuCopyCmd"),
                                              action: () => copyText(u.cmdline, tr("runtime.machine.toastCopiedCmd")),
                                            },
                                          ]
                                        : []),
                                      {
                                        label: tr("runtime.machine.menuIgnoreProc"),
                                        action: () => void ignoreProcessLabel(u.short_label),
                                      },
                                      {
                                        label: tr("runtime.machine.menuStopProc"),
                                        danger: true,
                                        dividerBefore: true,
                                        action: () => setKillTarget({ u }),
                                      },
                                    ])
                                  }
                                >
                                  <td>
                                    <Tooltip
                                      label={
                                        [
                                          u.identity.exe ? tr("runtime.common.exeTooltip", { exe: u.identity.exe }) : "",
                                          u.cmdline ? tr("runtime.common.cmdTooltip", { cmd: u.cmdline }) : "",
                                        ]
                                          .filter(Boolean)
                                          .join(" · ") || undefined
                                      }
                                    >
                                      <strong>{u.short_label}</strong>
                                    </Tooltip>
                                    {u.cwd || u.cmdline ? (
                                      <Tooltip
                                        label={
                                          [
                                            u.cmdline ? tr("runtime.common.cmdTooltip", { cmd: u.cmdline }) : "",
                                            u.identity.exe ? tr("runtime.common.exeTooltip", { exe: u.identity.exe }) : "",
                                            u.cwd ? tr("runtime.common.dirTooltip", { dir: u.cwd }) : "",
                                          ]
                                            .filter(Boolean)
                                            .join(" · ") || undefined
                                        }
                                      >
                                        <span className="table-cell-sub">
                                          {u.cwd || u.cmdline}
                                        </span>
                                      </Tooltip>
                                    ) : null}
                                  </td>
                                  <td>
                                    <span className="tag-pill">{workloadLabel(u.workload_kind)}</span>
                                  </td>
                                  <td className="col-num">{u.identity.pid}</td>
                                  <td className="col-num">
                                    {u.ports.length > 0 ? (
                                      <span className="table-row-actions">
                                        {u.ports.slice(0, 2).map((port) => (
                                          <CopyPill
                                            key={port}
                                            label={`:${port}`}
                                            value={`http://localhost:${port}`}
                                            title={tr("runtime.common.openInBrowserTitle", { port })}
                                            onActivate={() =>
                                              void berthApi
                                                .openLocalURL(port)
                                                .catch((err) => setLocalError(classifyError(err as Error)))
                                            }
                                          />
                                        ))}
                                        {u.ports.length > 2 ? (
                                          <Tooltip label={tr("runtime.machine.allListeningPorts", { ports: u.ports.map((p) => `:${p}`).join(", ") })}>
                                            <span className="collection-note tabular-nums">+{u.ports.length - 2}</span>
                                          </Tooltip>
                                        ) : null}
                                      </span>
                                    ) : (
                                      "—"
                                    )}
                                  </td>
                                  <td className="col-num">{Math.round(u.mem_mb)} MB</td>
                                  <td className="col-actions">
                                    <span className="table-row-actions row-hover-actions">
                                      {adoptName ? (
                                        <>
                                          <ActionButton
                                            size="sm"
                                            variant="ghost"
                                            title={tr("runtime.machine.stopAdoptTitle")}
                                            busy={busyGateKey === `adoptrestart:${u.identity.pid}`}
                                            onClick={() => {
                                              setAdoptRestartError(null);
                                              setAdoptRestartTarget({
                                                u,
                                                projectName: adoptName,
                                                projectDir: adoptDir,
                                              });
                                            }}
                                          >
                                            {tr("runtime.machine.stopAdoptBtn")}
                                          </ActionButton>
                                          <ActionButton
                                            size="sm"
                                            variant="ghost"
                                            title={tr("runtime.machine.adoptTitle")}
                                            busy={busyGateKey === `one:${u.identity.pid}`}
                                            onClick={() =>
                                              void adoptItemsToProject(`one:${u.identity.pid}`, adoptName, adoptDir, [u])
                                            }
                                          >
                                            {tr("runtime.machine.adoptBtn")}
                                          </ActionButton>
                                        </>
                                      ) : null}
                                      <ActionButton
                                        size="sm"
                                        variant="ghost"
                                        title={tr("runtime.machine.ignoreBtnTitle", { label: u.short_label })}
                                        onClick={() => void ignoreProcessLabel(u.short_label)}
                                      >
                                        {tr("runtime.machine.ignoreBtn")}
                                      </ActionButton>
                                      <ActionButton
                                        size="sm"
                                        variant="ghost"
                                        title={tr("runtime.machine.stopBtnTitle", { pid: u.identity.pid })}
                                        onClick={() =>
                                          setKillTarget({ u })
                                        }
                                      >
                                        {tr("runtime.common.stop")}
                                      </ActionButton>
                                    </span>
                                  </td>
                                </tr>
                              </Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </SurfacePanel>
                </CollapsibleGroup>
              );
            })
          )}
        </>
      ) : null}

      {activeMachineTab === "ports" ? (
        <>
          <div className="desktop-toolbar">
            <div className="desktop-toolbar-lead">
              <FilterChipBar<"dev" | "unreg" | "sys" | "all">
                ariaLabel={tr("runtime.ports.scopeAria")}
                value={portScope}
                onChange={setPortScope}
                items={[
                  { value: "dev", label: tr("runtime.ports.scopeDev"), count: portCounts.dev },
                  { value: "unreg", label: tr("runtime.common.unregistered"), count: portCounts.unreg },
                  { value: "sys", label: tr("runtime.ports.scopeSys"), count: portCounts.sys },
                  { value: "all", label: tr("runtime.common.all"), count: portCounts.all },
                ]}
              />
            </div>
            <div className="desktop-toolbar-actions">
              <SearchField
                label={tr("runtime.ports.searchLabel")}
                value={portQuery}
                onChange={setPortQuery}
                placeholder={tr("runtime.ports.searchPlaceholder")}
              />
              {!standaloneTab ? (
                <>
                  <IconButton
                    icon="external"
                    label={tr("runtime.ports.openPortsWindow")}
                    onClick={() =>
                      void berthApi.openPortsWindow().catch((e) => setLocalError(classifyError(e as Error)))
                    }
                  />
                  <IconButton
                    icon="container"
                    label={tr("runtime.ports.openDockerWindow")}
                    onClick={() =>
                      void berthApi.openDockerWindow().catch((e) => setLocalError(classifyError(e as Error)))
                    }
                  />
                </>
              ) : null}
            </div>
          </div>

          {(portBands ?? []).length > 0 ? (
            <TuckStrip
              title={tr("runtime.ports.bandStripTitle")}
              summary={tr("runtime.ports.bandStripSummary", { dev: portCounts.dev, all: portCounts.all })}
              storageKey="machine.portBandStrip"
              defaultOpen
            >
              <PortBandStrip
                bands={portBands ?? []}
                driftPorts={driftPorts}
                selectedKey={
                  portQuery.trim()
                    ? (() => {
                        const hit = allSlots.find((s) => String(s.port) === portQuery.trim());
                        return hit ? listenerKey(hit) : null;
                      })()
                    : null
                }
                onSelectSlot={(slot) => {
                  setPortQuery(String(slot.port));
                  if (portScope === "dev" && slot.kind === "external") {
                    setPortScope("all");
                  } else if (portScope === "unreg" && slot.kind !== "unregistered") {
                    setPortScope("all");
                  } else if (portScope === "sys" && slot.kind !== "external") {
                    setPortScope("all");
                  }
                }}
              />
            </TuckStrip>
          ) : null}

          {(store.runtime?.port_diagnostics ?? []).length > 0 ? (
            <SurfacePanel title={tr("runtime.ports.diagTitle")} flush>
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th className="col-num">{tr("runtime.common.port")}</th>
                      <th>{tr("runtime.ports.colOwner")}</th>
                      <th>{tr("runtime.ports.colDiag")}</th>
                      <th className="col-center">{tr("runtime.machine.colKind")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(store.runtime?.port_diagnostics ?? []).map((diag, idx) => (
                      <tr key={`${diag.port}-${idx}`}>
                        <td className="col-num">
                          <CopyPill
                            label={`:${diag.port}`}
                            value={`http://localhost:${diag.port}`}
                            title={tr("runtime.common.openInBrowserTitle", { port: diag.port })}
                            tone="neutral"
                            onActivate={() =>
                              void berthApi
                                .openLocalURL(diag.port)
                                .catch((e) => setLocalError(classifyError(e as Error)))
                            }
                          />
                        </td>
                        <td>{diag.owner_label || "—"}</td>
                        <td><span className="collection-note">{diag.message}</span></td>
                        <td className="col-center">
                          <StatusBadge
                            tone="warn"
                            label={diag.kind === "reserved" ? tr("runtime.ports.diagReserved") : tr("runtime.ports.diagWildcard")}
                            tooltip={
                              diag.kind === "reserved"
                                ? tr("runtime.ports.diagReservedTip")
                                : tr("runtime.ports.diagWildcardTip")
                            }
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </SurfacePanel>
          ) : null}

          {portGroups.length === 0 ? (
            <SurfacePanel>
              <EmptyState summary={tr("runtime.ports.empty")} />
            </SurfacePanel>
          ) : (
            portGroups.map(([groupName, slots]) => (
              <CollapsibleGroup
                key={groupName}
                title={groupName}
                count={slots.length}
                defaultOpen={slots.length <= 6}
                summary={slots.slice(0, 8).map((s) => `:${s.port}`).join(" · ")}
              >
                <SurfacePanel flush>
                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th className="col-num">{tr("runtime.common.port")}</th>
                          <th>{tr("runtime.ports.colProcSvc")}</th>
                          <th>{tr("runtime.ports.colAddrPid")}</th>
                          <th className="col-center">{tr("runtime.ports.colSource")}</th>
                          <th className="col-actions">{tr("runtime.common.actions")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {slots.map((s) => {
                          const unregMatch = s.pid > 0 ? unregByPid.get(s.pid) : undefined;
                          const rowKey = `${s.port}-${s.pid}-${s.container_id ?? ""}`;
                          return (
                            <Fragment key={rowKey}>
                              <tr
                                onContextMenu={(e) =>
                                  openContextMenu(e, tr("runtime.ports.menuLabel", { port: s.port }), [
                                    {
                                      label: tr("runtime.ports.menuOpenUrl", { port: s.port }),
                                      action: () =>
                                        void berthApi
                                          .openLocalURL(s.port)
                                          .catch((err) => setLocalError(classifyError(err as Error))),
                                    },
                                    {
                                      label: tr("runtime.ports.menuCopyUrl"),
                                      action: () =>
                                        copyText(
                                          `http://localhost:${s.port}`,
                                          tr("runtime.ports.toastCopiedText", { text: `http://localhost:${s.port}` }),
                                        ),
                                    },
                                    {
                                      label: tr("runtime.ports.menuCopyPort", { port: s.port }),
                                      action: () =>
                                        copyText(String(s.port), tr("runtime.ports.toastCopiedPort", { port: s.port })),
                                    },
                                    ...(s.container_id
                                      ? [
                                          {
                                            label: tr("runtime.ports.menuCopyContainerId"),
                                            action: () => copyText(s.container_id!, tr("runtime.ports.toastCopiedContainerId")),
                                          },
                                        ]
                                      : []),
                                    ...(unregMatch
                                      ? [
                                          {
                                            label: tr("runtime.ports.menuStopListener"),
                                            danger: true,
                                            dividerBefore: true,
                                            action: () => setKillTarget({ u: unregMatch, port: s.port }),
                                          },
                                        ]
                                      : []),
                                  ])
                                }
                              >
                                <td className="col-num">
                                  <CopyPill
                                    label={`:${s.port}`}
                                    value={`http://localhost:${s.port}`}
                                    title={tr("runtime.common.openInBrowserTitle", { port: s.port })}
                                    tone={s.kind === "conflict" ? "warn" : "neutral"}
                                    onActivate={() =>
                                      void berthApi
                                        .openLocalURL(s.port)
                                        .catch((e) => setLocalError(classifyError(e as Error)))
                                    }
                                  />
                                </td>
                                <td>
                                  {unregMatch && (unregMatch.cmdline || unregMatch.identity.exe) ? (
                                    <Tooltip
                                      label={
                                        [
                                          unregMatch.cmdline ? tr("runtime.common.cmdTooltip", { cmd: unregMatch.cmdline }) : "",
                                          unregMatch.identity.exe ? tr("runtime.common.exeTooltip", { exe: unregMatch.identity.exe }) : "",
                                        ]
                                          .filter(Boolean)
                                          .join(" · ") || undefined
                                      }
                                    >
                                      <span>{s.owner_label}</span>
                                    </Tooltip>
                                  ) : (
                                    s.owner_label
                                  )}
                                </td>
                                <td>
                                  <span className="collection-note tabular-nums">
                                    {s.addresses?.join(", ") || (s.pid > 0 ? `PID ${s.pid}` : s.container_name || "—")}
                                  </span>
                                </td>
                                <td className="col-center">
                                  <StatusBadge
                                    tone={
                                      s.kind === "conflict"
                                        ? "danger"
                                        : s.kind === "unregistered"
                                          ? "warn"
                                          : s.kind === "managed"
                                            ? "ok"
                                            : "neutral"
                                    }
                                    label={
                                      s.container_name
                                        ? tr("runtime.ports.badgeContainer")
                                        : s.kind === "managed"
                                          ? tr("runtime.ports.badgeManaged")
                                          : s.kind === "unregistered"
                                            ? tr("runtime.common.unregistered")
                                            : s.kind === "conflict"
                                              ? tr("runtime.ports.badgeConflict")
                                              : tr("runtime.ports.badgeExternal")
                                    }
                                    tooltip={
                                      s.kind === "conflict"
                                        ? tr("runtime.ports.tipConflict")
                                        : s.kind === "unregistered"
                                          ? tr("runtime.ports.tipUnregistered")
                                          : undefined
                                    }
                                  />
                                </td>
                                <td className="col-actions">
                                  <span className="table-row-actions row-hover-actions">
                                    <ActionButton
                                      size="sm"
                                      variant="ghost"
                                      onClick={() =>
                                        void berthApi
                                          .openLocalURL(s.port)
                                          .catch((e) => setLocalError(classifyError(e as Error)))
                                      }
                                    >
                                      {tr("runtime.common.open")}
                                    </ActionButton>
                                    {unregMatch?.project_name && unregMatch?.project_dir ? (
                                      <ActionButton
                                        size="sm"
                                        variant="ghost"
                                        title={tr("runtime.ports.stopAdoptTip")}
                                        busy={busyGateKey === `adoptrestart:${unregMatch.identity.pid}`}
                                        onClick={() => {
                                          setAdoptRestartError(null);
                                          setAdoptRestartTarget({
                                            u: unregMatch,
                                            projectName: unregMatch.project_name!,
                                            projectDir: unregMatch.project_dir!,
                                          });
                                        }}
                                      >
                                        {tr("runtime.machine.stopAdoptBtn")}
                                      </ActionButton>
                                    ) : null}
                                    {unregMatch ? (
                                      <ActionButton
                                        size="sm"
                                        variant="ghost"
                                        title={tr("runtime.ports.stopListenerTip", { pid: unregMatch.identity.pid, port: s.port })}
                                        onClick={() =>
                                          setKillTarget({ u: unregMatch, port: s.port })
                                        }
                                      >
                                        {tr("runtime.common.stop")}
                                      </ActionButton>
                                    ) : null}
                                  </span>
                                </td>
                              </tr>
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </SurfacePanel>
              </CollapsibleGroup>
            ))
          )}
        </>
      ) : null}

      {activeMachineTab === "docker" ? (
        <>
          <div className="desktop-toolbar">
            <div className="desktop-toolbar-lead">
              <FilterChipBar<"all" | "running" | "stopped">
                ariaLabel={tr("runtime.docker.scopeAria")}
                value={dockerScope}
                onChange={setDockerScope}
                items={[
                  { value: "all", label: tr("runtime.common.all"), count: containers.length },
                  { value: "running", label: tr("runtime.common.running"), count: containers.filter((c) => c.running).length },
                  { value: "stopped", label: tr("runtime.common.stopped"), count: containers.filter((c) => !c.running).length },
                ]}
              />
            </div>
            <div className="desktop-toolbar-actions">
              <SearchField
                label={tr("runtime.docker.searchLabel")}
                value={dockerQuery}
                onChange={setDockerQuery}
                placeholder={tr("runtime.docker.searchPlaceholder")}
              />
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => store.navigate({ workspace: "space", spaceTab: "recycle" })}
              >
                {tr("runtime.docker.cleanUnused")}
              </ActionButton>
            </div>
          </div>

          {store.activeMenuActions("container").length === 0 ? (
            <PluginHint pluginId="lazydocker" feature={tr("runtime.docker.pluginFeature")} />
          ) : null}
          <SurfacePanel
            title={tr("runtime.docker.panelTitle")}
            meta={
              store.docker?.available
                ? tr("runtime.docker.metaCounts", {
                    running: containers.filter((c) => c.running).length,
                    total: containers.length,
                  })
                : tr("runtime.docker.metaDisconnected")
            }
            flush
          >
            {!store.docker?.available ? (
              <EmptyState summary={store.docker?.unavailable_reason || tr("runtime.docker.emptyEngine")} />
            ) : filteredContainers.length === 0 ? (
              <EmptyState
                summary={
                  containers.length === 0 ? tr("runtime.docker.emptyContainers") : tr("runtime.docker.emptyFiltered")
                }
              />
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>{tr("runtime.docker.panelTitle")}</th>
                      <th>{tr("runtime.docker.colImage")}</th>
                      <th>{tr("runtime.common.project")}</th>
                      <th className="col-center">{tr("runtime.common.status")}</th>
                      <th className="col-actions">{tr("runtime.common.actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredContainers.map((c) => {
                      const controlContainer = (action: "start" | "stop" | "restart") => {
                        setBusyContainerId(c.id);
                        setLocalError(null);
                        const toastKey =
                          action === "stop"
                            ? "runtime.docker.toastStopped"
                            : action === "restart"
                              ? "runtime.docker.toastRestarted"
                              : "runtime.docker.toastStarted";
                        void berthApi
                          .controlDockerContainer(c.id, action)
                          .then(() => store.refreshMachine(true))
                          .then(() => store.showToast(tr(toastKey, { name: c.name })))
                          .catch((e) => setLocalError(classifyError(e as Error)))
                          .finally(() => setBusyContainerId(null));
                      };
                      return (
                        <tr
                          key={c.id}
                          onContextMenu={(e) =>
                            openContextMenu(e, tr("runtime.docker.menuLabel", { name: c.name }), [
                              {
                                label: tr("runtime.docker.menuViewLogs"),
                                action: () =>
                                  void berthApi
                                    .openServiceLogWindow(c.project || "docker", c.name, c.id, true)
                                    .catch((err) => setLocalError(classifyError(err as Error))),
                              },
                              {
                                label: tr("runtime.docker.menuRestart"),
                                action: () => controlContainer("restart"),
                              },
                              {
                                label: c.running ? tr("runtime.docker.menuStop") : tr("runtime.docker.menuStart"),
                                danger: c.running,
                                action: () => controlContainer(c.running ? "stop" : "start"),
                              },
                              {
                                label: tr("runtime.ports.menuCopyContainerId"),
                                dividerBefore: true,
                                action: () => copyText(c.id, tr("runtime.ports.toastCopiedContainerId")),
                              },
                              {
                                label: tr("runtime.docker.menuCopyImage"),
                                action: () => copyText(c.image_name, tr("runtime.docker.toastCopiedImage")),
                              },
                            ])
                          }
                        >
                          <td>
                            <span className="table-cell-primary">
                              <strong>{c.name}</strong>
                              <CopyPill label={c.id.slice(0, 12)} value={c.id} />
                            </span>
                          </td>
                          <td><span className="collection-note">{c.image_name}</span></td>
                          <td><span className="collection-note">{c.project || "—"}</span></td>
                          <td className="col-center">
                            <StatusBadge
                              tone={c.running ? "ok" : "neutral"}
                              label={c.running ? tr("runtime.common.running") : tr("runtime.common.stopped")}
                            />
                          </td>
                          <td className="col-actions">
                            <span className="table-row-actions row-hover-actions">
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                title={tr("runtime.docker.logsTip")}
                                onClick={() =>
                                  void berthApi
                                    .openServiceLogWindow(c.project || "docker", c.name, c.id, true)
                                    .catch((err) => setLocalError(classifyError(err as Error)))
                                }
                              >
                                {tr("runtime.docker.logsBtn")}
                              </ActionButton>
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                busy={busyContainerId === c.id}
                                onClick={() => controlContainer(c.running ? "stop" : "start")}
                              >
                                {c.running ? tr("runtime.common.stop") : tr("runtime.common.start")}
                              </ActionButton>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </SurfacePanel>
        </>
      ) : null}

      {rowMenu ? (
        <AnchoredMenu
          anchor={rowMenu.anchor}
          label={rowMenu.label}
          items={rowMenu.items}
          onClose={() => setRowMenu(null)}
        />
      ) : null}

      <ConfirmDialog
        open={Boolean(killTarget)}
        danger
        title={killTarget?.port ? tr("runtime.dialog.releasePortTitle", { port: killTarget.port }) : tr("runtime.dialog.killProcTitle")}
        items={killTarget ? [`${killTarget.u.short_label} (PID ${killTarget.u.identity.pid})`] : []}
        consequence={
          killTarget?.port
            ? tr("runtime.dialog.killPortConsequence")
            : tr("runtime.dialog.killProcConsequence")
        }
        confirmLabel={tr("runtime.dialog.killProcTitle")}
        busy={Boolean(killTarget) && busyGateKey === `kill:${killTarget?.u.identity.pid}`}
        error={killError}
        onConfirm={() => {
          if (killTarget) void stopProcess(killTarget.u);
        }}
        onCancel={() => {
          setKillTarget(null);
          setKillError(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(adoptRestartTarget)}
        title={tr("runtime.dialog.adoptRestartTitle")}
        items={
          adoptRestartTarget
            ? [
                `${adoptRestartTarget.u.short_label} (PID ${adoptRestartTarget.u.identity.pid})`,
                tr("runtime.dialog.adoptRestartProject", { name: adoptRestartTarget.projectName }),
                ...(adoptRestartTarget.u.ports.length > 0
                  ? [tr("runtime.dialog.adoptRestartPort", { port: adoptRestartTarget.u.ports[0] })]
                  : []),
              ]
            : []
        }
        consequence={tr("runtime.dialog.adoptRestartConsequence")}
        confirmLabel={tr("runtime.machine.stopAdoptBtn")}
        busy={Boolean(adoptRestartTarget) && busyGateKey === `adoptrestart:${adoptRestartTarget?.u.identity.pid}`}
        error={adoptRestartError}
        onCancel={() => {
          setAdoptRestartTarget(null);
          setAdoptRestartError(null);
        }}
        onConfirm={() => {
          if (!adoptRestartTarget) return;
          const target = adoptRestartTarget;
          const svcName =
            target.u.short_label.trim().replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || "service";
          setBusyGateKey(`adoptrestart:${target.u.identity.pid}`);
          setAdoptRestartError(null);
          void berthApi
            .adoptAndRestartService(
              target.u.identity,
              target.projectName,
              target.projectDir,
              svcName,
              target.u.cmdline || target.u.identity.exe || target.u.short_label,
              target.u.ports[0] ?? 0,
              true,
            )
            .then((snap) => {
              setAdoptRestartTarget(null);
              return Promise.all([store.refreshRuntime(false, snap), store.refreshFleet(true)]);
            })
            .then(() => store.showToast(tr("runtime.dialog.toastAdoptRestarted", { service: svcName, project: target.projectName })))
            .catch((err) => setAdoptRestartError(classifyError(err as Error)))
            .finally(() => setBusyGateKey(null));
        }}
      />
      </div>
    </ViewStage>
  );
}
