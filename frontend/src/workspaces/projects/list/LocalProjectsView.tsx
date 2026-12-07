import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { ProjectSummary } from "../../../api/types";
import { formatBytes, groupProjectsByActivity } from "../../../api/viewModels";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { useFeedback } from "../../../state/feedback";
import { useMachine } from "../../../state/machine";
import { useNav } from "../../../state/nav";
import { usePlugins } from "../../../state/plugins";
import { useProjects } from "../../../state/projects";
import { useSettingsStore } from "../../../state/settings";
import type { FleetFilter } from "../../../state/types";
import { ActionButton } from "../../../ui/buttons";
import { DataTable, Toolbar, EdgeView, MetricStrip, ToolbarSpacer, type DataTableColumn } from "../../../ui/data";
import { Disclosure, SearchField, SegmentedPicker } from "../../../ui/form";
import { EmptyState, FeedbackBanner, SkeletonPanel, Tooltip } from "../../../ui/overlays";
import { buildPluginMenuItems } from "../../../features/plugins/PluginActionSlot";
import { CopyPill, PathChip, StatusBadge, StatusLeds, TagPill } from "../../../ui/readouts";
import { FleetOverviewSummary } from "./FleetOverviewSummary";
import { ProjectDeleteDialog } from "./ProjectDeleteDialog";
import { extractRepoSlug, projectPorts, projectTechnology, useElementWidth } from "./utils";
import { useI18n } from "../../../i18n";


