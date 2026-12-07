import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties } from "react";
import {
  berthApi,
  classifyError,
  detectClientPlatform,
} from "./api/client";
import { buildUnifiedRecycleItems } from "./api/viewModels";
import { useAppearance } from "./app/appearance";
import { CommandPalette, useCommandPaletteState } from "./app/commandPalette/CommandPalette";
import { buildSpotlightItems } from "./app/commandPalette/spotlightItems";
import { useActiveSubView, useTitleBreadcrumb } from "./app/subViewTabs";
import { useAppUpdate } from "./app/useAppUpdate";
import { useI18n } from "./i18n";
import { useGlobalHotkeys } from "./app/useGlobalHotkeys";
import { buildDefaultRightPaneTarget, RIGHT_PANE_FORM_KINDS } from "./app/rightPane/defaultTargets";
import { buildFocusRightPaneTarget } from "./app/rightPane/focusTargets";
import { WorkspaceRightWorkbench } from "./app/rightPane/registry";
import { useRenderMode } from "./ui/tokens";
import { useShellLayout } from "./app/shell/useShellLayout";
import { useActivity } from "./state/activity";
import { useFeedback } from "./state/feedback";
import { useHosts } from "./state/hosts";
import { useMachine } from "./state/machine";
import { useNav } from "./state/nav";
import { usePlugins } from "./state/plugins";
import { useProjects } from "./state/projects";
import { useSpace } from "./state/space";
import { useSettingsStore } from "./state/settings";
import { isRightPaneEnabledView } from "./state/types";
import { NavRail, StatusBar, TitleBar, ViewStage, contextKeyForEntityType, getRightPaneContextKey, RIGHT_PANE_MIN_W } from "./ui/shell";
import { ActionButton } from "./ui/buttons";
import { ConfirmDialog, FeedbackBanner, ToastPill } from "./ui/overlays";
import { ActivityWorkspace } from "./workspaces/activity/ActivityWorkspace";
import { ProjectsWorkspace } from "./workspaces/projects/ProjectsWorkspace";
import { PluginsWorkspace } from "./workspaces/plugins/PluginsWorkspace";
import { MachineWorkspace, OverviewWorkspace } from "./workspaces/machine";
import { SSHWorkbenchView } from "./workspaces/hosts/workbench/SSHWorkbenchView";
import { HostsWorkspace } from "./workspaces/hosts/HostsWorkspace";
import { SpaceWorkspace } from "./workspaces/space/SpaceWorkspace";
import { EnvWorkspace } from "./workspaces/env/EnvWorkspace";
import { SettingsWorkspace } from "./workspaces/settings/SettingsWorkspace";

