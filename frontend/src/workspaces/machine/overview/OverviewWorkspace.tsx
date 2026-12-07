import { useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { ProjectSummary } from "../../../api/types";
import { buildUnifiedRecycleItems, formatBytes, isDaemonLikeProcess } from "../../../api/viewModels";
import { useNav } from "../../../state/nav";
import { useHosts } from "../../../state/hosts";
import { useProjects } from "../../../state/projects";
import { useMachine } from "../../../state/machine";
import { useSpace } from "../../../state/space";
import { useSettingsStore } from "../../../state/settings";
import { useFeedback } from "../../../state/feedback";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "../../../ui/overlays";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { IconTile, ListRow, MetricStrip } from "../../../ui/data";
import { CopyPill, StatusLeds } from "../../../ui/readouts";
import { EmptyState, FeedbackBanner } from "../../../ui/overlays";
import { useI18n } from "../../../i18n";

function OverviewSection({ id, title, meta, children }: { id?: string; title: string; meta?: string; children: ReactNode }) {
  return (
    <section id={id} className="mc-overview-section" aria-label={title}>
      <header className="mc-overview-section-head">
        <h2>{title}</h2>
        {meta ? <span className="tabular-nums">{meta}</span> : null}
      </header>
      <div className="mc-overview-section-body">{children}</div>
    </section>
  );
}

/** 一级菜单「概览」：顶部态势条 + 贴边分组的待处理与项目清单。 */
export function OverviewWorkspace() {
  const { t } = useI18n();
  const navStore = useNav();
  const hostsStore = useHosts();
  const projectsStore = useProjects();
  const machineStore = useMachine();
  const spaceStore = useSpace();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const [showAllRunning, setShowAllRunning] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [projMenu, setProjMenu] = useState<{ project: ProjectSummary; anchor: MenuAnchorPoint } | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const projects = useMemo(() => (projectsStore.fleet?.projects ?? []).filter((p) => !p.archived), [projectsStore.fleet?.projects]);
  const runningProjects = useMemo(() => projects.filter((p) => p.running_count > 0), [projects]);
  const dirtyProjects = useMemo(() => projects.filter((p) => p.git.dirty_count > 0 || p.git.unpushed_count > 0), [projects]);
  const unreg = useMemo(() => machineStore.runtime?.unregistered ?? [], [machineStore.runtime?.unregistered]);
  const inferable = useMemo(() => unreg.filter((u) => Boolean(u.project_id && u.project_dir)), [unreg]);
  const unknownUnreg = useMemo(() => unreg.filter((u) => !u.project_id), [unreg]);
  const daemonUnreg = useMemo(() => unreg.filter(isDaemonLikeProcess), [unreg]);
  const allListeners = useMemo(() => (machineStore.runtime?.port_listeners ?? []).filter((p) => p.kind !== "reserved"), [machineStore.runtime?.port_listeners]);
  const devListeners = useMemo(() => allListeners.filter((p) => p.kind !== "external"), [allListeners]);
  const placementItems = useMemo(
    () => (spaceStore.storage?.placement.items ?? []).filter((i) => i.problem && i.decision !== "declined"),
    [spaceStore.storage?.placement.items],
  );
  const reclaimableBytes = useMemo(
    () => buildUnifiedRecycleItems(spaceStore.storage).filter((i) => i.grade === "safe").reduce((sum, i) => sum + i.bytes, 0),
    [spaceStore.storage],
  );
  const syncBehind = machineStore.summary?.sync_behind ?? 0;
  const lowDisk = Boolean(machineStore.summary && machineStore.summary.hot_free_gb >= 0 && machineStore.summary.hot_free_gb < machineStore.summary.min_free_gb);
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
    for (const u of unreg) if (u.project_id) map.set(u.project_id, (map.get(u.project_id) ?? 0) + 1);
    return map;
  }, [unreg]);

  const projectMemMb = useMemo(() => {
    const map = new Map<string, number>();
    for (const svc of projectsStore.serviceStates) {
      const latest = svc.sparkline[svc.sparkline.length - 1];
      if (latest && latest.mem_mb > 0) map.set(svc.project_id, (map.get(svc.project_id) ?? 0) + latest.mem_mb);
    }
    for (const u of unreg) {
      if (u.project_id && u.mem_mb > 0) map.set(u.project_id, (map.get(u.project_id) ?? 0) + u.mem_mb);
    }
    return map;
  }, [projectsStore.serviceStates, unreg]);

  const expiringSSHHosts = useMemo(() => (hostsStore.sshHosts ?? []).filter((h) => h.days_until_expiry !== undefined && h.days_until_expiry <= 7), [hostsStore.sshHosts]);
  const alertSSHHosts = useMemo(
    () => (hostsStore.sshHosts ?? []).filter((h) => {
      const probe = hostsStore.sshProbes[h.id];
      return Boolean(probe && (!probe.reachable || probe.alert || probe.disk_pct >= 90));
    }),
    [hostsStore.sshHosts, hostsStore.sshProbes],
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
        await berthApi.adoptUnregistered(u.project_name, u.project_dir, u.short_label, u.cmdline || u.short_label, u.ports[0] ?? 0);
      }
      await machineStore.refreshRuntime(true);
      await projectsStore.refreshFleet(true);
      feedbackStore.showToast(t("runtime.overview.toastAdopted", { count: inferable.length }));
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
      const next = Array.from(new Set([...settingsStore.ignoredPatterns, "gradle", "kotlin", "esbuild"]));
      await berthApi.setIgnoredPatterns(next);
      await machineStore.refreshRuntime(true);
      await settingsStore.refreshSync(false);
      feedbackStore.showToast(t("runtime.overview.toastIgnoredDaemon"));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyAction(null);
    }
  };

  const sortedRunning = useMemo(
    () => [...runningProjects].sort((a, b) => {
      const diff = (unregCountByProjectId.get(b.id) ?? 0) - (unregCountByProjectId.get(a.id) ?? 0);
      return diff !== 0 ? diff : b.running_count - a.running_count;
    }),
    [runningProjects, unregCountByProjectId],
  );
  const activePortByProjectId = useMemo(() => {
    const map = new Map<string, number>();
    for (const svc of projectsStore.serviceStates) {
      if (svc.status === "running" && svc.port && svc.port > 0 && !map.has(svc.project_id)) map.set(svc.project_id, svc.port);
    }
    for (const u of unreg) {
      if (u.project_id && u.ports.length > 0 && !map.has(u.project_id)) map.set(u.project_id, u.ports[0]);
    }
    return map;
  }, [projectsStore.serviceStates, unreg]);
  const recentProjects = useMemo(
    () => [...projects].sort((a, b) => (b.git.last_commit_at || "").localeCompare(a.git.last_commit_at || "")).slice(0, 3),
    [projects],
  );
  const hotDiskPct = useMemo(() => {
    const disks = spaceStore.volumes ?? spaceStore.storage?.placement.disks ?? [];
    const hot = disks.find((d) => d.media === "ssd") ?? disks[0];
    const total = hot?.total_bytes ?? 0;
    const free = hot?.free_bytes ?? 0;
    return total <= 0 ? undefined : Math.round(((total - free) / total) * 100);
  }, [spaceStore.volumes, spaceStore.storage?.placement.disks]);
  const shownRunning = showAllRunning ? sortedRunning : sortedRunning.slice(0, 5);

  const openProjectMenu = (event: MouseEvent<HTMLElement>, project: ProjectSummary) => {
    event.preventDefault();
    setProjMenu({ project, anchor: menuAnchor(event) });
  };

  const projectRows = (list: ProjectSummary[]) => list.map((project) => {
    const projUnreg = unregCountByProjectId.get(project.id) ?? 0;
    const memMb = projectMemMb.get(project.id) ?? 0;
    const port = activePortByProjectId.get(project.id);
    return (
      <ListRow
        key={project.id}
        leading={<IconTile icon="fleet" iconSrc={project.logo_data_url} dotTone={projUnreg > 0 ? "warn" : project.running_count > 0 ? "ok" : "neutral"} />}
        title={project.name}
        meta={
          <span className="tabular-nums">
            {project.running_count > 0 ? t("runtime.overview.projectServiceCount", { count: project.running_count }) : project.git.branch || project.kind}
            {memMb > 0 ? ` · ${Math.round(memMb)} MB` : ""}
            {projUnreg > 0 ? t("runtime.overview.projectUnregCount", { count: projUnreg }) : ""}
          </span>
        }
        status={
          project.running_count > 0 ? (
            <span className="mc-inline-status">
              <StatusLeds size="sm" leds={[{ tone: "ok", label: t("runtime.overview.projectRunningBadge", { count: project.running_count }) }]} />
              {port ? (
                <CopyPill
                  label={`:${port}`}
                  value={`http://localhost:${port}`}
                  title={t("runtime.common.openInBrowserTitle", { port })}
                  onActivate={() => void berthApi.openLocalURL(port).catch((err) => setLocalError(classifyError(err as Error)))}
                />
              ) : null}
            </span>
          ) : undefined
        }
        actions={
          <span className="mc-inline-actions">
            <IconButton
              icon="external"
              label={t("runtime.overview.openNewWindow", { name: project.name })}
              onClick={() => void berthApi.openProjectWindow(project.id, project.name, "services").catch((err) => setLocalError(classifyError(err as Error)))}
            />
            <ActionButton size="sm" variant="secondary" onClick={() => navStore.navigate({ workspace: "projects", openProjectId: project.id })}>
              {t("runtime.common.open")}
            </ActionButton>
          </span>
        }
        className="mc-project-row"
        onDoubleActivate={() => navStore.navigate({ workspace: "projects", openProjectId: project.id })}
        onContextMenu={(event) => openProjectMenu(event, project)}
      />
    );
  });

  return (
    <div className="mc-overview-page">
      <FeedbackBanner error={localError ?? machineStore.runtimeReadError} onDismiss={() => setLocalError(null)} />
      <MetricStrip
        ariaLabel={t("runtime.overview.metricAriaLabel")}
        items={[
          {
            key: "projects",
            label: t("runtime.overview.metricRunningProjects"),
            value: `${runningProjects.length} / ${projects.length}`,
            sub: t("runtime.overview.metricManagedServices", { count: projectsStore.serviceStates.filter((s) => s.status === "running").length }),
            tone: runningProjects.length > 0 ? "ok" : undefined,
            onClick: () => navStore.navigate({ workspace: "projects" }),
          },
          {
            key: "ports",
            label: t("runtime.overview.metricDevPorts"),
            value: String(devListeners.length),
            sub: t("runtime.overview.metricTotalListeners", { count: allListeners.length }),
            onClick: () => navStore.navigate({ workspace: "machine", machineTab: "ports" }),
          },
          {
            key: "pending",
            label: t("runtime.overview.metricPending"),
            value: pendingCategories === 0 ? t("runtime.overview.metricHealthy") : t("runtime.overview.metricItems", { count: pendingCategories }),
            sub: pendingCategories === 0 ? t("runtime.overview.metricAllHealthySub") : t("runtime.overview.metricPendingSub", { unreg: unreg.length, dirty: dirtyProjects.length }),
            tone: unreg.length > 0 || lowDisk || expiringSSHHosts.length > 0 || alertSSHHosts.length > 0 ? "warn" : pendingCategories > 0 ? "neutral" : "ok",
            onClick: () => document.getElementById("overview-pending-section")?.scrollIntoView({ behavior: "smooth", block: "start" }),
          },
          {
            key: "disk",
            label: t("runtime.overview.metricHotDisk"),
            value: machineStore.summary && machineStore.summary.hot_free_gb >= 0 ? `${Math.round(machineStore.summary.hot_free_gb)} GB` : t("runtime.common.unknown"),
            sub: machineStore.summary?.placement_state === "ok" ? t("runtime.overview.metricPlacementOk") : t("runtime.overview.metricCheckSpace"),
            tone: lowDisk ? "warn" : "ok",
            progressPct: hotDiskPct,
            onClick: () => navStore.navigate({ workspace: "space", spaceTab: "volumes" }),
          },
        ]}
      />
      <div className="mc-overview-grid">
        <OverviewSection id="overview-pending-section" title={t("runtime.overview.metricPending")} meta={pendingCategories > 0 ? t("runtime.v2.overview.pendingCategories", { count: pendingCategories }) : t("runtime.overview.metricHealthy")}>
          {pendingCategories === 0 ? (
            <ListRow leading={<IconTile icon="check" tone="ok" />} title={t("runtime.overview.noPendingTitle")} meta={t("runtime.overview.noPendingDetail")} />
          ) : (
            <>
              {unreg.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="terminal" tone="danger" />}
                  title={t("runtime.overview.unregTitle", { count: unreg.length })}
                  meta={[unregProjectCounts.length > 0 ? unregProjectCounts.slice(0, 3).map((it) => t("runtime.overview.unregProjectCount", { label: it.label, count: it.count })).join(" · ") : "", daemonUnreg.length > 0 ? t("runtime.v2.overview.unregCountsDaemons", { inferable: inferable.length, unknown: unknownUnreg.length, daemons: daemonUnreg.length }) : t("runtime.v2.overview.unregCounts", { inferable: inferable.length, unknown: unknownUnreg.length })].filter(Boolean).join(" · ")}
                  actions={
                    <>
                      {inferable.length > 0 ? <ActionButton size="sm" variant="primary" busy={busyAction === "adoptAll"} onClick={() => void adoptAllInferable()}>{t("runtime.overview.adoptAllBtn", { count: inferable.length })}</ActionButton> : null}
                      {daemonUnreg.length > 0 ? <ActionButton size="sm" variant="ghost" busy={busyAction === "ignoreDaemon"} onClick={() => void ignoreDaemonKind()}>{t("runtime.overview.ignoreDaemonsBtn")}</ActionButton> : null}
                      <ActionButton size="sm" onClick={() => navStore.navigate({ workspace: "machine", machineTab: "gate" })}>{t("runtime.overview.viewMore")}</ActionButton>
                    </>
                  }
                />
              ) : null}
              {dirtyProjects.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="code" tone="blue" />}
                  title={t("runtime.overview.dirtyTitle", { count: dirtyProjects.length })}
                  meta={dirtyProjects.slice(0, 3).map((p) => p.name).join(" · ")}
                  actions={<ActionButton size="sm" onClick={() => navStore.navigate({ workspace: "projects", fleetFilter: "dirty" })}>{t("runtime.overview.viewMore")}</ActionButton>}
                />
              ) : null}
              {hasSpaceIssue ? (
                <ListRow
                  leading={<IconTile icon="storage" tone={lowDisk ? "warn" : "blue"} />}
                  title={`${t("runtime.overview.spaceTitle", { free: machineStore.summary && machineStore.summary.hot_free_gb >= 0 ? `${Math.round(machineStore.summary.hot_free_gb)} GB` : t("runtime.common.unknown") })}${reclaimableBytes > 0 ? t("runtime.overview.spaceReclaimSuffix", { size: formatBytes(reclaimableBytes) }) : ""}`}
                  meta={placementItems.length > 0 ? t("runtime.overview.placementCount", { count: placementItems.length }) : t("runtime.v2.overview.belowSafeMargin")}
                  actions={
                    <>
                      <ActionButton size="sm" onClick={() => navStore.navigate({ workspace: "space", spaceTab: "recycle" })}>{t("runtime.overview.goRecycle")}</ActionButton>
                      {placementItems.length > 0 ? <ActionButton size="sm" variant="ghost" onClick={() => navStore.navigate({ workspace: "space", spaceTab: "volumes" })}>{t("runtime.overview.placementCount", { count: placementItems.length })}</ActionButton> : null}
                    </>
                  }
                />
              ) : null}
              {syncBehind > 0 ? (
                <ListRow leading={<IconTile icon="refresh" tone="accent" />} title={t("runtime.overview.syncBehindTitle", { count: syncBehind })} meta={t("runtime.v2.overview.syncNewCommits")} actions={<ActionButton size="sm" onClick={() => navStore.navigate({ workspace: "settings", settingsTab: "sync" })}>{t("runtime.overview.goSync")}</ActionButton>} />
              ) : null}
              {expiringSSHHosts.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="server" tone="danger" />}
                  title={t("runtime.overview.sshExpiringTitle", { count: expiringSSHHosts.length })}
                  meta={expiringSSHHosts.slice(0, 3).map((h) => (h.days_until_expiry ?? 0) < 0 ? t("runtime.v2.overview.sshExpiredSimple", { name: h.name }) : t("runtime.overview.sshExpiringItem", { name: h.name, days: h.days_until_expiry ?? 0 })).join(" · ")}
                  actions={
                    <>
                      {expiringSSHHosts[0]?.renew_url ? <ActionButton size="sm" variant="secondary" onClick={() => void berthApi.launchOpener("system", expiringSSHHosts[0].project_id ?? "", "", 0, expiringSSHHosts[0].id, expiringSSHHosts[0].renew_url).catch((err) => setLocalError(classifyError(err as Error)))}>{t("runtime.overview.sshRenewBtn")}</ActionButton> : null}
                      <ActionButton size="sm" variant="secondary" onClick={() => {
                        navStore.setActiveSSHHostId(expiringSSHHosts[0].id);
                        navStore.navigate({ workspace: "hosts", hostsTab: "backup" });
                      }}>{t("runtime.overview.sshMigrateOutBtn")}</ActionButton>
                    </>
                  }
                />
              ) : null}
              {alertSSHHosts.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="server" tone="warn" />}
                  title={t("runtime.overview.sshAlertTitle", { count: alertSSHHosts.length })}
                  meta={alertSSHHosts.slice(0, 3).map((h) => h.name).join(" · ")}
                  actions={<ActionButton size="sm" onClick={() => navStore.navigate({ workspace: "hosts", hostsTab: "library" })}>{t("runtime.overview.viewHosts")}</ActionButton>}
                />
              ) : null}
            </>
          )}
        </OverviewSection>
        <OverviewSection title={runningProjects.length > 0 ? t("runtime.overview.runningPanelTitle") : t("runtime.overview.recentPanelTitle")} meta={runningProjects.length > 0 ? t("runtime.overview.runningMeta", { count: runningProjects.length }) : undefined}>
          {runningProjects.length === 0 ? (
            recentProjects.length === 0 ? (
              <EmptyState summary={t("runtime.overview.emptyRunning")} actionLabel={t("runtime.overview.emptyRunningAction")} onAction={() => navStore.navigate({ workspace: "projects" })} />
            ) : (
              projectRows(recentProjects)
            )
          ) : (
            <>
              {projectRows(shownRunning)}
              {runningProjects.length > 5 ? (
                <div className="mc-table-foot">
                  <ActionButton size="sm" variant="ghost" onClick={() => setShowAllRunning((value) => !value)}>
                    {showAllRunning ? t("runtime.common.collapse") : t("runtime.overview.showAllRunning", { count: runningProjects.length })}
                  </ActionButton>
                </div>
              ) : null}
            </>
          )}
        </OverviewSection>
      </div>
      {projMenu ? (
        <AnchoredMenu
          anchor={projMenu.anchor}
          label={t("runtime.overview.projMenuLabel", { name: projMenu.project.name })}
          onClose={() => setProjMenu(null)}
          items={[
            { label: t("runtime.overview.menuOpenWindow"), action: () => void berthApi.openProjectWindow(projMenu.project.id, projMenu.project.name, "services").catch((err) => setLocalError(classifyError(err as Error))) },
            { label: t("runtime.overview.menuOpenDetails"), action: () => navStore.navigate({ workspace: "projects", openProjectId: projMenu.project.id }) },
            { label: t("runtime.overview.menuOpenDir"), action: () => void berthApi.openDirectory(projMenu.project.local_path).catch((err) => setLocalError(classifyError(err as Error))) },
            { label: t("runtime.overview.menuCopyPath"), action: () => void navigator.clipboard.writeText(projMenu.project.local_path).then(() => feedbackStore.showToast(t("runtime.overview.toastCopiedPath"))).catch(() => undefined) },
            { label: t("runtime.overview.menuStopAll"), danger: true, dividerBefore: true, action: () => void projectsStore.controlServices("stop", projMenu.project.id).catch((err) => setLocalError(classifyError(err as Error))) },
          ]}
        />
      ) : null}
    </div>
  );
}