export function LocalProjectsView() {
  const navStore = useNav();
  const projectsStore = useProjects();
  const machineStore = useMachine();
  const settingsStore = useSettingsStore();
  const pluginsStore = usePlugins();
  const feedbackStore = useFeedback();
  const { t: tr } = useI18n();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProjectSummary | null>(null);
  const [pageRef, pageWidth] = useElementWidth<HTMLDivElement>();
  const narrowList = pageWidth < 701;

  const rawProjects = projectsStore.fleet?.projects ?? [];
  const activeProjects = useMemo(() => rawProjects.filter((p) => !p.archived), [rawProjects]);
  const unregByProj = useMemo(() => {
    const map = new Map<string, number>();
    for (const u of machineStore.runtime?.unregistered ?? []) {
      if (u.project_id) map.set(u.project_id, (map.get(u.project_id) ?? 0) + 1);
    }
    return map;
  }, [machineStore.runtime?.unregistered]);

  const filteredActive = useMemo(() => {
    const q = navStore.searchQuery.trim().toLowerCase();
    return activeProjects.filter((p) => {
      if (navStore.fleetFilter === "running" && p.running_count === 0) return false;
      if (navStore.fleetFilter === "dirty" && p.git.dirty_count === 0 && p.git.unpushed_count === 0) return false;
      if (navStore.fleetFilter === "artifacts" && p.artifact_bytes <= 0) return false;
      if (navStore.fleetFilter === "unregistered" && !unregByProj.get(p.id)) return false;
      if (q && !`${p.name} ${p.local_path} ${p.git.branch ?? ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [activeProjects, navStore.fleetFilter, navStore.searchQuery, unregByProj]);

  const archivedProjects = useMemo(() => {
    const q = navStore.searchQuery.trim().toLowerCase();
    return rawProjects.filter((p) => p.archived && (!q || `${p.name} ${p.local_path} ${p.git.branch ?? ""}`.toLowerCase().includes(q)));
  }, [rawProjects, navStore.searchQuery]);

  const grouped = useMemo(() => groupProjectsByActivity(filteredActive), [filteredActive]);
  usePaneVisibleEntities("projects:local", useMemo(() => filteredActive.map((p) => p.id), [filteredActive]));

  const selectedIds = navStore.rightDockFocus?.entityType === "project" ? [navStore.rightDockFocus.entityId] : [];
  const runningActiveCount = activeProjects.filter((p) => p.running_count > 0).length;
  const dirtyActiveCount = activeProjects.filter((p) => p.git.dirty_count > 0 || p.git.unpushed_count > 0).length;
  const artifactTotalBytes = activeProjects.reduce((sum, p) => sum + (p.artifact_bytes || 0), 0);
  const artifactProjectCount = activeProjects.filter((p) => p.artifact_bytes > 0).length;
  const unregisteredProjectCount = activeProjects.filter((p) => Boolean(unregByProj.get(p.id))).length;

  const openProject = (p: ProjectSummary, tab = "services") => {
    navStore.focusRightDock({ entityType: "project", entityId: p.id, tab, workspace: "projects", title: p.name, forceOpen: true });
  };

  const controlProject = (p: ProjectSummary) => {
    const action = p.running_count > 0 ? "stop" : "start";
    void projectsStore.controlServices(action, p.id).then((ok) => {
      if (!ok && action === "start") openProject(p, "services");
    }).catch((e) => setLocalError(classifyError(e as Error)));
  };

  const archiveProject = (p: ProjectSummary, archived: boolean) => {
    setBusyKey(`arch:${p.id}`);
    void berthApi.setProjectArchived(p.id, archived)
      .then(() => projectsStore.refreshFleet(true))
      .then(() => feedbackStore.showToast(archived ? tr("projects.fleet.toastArchivedLocal", { name: p.name }) : tr("projects.fleet.toastRestored", { name: p.name })))
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusyKey(null));
  };

  const menuItems = (p: ProjectSummary) => {
    const editors = (settingsStore.openersOverview?.openers ?? []).filter((o) => o.kind === "editor");
    const terminals = (settingsStore.openersOverview?.openers ?? []).filter((o) => o.kind === "terminal");
    const defaultEditorId = settingsStore.openersOverview?.preference.defaults?.editor ?? editors[0]?.id ?? "zed";
    const chosenEditor = settingsStore.openersOverview?.preference.project_overrides?.[p.id]?.editor ?? defaultEditorId;
    const chosenEditorLabel = editors.find((e) => e.id === chosenEditor)?.label ?? tr("projects.fleet.editorFallback");
    const defaultTerminalId = settingsStore.openersOverview?.preference.defaults?.terminal ?? terminals.find((t) => t.ready)?.id ?? terminals[0]?.id ?? "";
    const repoSlug = extractRepoSlug(p.remote_url);
    return [
      { label: tr("projects.v2.menuOpenWorkbench"), action: () => openProject(p, "services") },
      { label: "Git / Worktree", action: () => openProject(p, "git") },
      { label: tr("projects.actions.extAction"), action: () => openProject(p, "actions") },
      { label: tr("projects.window.tabRelease"), action: () => openProject(p, "release") },
      { label: tr("projects.v2.menuGateConfig"), action: () => openProject(p, "config") },
      { label: tr("projects.window.tabDb"), action: () => openProject(p, "dbview") },
      { label: tr("projects.fleet.menuOpenNewWindow"), dividerBefore: true, action: () => void berthApi.openProjectWindow(p.id, p.name, "services").catch((e) => setLocalError(classifyError(e as Error))) },
      { label: tr("projects.fleet.menuOpenInEditor", { editor: chosenEditorLabel }), action: () => void berthApi.launchOpener(chosenEditor, p.id, p.local_path).catch((e) => setLocalError(classifyError(e as Error))) },
      { label: tr("projects.fleet.menuOpenInTerminal"), action: () => void (defaultTerminalId ? berthApi.launchOpener(defaultTerminalId, p.id, p.local_path) : berthApi.openDirectory(p.local_path)).catch((e) => setLocalError(classifyError(e as Error))) },
      { label: tr("projects.common.openLocalDir"), action: () => void berthApi.openDirectory(p.local_path).catch((e) => setLocalError(classifyError(e as Error))) },
      { label: p.running_count > 0 ? tr("projects.fleet.menuStopAll") : tr("projects.fleet.menuStartAll"), dividerBefore: true, action: () => controlProject(p) },
      { label: tr("projects.common.copyPath"), action: () => void navigator.clipboard.writeText(p.local_path).then(() => feedbackStore.showToast(tr("projects.common.toastCopiedPath"))).catch(() => undefined) },
      { label: p.archived ? tr("projects.common.unarchive") : tr("projects.fleet.menuArchiveLocal"), dividerBefore: true, action: () => archiveProject(p, !p.archived) },
      ...(repoSlug ? [{ label: tr("projects.fleet.menuArchiveRemote"), action: () => {
        setBusyKey(`rarch:${p.id}`);
        void berthApi.mutateRemoteGitHubRepo(repoSlug, "archive")
          .then(() => feedbackStore.showToast(tr("projects.fleet.toastArchivedRemote", { repo: repoSlug })))
          .catch((e) => setLocalError(classifyError(e as Error)))
          .finally(() => setBusyKey(null));
      } }] : []),
      ...buildPluginMenuItems(pluginsStore, "project", { project_id: p.id, path: p.local_path, name: p.name }, setLocalError, ["editor"]),
      { label: tr("projects.fleet.menuDeleteProject"), danger: true, dividerBefore: true, action: () => setDeleteTarget(p) },
    ];
  };

  const rowActions = (p: ProjectSummary) => (
    <>
      <ActionButton size="sm" variant="secondary" icon={p.running_count > 0 ? "stop" : "play"} busy={busyKey === `svc:${p.id}`} onClick={() => controlProject(p)}>
        {p.running_count > 0 ? tr("projects.common.stop") : tr("projects.common.start")}
      </ActionButton>
      <ActionButton size="sm" variant="ghost" onClick={() => openProject(p, "services")}>{tr("ssh.common.workbench")}</ActionButton>
    </>
  );

  const rows = useMemo(() => [...grouped.running, ...grouped.recent, ...grouped.idle, ...archivedProjects], [grouped, archivedProjects]);
  const groups = useMemo(() => [
    { key: "running", label: tr("projects.common.running"), rowIds: grouped.running.map((p) => p.id) },
    { key: "recent", label: tr("projects.fleet.groupRecent"), rowIds: grouped.recent.map((p) => p.id) },
    { key: "idle", label: tr("projects.fleet.groupIdle"), rowIds: grouped.idle.map((p) => p.id), defaultCollapsed: navStore.fleetFilter === "all" && !navStore.searchQuery },
    { key: "archived", label: tr("projects.fleet.groupArchived"), rowIds: archivedProjects.map((p) => p.id), defaultCollapsed: true },
  ].filter((group) => group.rowIds.length > 0), [grouped, archivedProjects, navStore.fleetFilter, navStore.searchQuery, tr]);

  if (!projectsStore.fleet) {
    return <SkeletonPanel rows={4} variant="cards" error={feedbackStore.readErrors.fleet} onRetry={() => void projectsStore.refreshFleet(true)} />;
  }

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={tr("projects.v2.localToolbarAria")}>
          <SearchField label={tr("projects.fleet.searchLabel")} value={navStore.searchQuery} onChange={navStore.setSearchQuery} placeholder={tr("projects.fleet.searchPlaceholder")} />
          <SegmentedPicker<FleetFilter>
            ariaLabel={tr("projects.fleet.filterAria")}
            size="sm"
            value={navStore.fleetFilter}
            onChange={navStore.setFleetFilter}
            options={[
              { value: "all", label: tr("projects.common.all"), count: activeProjects.length },
              { value: "running", label: tr("projects.common.running"), count: runningActiveCount },
              { value: "dirty", label: tr("projects.fleet.filterDirty"), count: dirtyActiveCount },
              { value: "artifacts", label: tr("projects.v2.filterArtifactsShort"), count: artifactProjectCount },
              { value: "unregistered", label: tr("common.metric.wild"), count: unregisteredProjectCount },
            ]}
          />
          <ToolbarSpacer />
          <span data-toolbar-overflow="secondary" data-toolbar-label={tr("projects.common.refresh")}>
            <ActionButton size="sm" variant="ghost" icon="refresh" onClick={() => void Promise.all([projectsStore.refreshFleet(true), machineStore.refreshRuntime(true)])}>{tr("projects.common.refresh")}</ActionButton>
          </span>
          <ActionButton size="sm" variant="primary" icon="plus" compactLabel="narrow" onClick={() => navStore.focusRightDock({ entityType: "project-import", entityId: "import", workspace: "projects", extra: { mode: "scan" }, forceOpen: true })}>
            {tr("projects.v2.addImportBtn")}
          </ActionButton>
        </Toolbar>
      }
    >
      <div className="pj-page" ref={pageRef}>
        <FeedbackBanner error={localError ?? feedbackStore.readErrors.fleet ?? null} onDismiss={() => setLocalError(null)} />
        {activeProjects.length > 0 ? (
          <>
            <MetricStrip
              ariaLabel={tr("projects.fleet.metricAria")}
              items={[
                { key: "all", label: tr("projects.fleet.metricLocal"), value: String(activeProjects.length), sub: archivedProjects.length > 0 ? tr("projects.fleet.metricArchivedSub", { count: archivedProjects.length }) : tr("projects.fleet.metricScanRootsSub", { count: projectsStore.fleet.scan_roots.length }), onClick: () => navStore.setFleetFilter("all") },
                { key: "running", label: tr("projects.common.running"), value: String(runningActiveCount), sub: runningActiveCount > 0 ? tr("projects.v2.activeServicesSub") : tr("projects.fleet.metricNoActiveServices"), tone: runningActiveCount > 0 ? "ok" : "neutral", onClick: () => navStore.setFleetFilter(runningActiveCount > 0 ? "running" : "all") },
                { key: "dirty", label: tr("projects.fleet.metricDirty"), value: String(dirtyActiveCount), sub: dirtyActiveCount > 0 ? tr("projects.v2.hasLocalChangesSub") : tr("projects.fleet.metricAllClean"), onClick: () => navStore.setFleetFilter(dirtyActiveCount > 0 ? "dirty" : "all") },
                { key: "artifacts", label: tr("projects.fleet.metricArtifacts"), value: artifactTotalBytes > 0 ? formatBytes(artifactTotalBytes) : "0 B", sub: artifactProjectCount > 0 ? tr("projects.fleet.metricArtifactProjects", { count: artifactProjectCount }) : tr("projects.fleet.metricNoArtifacts"), onClick: () => navStore.setFleetFilter(artifactProjectCount > 0 ? "artifacts" : "all") },
              ]}
            />
            <div className="pj-chart-strip">
              <Disclosure title={tr("projects.fleet.chartsTitle")} meta={tr("projects.fleet.chartsSummary", { total: activeProjects.length, running: runningActiveCount, dirty: dirtyActiveCount })} storageKey="projects.overviewCharts" defaultOpen={false}>
                <FleetOverviewSummary projects={activeProjects} onSelectProject={(proj) => openProject(proj)} onFilterByChart={(kind) => navStore.setFleetFilter(kind)} />
              </Disclosure>
            </div>
          </>
        ) : null}

        <DataTable<ProjectSummary>
          ariaLabel={tr("settings.nav.sub.projectsLocal")}
          rows={rows}
          groups={groups}
          getRowId={(p) => p.id}
          selectedIds={selectedIds}
          selectionMode="single"
          onSelectionChange={(ids) => {
            const p = rows.find((item) => item.id === ids[0]);
            if (p) openProject(p);
          }}
          onActivate={(p) => openProject(p)}
          rowActions={rowActions}
          contextMenu={(items) => menuItems(items[0])}
          rowTone={(p) => (p.archived ? "off" : undefined)}
          empty={<EmptyState summary={tr("projects.fleet.emptyLocal")} actionLabel={tr("projects.fleet.resetFilter")} onAction={() => { navStore.setFleetFilter("all"); navStore.setSearchQuery(""); }} />}
          columns={([
            {
              key: "state", header: tr("projects.common.status"), width: "var(--table-port-w)",
              render: (p) => <StatusLeds size="sm" leds={[{ tone: p.archived ? "off" : p.running_count > 0 ? (unregByProj.get(p.id) ? "warn" : "ok") : "off", label: p.running_count > 0 ? tr("projects.v2.ledRunning") : tr("projects.common.stop") }]} />,
            },
            {
              key: "name", header: tr("projects.v2.colProject"), width: "minmax(0, 1.35fr)", sortValue: (p) => p.name,
              render: (p) => (
                <Tooltip label={p.local_path}>
                  <span className="pj-cell-main">
                    <strong>{p.name}</strong>
                    {narrowList ? null : <PathChip path={p.local_path} maxChars={31} />}
                  </span>
                </Tooltip>
              ),
            },
            { key: "tech", header: tr("projects.v2.colTechStack"), width: "minmax(0, .75fr)", render: (p) => projectTechnology(p, tr) },
            {
              key: "git", header: tr("projects.v2.colBranchChanges"), width: "minmax(0, .9fr)",
              render: (p) => (
                <span className="pj-cell-inline">
                  <span>{p.git.branch || tr("projects.common.unknown")}</span>
                  {p.git.dirty_count > 0 || p.git.unpushed_count > 0 ? <TagPill tone="warn" label={p.git.dirty_count > 0 ? tr("projects.fleet.tagDirty", { count: p.git.dirty_count }) : tr("projects.fleet.tagUnpushed", { count: p.git.unpushed_count })} /> : null}
                </span>
              ),
            },
            {
              key: "services", header: tr("projects.window.tabServices"), width: "var(--col-status)",
              render: (p) => p.running_count > 0 ? <StatusBadge tone="ok" label={tr("projects.fleet.badgeRunning", { count: p.running_count })} /> : unregByProj.get(p.id) ? <StatusBadge tone="warn" label={tr("projects.fleet.badgeUnreg", { count: unregByProj.get(p.id) ?? 0 })} /> : <span className="pj-note">{tr("projects.common.stop")}</span>,
            },
            {
              key: "ports", header: tr("projects.common.port"), width: "var(--col-port)", align: "right", mono: true,
              render: (p) => {
                const ports = projectPorts(p, projectsStore.serviceStates);
                const port = ports[0];
                return port ? <CopyPill label={`:${port}`} value={`http://localhost:${port}`} title={tr("projects.fleet.openBrowserUrlTip", { port })} onActivate={() => void berthApi.openLocalURL(port).catch((e) => setLocalError(classifyError(e as Error)))} /> : "—";
              },
            },
            { key: "actions", header: tr("projects.common.actions"), width: "var(--col-actions)", align: "right", render: () => null },
          ] as DataTableColumn<ProjectSummary>[]).filter((column) => !narrowList || !["tech", "ports"].includes(column.key))}
        />
      </div>
      <ProjectDeleteDialog project={deleteTarget} onClose={() => setDeleteTarget(null)} />
    </EdgeView>
  );
}