export function App() {
const navStore = useNav();
  const hostsStore = useHosts();
  const projectsStore = useProjects();
  const machineStore = useMachine();
  const spaceStore = useSpace();
  const settingsStore = useSettingsStore();
  const pluginsStore = usePlugins();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const { t } = useI18n();
  useRenderMode();
  const {
    appearance,
    appearanceRef,
    appearanceError,
    setAppearanceError,
    changeAppearance,
    changeWallpaper,
    themeMode,
    setThemeMode,
    localePref,
    changeLocale,
  } = useAppearance();
  const { updaterSnap } = useAppUpdate();
  const palette = useCommandPaletteState();

  const rightPaneAllowed = isRightPaneEnabledView({
    workspace: navStore.workspace,
    projectsTab: navStore.projectsTab,
    machineTab: navStore.machineTab,
    hostsTab: navStore.hostsTab,
    envTab: navStore.envTab,
    pluginsTab: navStore.pluginsTab,
  });
  const activeContextKey = getRightPaneContextKey({
    workspace: navStore.workspace,
    projectsTab: navStore.projectsTab,
    machineTab: navStore.machineTab,
    hostsTab: navStore.hostsTab,
    spaceTab: navStore.spaceTab,
    envTab: navStore.envTab,
    pluginsTab: navStore.pluginsTab,
    activityTab: navStore.activityTab,
  });

  const setRailPrefCollapsed = useCallback(
    (collapsed: boolean) => {
      if (appearanceRef.current.collapsed !== collapsed) changeAppearance({ collapsed });
    },
    [changeAppearance, appearanceRef],
  );
  const showToast = feedbackStore.showToast;
  const handleRailBlocked = useCallback(
    () => showToast(t("common.titlebar.sidebarNoRoom"), "info"),
    [showToast, t],
  );
  const {
    appRootRef,
    stageRef,
    centerStageRef,
    maximised,
    workbench,
    baseTier,
    railCollapsed: effectiveRailCollapsed,
    railToggleBlocked,
    handleToggleRail: handleToggleSidebar,
    shellSync,
    paneSyncPhase,
    centerLockW,
    stageLockW,
    effectiveRightPaneWidth,
    maxRightPaneWidth,
    handleResizeRightPaneWidth,
    handleResizeStart,
    handleResizeEnd,
    handleResetRightPaneWidth,
    lastWasAccordionCloseRef,
  } = useShellLayout({
    activeContextKey,
    railPrefCollapsed: appearance.collapsed,
    setRailPrefCollapsed,
    onRailBlocked: handleRailBlocked,
  });

  // ===== 右栏内容：默认目标（含页面登记的可见实体列表）与显示目标校正 =====
  const rightPaneTargetData = useMemo(
    () => ({
      activeProjectId: navStore.activeProjectId,
      activeSSHHostId: navStore.activeSSHHostId,
      sshHosts: hostsStore.sshHosts,
      sshProbes: hostsStore.sshProbes,
      fleet: projectsStore.fleet,
      githubRepos: projectsStore.githubRepos,
      starredRepos: projectsStore.starredRepos,
      runtime: machineStore.runtime,
      livePorts: machineStore.livePorts,
      docker: machineStore.docker,
      storage: spaceStore.storage,
      runs: activityStore.runs,
      approvals: activityStore.approvals,
      activityJournals: activityStore.activityJournals,
      extPlugins: pluginsStore.extPlugins,
      builtinPlugins: pluginsStore.builtinPlugins,
      sync: settingsStore.sync,
    }),
    [
      navStore.activeProjectId,
      navStore.activeSSHHostId,
      hostsStore.sshHosts,
      hostsStore.sshProbes,
      projectsStore.fleet,
      projectsStore.githubRepos,
      projectsStore.starredRepos,
      machineStore.runtime,
      machineStore.livePorts,
      machineStore.docker,
      spaceStore.storage,
      activityStore.runs,
      activityStore.approvals,
      activityStore.activityJournals,
      pluginsStore.extPlugins,
      pluginsStore.builtinPlugins,
      settingsStore.sync,
    ],
  );
  const rightPaneFocusData = useMemo(
    () => ({
      sshHosts: hostsStore.sshHosts,
      sshProbes: hostsStore.sshProbes,
      fleet: projectsStore.fleet,
      storage: spaceStore.storage,
    }),
    [hostsStore.sshHosts, hostsStore.sshProbes, projectsStore.fleet, spaceStore.storage],
  );
  const visibleIdsForContext = activeContextKey ? navStore.paneVisibleIds[activeContextKey] : undefined;
  const defaultTargetForContext = useMemo(
    () =>
      activeContextKey
        ? buildDefaultRightPaneTarget({
            contextKey: activeContextKey,
            data: rightPaneTargetData,
            visibleIds: visibleIdsForContext,
            storedTarget: workbench.storedTarget,
          })
        : null,
    [activeContextKey, rightPaneTargetData, visibleIdsForContext, workbench.storedTarget, t],
  );

  const rawPaneTarget = workbench.target;
  const displayPaneTarget = useMemo(() => {
    if (!rawPaneTarget) return null;
    const visible = navStore.paneVisibleIds[rawPaneTarget.contextKey];
    if (visible === undefined) return rawPaneTarget;
    if (RIGHT_PANE_FORM_KINDS.has(rawPaneTarget.kind)) return rawPaneTarget;
    if (visible.includes(rawPaneTarget.entityId)) return rawPaneTarget;
    return defaultTargetForContext;
  }, [rawPaneTarget, navStore.paneVisibleIds, defaultTargetForContext]);

  const handleCloseRightPane = useCallback(() => {
    workbench.closePane();
    navStore.clearRightDockFocus();
  }, [workbench, navStore.clearRightDockFocus]);

  const handleToggleRightPane = useCallback(() => {
    if (!rightPaneAllowed) return;
    if (workbench.isOpen) {
      workbench.closePane();
      navStore.clearRightDockFocus();
      return;
    }
    const candidate = workbench.storedTarget ?? defaultTargetForContext;
    if (candidate) {
      navStore.focusRightDock({
        entityType: candidate.kind,
        entityId: candidate.entityId,
        tab: candidate.tab,
        title: candidate.title,
        extra: candidate.extra,
        workspace: candidate.workspace,
        forceOpen: true,
      });
    }
  }, [rightPaneAllowed, workbench, defaultTargetForContext, navStore.focusRightDock, navStore.clearRightDockFocus]);

  const handledCloseNonceRef = useRef(0);
  useEffect(() => {
    if (navStore.rightPaneCloseNonce === 0 || handledCloseNonceRef.current === navStore.rightPaneCloseNonce) return;
    handledCloseNonceRef.current = navStore.rightPaneCloseNonce;
    workbench.closePane();
  }, [navStore.rightPaneCloseNonce, workbench]);

  const focusNonce = navStore.rightDockFocus?.nonce ?? 0;
  const handledFocusNonceRef = useRef(0);
  useEffect(() => {
    const req = navStore.rightDockFocus;
    if (!req || !req.entityType || focusNonce === 0 || handledFocusNonceRef.current === focusNonce) return;
    handledFocusNonceRef.current = focusNonce;

    const ctxKey = contextKeyForEntityType(req.entityType, {
      projectsTab: navStore.projectsTab,
      pluginsTab: navStore.pluginsTab,
      activityTab: navStore.activityTab,
      source: req.extra?.source,
    });
    if (!ctxKey) return;

    const target = buildFocusRightPaneTarget(req, rightPaneFocusData, ctxKey);
    if (!target) return;
    workbench.openTarget(target, req.fullscreen ? { fullscreen: true } : undefined);
  }, [
    focusNonce,
    navStore.rightDockFocus,
    navStore.projectsTab,
    navStore.pluginsTab,
    navStore.activityTab,
    rightPaneFocusData,
    workbench,
  ]);

  const platform = machineStore.summary?.platform ?? detectClientPlatform();
  const modPrefix = platform === "darwin" ? "⌘" : "Ctrl ";

  useGlobalHotkeys({
    platform,
    paletteOpen: palette.open,
    togglePalette: palette.togglePalette,
    closePalette: palette.closePalette,
    paneFullscreen: workbench.fullscreen,
    exitPaneFullscreen: workbench.exitFullscreen,
    onToggleSidebar: handleToggleSidebar,
    rightPaneAllowed,
    onTogglePaneFullscreen: () => workbench.toggleFullscreen(defaultTargetForContext),
    onToggleRightPane: handleToggleRightPane,
    navigate: navStore.navigate,
  });

  const reclaimableBytes = useMemo(
    () => buildUnifiedRecycleItems(spaceStore.storage).filter((i) => i.grade === "safe").reduce((s, i) => s + i.bytes, 0),
    [spaceStore.storage],
  );
  const runningRuns = useMemo(
    () => activityStore.runs.filter((r) => r.status === "running"),
    [activityStore.runs],
  );

  const activeSubView = useActiveSubView();
  const breadcrumb = useTitleBreadcrumb(activeSubView);

  const spotlightStore = useMemo(
    () => ({
      setError: feedbackStore.setError,
      showToast: feedbackStore.showToast,
      sshHosts: hostsStore.sshHosts,
      refreshHeader: machineStore.refreshHeader,
      refreshRuntime: machineStore.refreshRuntime,
      runtime: machineStore.runtime,
      navigate: navStore.navigate,
      spaceTab: navStore.spaceTab,
      builtinPlugins: pluginsStore.builtinPlugins,
      extPlugins: pluginsStore.extPlugins,
      controlServices: projectsStore.controlServices,
      fleet: projectsStore.fleet,
      serviceStates: projectsStore.serviceStates,
      refreshStorage: spaceStore.refreshStorage,
    }),
    [
      feedbackStore.setError,
      feedbackStore.showToast,
      hostsStore.sshHosts,
      machineStore.refreshHeader,
      machineStore.refreshRuntime,
      machineStore.runtime,
      navStore.navigate,
      navStore.spaceTab,
      pluginsStore.builtinPlugins,
      pluginsStore.extPlugins,
      projectsStore.controlServices,
      projectsStore.fleet,
      projectsStore.serviceStates,
      spaceStore.refreshStorage,
    ],
  );

  const allSpotlightItems = useMemo(
    () =>
      palette.open
        ? buildSpotlightItems({
            store: spotlightStore,
            themeMode,
            setThemeMode,
            compactRows: appearance.compact_rows,
            changeAppearance,
            railCollapsed: effectiveRailCollapsed,
            onToggleSidebar: handleToggleSidebar,
            rightPaneAllowed,
            rightPaneOpen: workbench.isOpen,
            onToggleRightPane: handleToggleRightPane,
            modPrefix,
            reclaimableBytes,
          })
        : [],
    [
      palette.open,
      spotlightStore,
      themeMode,
      setThemeMode,
      appearance.compact_rows,
      changeAppearance,
      effectiveRailCollapsed,
      handleToggleSidebar,
      rightPaneAllowed,
      workbench.isOpen,
      handleToggleRightPane,
      modPrefix,
      reclaimableBytes,
      t,
    ],
  );

  const scrollContainer = useRef<HTMLElement>(null);
  const workspaceScroll = useRef(new Map<string, number>());
  const scrollKey = `${navStore.workspace}:${activeSubView.active ?? ""}`;
  useLayoutEffect(() => {
    const container = scrollContainer.current;
    if (!container) return;
    container.scrollTop = workspaceScroll.current.get(scrollKey) ?? 0;
  }, [scrollKey]);

  const avgRunPct =
    runningRuns.length > 0
      ? Math.round(runningRuns.reduce((s, r) => s + (r.progress_pct ?? 20), 0) / runningRuns.length)
      : 0;
  const installedPluginsCount =
    (pluginsStore.builtinPlugins?.filter((b) => b.enabled).length ?? 0) +
    (pluginsStore.extPlugins?.plugins.filter((p) => p.installed && p.enabled).length ?? 0);

  const shellStyle: CSSProperties = {
    ["--rail-w" as string]: effectiveRailCollapsed ? "var(--rail-collapsed-w)" : undefined,
    ["--wallpaper-dim" as string]: `${appearance.veil}%`,
    ...(stageLockW !== null ? { ["--shell-stage-lock-w" as string]: `${stageLockW}px` } : {}),
  };

  return (
    <div
      ref={appRootRef}
      className="app-root"
      data-shell-tier={baseTier}
      data-collapsed={effectiveRailCollapsed ? "true" : undefined}
      data-shell-sync={shellSync === "rail" ? "rail" : undefined}
      data-has-wallpaper={appearance.wallpaper ? "true" : undefined}
      data-compact-rows={appearance.compact_rows ? "true" : undefined}
      style={shellStyle}
    >
      {appearance.wallpaper ? (
        <div
          className="app-wallpaper-layer"
          style={
            {
              "--wallpaper-image": `url("${appearance.wallpaper.replaceAll('"', '\\"')}")`,
              "--wallpaper-blur": appearance.blur > 0 ? `${appearance.blur}px` : "0px",
            } as CSSProperties
          }
          aria-hidden="true"
        />
      ) : null}

      <div className="detail-pane">
        <TitleBar
          activeWorkspace={navStore.workspace}
          breadcrumb={breadcrumb}
          subTabs={activeSubView.tabs}
          subTabsMore={activeSubView.more}
          activeSubTab={activeSubView.active}
          onSelectSubTab={activeSubView.onSelect}
          sidebarCollapsed={effectiveRailCollapsed}
          sidebarToggleBlocked={railToggleBlocked}
          onToggleSidebar={handleToggleSidebar}
          rightDockOpen={rightPaneAllowed && workbench.isOpen}
          rightDockDisabled={!rightPaneAllowed}
          onToggleRightDock={handleToggleRightPane}
          onOpenPalette={palette.openPalette}
          onOpenActivity={() => navStore.navigate({ workspace: "activity" })}
          runningTasksCount={runningRuns.length}
          runningTasksPct={avgRunPct}
          pendingApprovalsCount={activityStore.approvals.length}
          localePref={localePref}
          onChangeLocale={changeLocale}
          extraActions={
            updaterSnap?.state === "ready" && updaterSnap.release?.version ? (
              <ActionButton size="sm" variant="primary" onClick={() => void berthApi.openUpdaterWindow().catch(() => undefined)}>
                {t("updater.titlebar.ready", { version: updaterSnap.release.version })}
              </ActionButton>
            ) : updaterSnap?.state === "available" && updaterSnap.release?.version ? (
              <ActionButton size="sm" variant="primary" onClick={() => void berthApi.openUpdaterWindow().catch(() => undefined)}>
                {t("updater.titlebar.available", { version: updaterSnap.release.version })}
              </ActionButton>
            ) : undefined
          }
          summary={machineStore.summary}
          maximised={maximised}
          onMinimise={() => void berthApi.windowMinimise().catch((e) => feedbackStore.setError(classifyError(e)))}
          onToggleMaximise={() =>
            void berthApi.windowToggleMaximise().catch((e) => feedbackStore.setError(classifyError(e)))
          }
          onHideToTray={() => void berthApi.closeMainWindow().catch((e) => feedbackStore.setError(classifyError(e)))}
        />

        <div className="app-shell" data-rail-collapsed={effectiveRailCollapsed ? "true" : undefined}>
          <NavRail
            active={navStore.workspace}
            collapsed={effectiveRailCollapsed}
            summary={machineStore.summary}
            pluginCount={installedPluginsCount}
            onSelect={(ws) => navStore.navigate({ workspace: ws })}
          />

          <div
            ref={stageRef}
            className="shell-stage-split"
            data-wb-mode={workbench.mode}
            data-wb-sync={shellSync && shellSync !== "rail" ? shellSync : undefined}
            style={
              centerLockW !== null
                ? ({ ["--center-stage-lock-w" as string]: `${centerLockW}px` } as CSSProperties)
                : undefined
            }
          >
            <div ref={centerStageRef} className="center-stage-row">
              <main
                ref={scrollContainer}
                className="workspace-main inner-scroll"
                onScroll={(event) => workspaceScroll.current.set(scrollKey, event.currentTarget.scrollTop)}
              >
                <FeedbackBanner error={appearanceError} onDismiss={() => setAppearanceError(null)} />
                <FeedbackBanner error={feedbackStore.error} onDismiss={() => feedbackStore.setError(null)} />
                <ViewStage activeKey={navStore.workspace} className="workspace-container">
                  {navStore.workspace === "overview" ? <OverviewWorkspace /> : null}
                  {navStore.workspace === "projects" ? <ProjectsWorkspace /> : null}
                  {navStore.workspace === "machine" ? <MachineWorkspace /> : null}
                  {navStore.workspace === "hosts" ? <HostsWorkspace workbenchKeepAlive /> : null}
                  {navStore.workspace === "space" ? <SpaceWorkspace /> : null}
                  {navStore.workspace === "env" ? <EnvWorkspace /> : null}
                  {navStore.workspace === "plugins" ? <PluginsWorkspace /> : null}
                  {navStore.workspace === "settings" ? (
                    <SettingsWorkspace
                      appearance={appearance}
                      themeMode={themeMode}
                      onThemeModeChange={setThemeMode}
                      localePref={localePref}
                      onLocalePrefChange={changeLocale}
                      onAppearanceChange={(patch) => changeAppearance(patch)}
                      onWallpaperChange={(file) => void changeWallpaper(file)}
                    />
                  ) : null}
                  {navStore.workspace === "activity" ? <ActivityWorkspace /> : null}
                </ViewStage>
                {navStore.workbenchHostIds.length > 0 || (navStore.workspace === "hosts" && navStore.hostsTab === "sessions") ? (
                  <div
                    className="hs-keepalive-layer workspace-container"
                    data-hidden={!(navStore.workspace === "hosts" && navStore.hostsTab === "sessions") ? "true" : undefined}
                  >
                    <SSHWorkbenchView />
                  </div>
                ) : null}
              </main>
            </div>

            <WorkspaceRightWorkbench
              workbench={workbench}
              displayTarget={displayPaneTarget}
              defaultTarget={defaultTargetForContext}
              paneWidthPx={effectiveRightPaneWidth}
              minPaneWidthPx={RIGHT_PANE_MIN_W}
              maxPaneWidthPx={maxRightPaneWidth}
              syncPhase={paneSyncPhase}
              accordionClosed={lastWasAccordionCloseRef.current}
              onResizePaneWidth={handleResizeRightPaneWidth}
              onResizePaneStart={handleResizeStart}
              onResizePaneEnd={handleResizeEnd}
              onResetPaneWidth={handleResetRightPaneWidth}
              onClosePane={handleCloseRightPane}
            />
          </div>
        </div>

        <StatusBar
          summary={machineStore.summary}
          runningTasksCount={runningRuns.length}
          pendingApprovalsCount={activityStore.approvals.length}
          lastUpdatedLabel={feedbackStore.lastUpdatedLabel}
          onNavigate={(target) => {
            if (target === "machine:gate") navStore.navigate({ workspace: "machine", machineTab: "gate" });
            else if (target === "space:volumes") navStore.navigate({ workspace: "space", spaceTab: "volumes" });
            else if (target === "projects") navStore.navigate({ workspace: "projects", projectsTab: "local" });
            else navStore.navigate({ workspace: "activity", activityTab: "running" });
          }}
        />
      </div>

      <CommandPalette
        open={palette.open}
        openNonce={palette.openNonce}
        onClose={palette.closePalette}
        allItems={allSpotlightItems}
        modPrefix={modPrefix}
      />

      <ConfirmDialog
        open={Boolean(projectsStore.pendingStartApproval)}
        title={t("settings.app.confirmStartTitle")}
        items={(projectsStore.pendingStartApproval?.services ?? []).map(
          (s) =>
          `${t("settings.app.startItem", { project: s.project_name, service: s.name, command: s.command })}${s.working_dir ? t("settings.app.startWorkingDir", { dir: s.working_dir }) : ""}${s.approval_scope ? t("settings.app.startApprovalScope", { scope: s.approval_scope }) : ""}`,
        )}
        consequence={t("settings.app.confirmStartConsequence")}
        confirmLabel={t("settings.app.confirmStartBtn")}
        onCancel={projectsStore.cancelStartApproval}
        onConfirm={() => {
          const name = projectsStore.pendingStartApproval?.services[0]?.project_name ?? "";
          void projectsStore.confirmStartApproval().then((ok) => {
            if (ok) feedbackStore.showToast(t("settings.app.startedProject", { name }));
          });
        }}
      />

      <ToastPill message={feedbackStore.toastMsg} tone={feedbackStore.toastTone} />
    </div>
  );
}
