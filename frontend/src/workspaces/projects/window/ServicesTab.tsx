import { berthApi, classifyError } from "../../../api/client";
import type { ManagedServiceView } from "../../../api/types";
import { describeService } from "../../../api/viewModels";
import { ServiceLogInspector } from "../../../features/logs/ServiceLogInspector";
import { TextField } from "../../../ui/form";
import { DataTable, InlineCollapse } from "../../../ui/data";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { PathChip, StatusBadge, CopyPill } from "../../../ui/readouts";
import { EmptyState, FeedbackBanner, InlineConfirmRow, SkeletonPanel, Tooltip } from "../../../ui/overlays";
import { isReservedPortError, sanitizeServiceName, suggestOverridePort, translateWorkloadKind } from "./windowUtils";
import type { useProjectWindowController } from "./useProjectWindowController";
import { ServiceEditorCollapse } from "./ServiceEditorCollapse";
import { ServiceCandidatesPanel } from "./ServiceCandidatesPanel";
import { useI18n } from "../../../i18n";

type Ctx = ReturnType<typeof useProjectWindowController>;

export function ServicesTab({ ctx, embedded }: { ctx: Ctx; embedded: boolean }) {
  const { t } = useI18n();
  const project = ctx.project;
  if (!project) return null;
  return (
              <div className={embedded ? "pj-stack" : "pj-services-split"} data-has-log={ctx.logTarget ? "true" : undefined}>
                <div className={embedded ? "pj-stack" : "pj-services-main"}>
                  <div className="pj-row pj-toolbar-row">
                    <PathChip path={project.local_path} maxChars={31} />
                    <span className="pj-spacer" />
                    <ActionButton
                      size="sm"
                      variant={ctx.serviceEditor?.mode === "add" ? "secondary" : "ghost"}
                      onClick={() => (ctx.serviceEditor?.mode === "add" ? ctx.closeServiceEditor() : ctx.openAddServiceEditor())}
                    >
                      {ctx.serviceEditor?.mode === "add" ? t("projects.window.collapseForm") : t("projects.window.addServiceBtn")}
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      icon="refresh"
                      busy={ctx.busyKey === "suggest"}
                      onClick={() => {
                        ctx.suggestedForRef.current = project.id;
                        ctx.loadCandidates(project.local_path);
                      }}
                    >
                      {t("projects.window.suggestBtn")}
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void berthApi
                          .openDirectory(project.local_path)
                          .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                      }
                    >
                      {t("projects.common.openDir")}
                    </ActionButton>
                  </div>

                  {ctx.serviceOpErrorEntries.map(({ key, svcName, port }) => {
                    const opState = ctx.projectsStore.serviceOperations[key];
                    const opErr = opState && !opState.pending ? opState.error : undefined;
                    if (!opErr) return null;
                    const draftKey = `${project.id}:${svcName || "_"}`;
                    const draftVal = ctx.overridePortDrafts[draftKey] ?? suggestOverridePort(port);
                    return (
                      <div key={key} className="pj-stack">
                        <FeedbackBanner error={opErr} onDismiss={() => ctx.projectsStore.dismissServiceError(key)} />
                        {isReservedPortError(opErr) && svcName ? (
                          <InlineCollapse open variant="sunken">
                            <div className="pj-groove-row">
                              <span className="pj-note">
                                {t("projects.window.reservedPortHint", { name: svcName })}
                              </span>
                              <TextField
                                type="number"
                                aria-label={t("projects.window.overridePortAria", { name: svcName })}
                                placeholder={t("projects.window.overridePortPlaceholder")}
                                value={draftVal}
                                onChange={(e) =>
                                  ctx.setOverridePortDrafts((cur) => ({ ...cur, [draftKey]: e.target.value }))
                                }
                              />
                              <ActionButton
                                size="sm"
                                variant="primary"
                                busy={ctx.busyKey === `override:${draftKey}`}
                                onClick={() => {
                                  const nextPort = Number.parseInt(draftVal.trim(), 10);
                                  if (!Number.isInteger(nextPort) || nextPort <= 0 || nextPort > 65535) {
                                    ctx.setLocalError({ kind: "business", message: t("projects.window.invalidPortRange") });
                                    return;
                                  }
                                  ctx.setBusyKey(`override:${draftKey}`);
                                  ctx.setLocalError(null);
                                  void berthApi
                                    .startProjectWithOverrides(project.id, [svcName], { [svcName]: nextPort }, true)
                                    .then((snap) => {
                                      ctx.projectsStore.dismissServiceError(key);
                                      return ctx.machineStore.refreshRuntime(false, snap);
                                    })
                                    .then(() => ctx.feedbackStore.showToast(t("projects.window.toastStartedWithPort", { port: nextPort, name: svcName })))
                                    .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                                    .finally(() => ctx.setBusyKey(null));
                                }}
                              >
                                {t("projects.window.startWithOverride")}
                              </ActionButton>
                            </div>
                          </InlineCollapse>
                        ) : null}
                      </div>
                    );
                  })}

                  <ServiceEditorCollapse ctx={ctx} projectId={project.id} projectPath={project.local_path} />

                  <ServiceCandidatesPanel ctx={ctx} projectId={project.id} projectPath={project.local_path} />

                  {ctx.busyKey === "suggest" && ctx.candidates.length === 0 ? (
                    <SkeletonPanel variant="table" rows={2} />
                  ) : null}

                  <InlineConfirmRow
                    open={Boolean(ctx.deleteServiceName)}
                    label={t("projects.window.deleteServiceLabel")}
                    message={
                      <>
                        {t("projects.window.deleteServiceMsgBefore")}{" "}
                        <strong>{ctx.deleteServiceName ?? ctx.lastDeleteServiceNameRef.current ?? ""}</strong>{t("projects.window.deleteServiceMsgAfter")}
                      </>
                    }
                    confirmLabel={t("projects.window.confirmDeleteBtn")}
                    danger
                    busy={Boolean(ctx.deleteServiceName && ctx.busyKey === `delsvc:${ctx.deleteServiceName}`)}
                    onCancel={() => {
                      ctx.setDeleteServiceName(null);
                      ctx.setDeleteServiceError(null);
                    }}
                    onConfirm={() => {
                      if (!ctx.deleteServiceName) return;
                      const targetName = ctx.deleteServiceName;
                      ctx.setBusyKey(`delsvc:${targetName}`);
                      ctx.setDeleteServiceError(null);
                      void berthApi
                        .deleteProjectService(project.id, targetName, true)
                        .then(() => {
                          ctx.setDeleteServiceName(null);
                          if (ctx.logTarget?.name === targetName) {
                            ctx.setLogTarget(null);
                          }
                          return Promise.all([ctx.machineStore.refreshRuntime(true), ctx.projectsStore.refreshFleet(true)]);
                        })
                        .then(() => ctx.feedbackStore.showToast(t("projects.window.toastDeletedService", { name: targetName })))
                        .catch((e) => ctx.setDeleteServiceError(classifyError(e as Error)))
                        .finally(() => ctx.setBusyKey(null));
                    }}
                  />
                  <FeedbackBanner error={ctx.deleteServiceError} onDismiss={() => ctx.setDeleteServiceError(null)} />

                  {ctx.svcs.length === 0 && !(ctx.busyKey === "suggest" && ctx.candidates.length === 0) ? (
                    <EmptyState
                      summary={t("projects.v2.emptyServicesShort")}
                      actionLabel={t("projects.v2.addServiceShortBtn")}
                      onAction={ctx.openAddServiceEditor}
                    />
                  ) : ctx.svcs.length > 0 ? (
                    <div className="pj-table-scroll">
                      <DataTable<ManagedServiceView>
                        ariaLabel={t("projects.v2.managedServicesAria")}
                        rows={ctx.svcs}
                        getRowId={(svc) => svc.name}
                        selectedIds={ctx.logTarget ? [ctx.logTarget.name] : []}
                        selectionMode="single"
                        onSelectionChange={(ids) => {
                          const svc = ctx.svcs.find((item) => item.name === ids[0]);
                          if (svc) ctx.setLogTarget({ project_id: project.id, name: svc.name });
                        }}
                        onActivate={(svc) => ctx.setLogTarget({ project_id: project.id, name: svc.name })}
                        compact
                        contextMenu={(items) => {
                          const svc = items[0];
                          if (!svc) return [];
                          return [
                            { label: t("projects.v2.menuViewLiveLogs"), action: () => ctx.setLogTarget({ project_id: project.id, name: svc.name }) },
                            { label: t("projects.v2.menuOpenLogsNewWin"), action: () => void berthApi.openServiceLogWindow(project.id, svc.name, "", true).catch((e) => ctx.setLocalError(classifyError(e as Error))) },
                            svc.pid > 0
                              ? { label: t("projects.v2.menuRestartService"), action: () => void ctx.projectsStore.controlServices("restart", project.id, svc.name).catch((e) => ctx.setLocalError(classifyError(e as Error))) }
                              : { label: t("projects.v2.menuStartService"), action: () => { ctx.setLastStartAttempt(svc.name); void ctx.projectsStore.controlServices("start", project.id, svc.name).catch((e) => ctx.setLocalError(classifyError(e as Error))); } },
                            ...(svc.pid > 0 ? [{ label: t("projects.v2.menuStopService"), action: () => void ctx.projectsStore.controlServices("stop", project.id, svc.name).catch((e) => ctx.setLocalError(classifyError(e as Error))) }] : []),
                            { label: t("projects.v2.menuEditService"), dividerBefore: true, action: () => ctx.openEditServiceForm(project, svc) },
                            { label: t("projects.v2.menuDeleteService"), danger: true, dividerBefore: true, action: () => { ctx.setDeleteServiceError(null); ctx.setDeleteServiceName(svc.name); } },
                          ];
                        }}
                        columns={[
                          {
                            key: "service", header: t("projects.window.colService"), width: "minmax(0, 1.25fr)",
                            render: (svc) => (
                              <span className="pj-cell-main">
                                <strong>{svc.name}</strong>
                                <Tooltip label={svc.working_dir ? t("projects.window.svcWorkdirTip", { cmd: svc.command, dir: svc.working_dir }) : svc.command}>
                                  <code className="pj-code-pill">{svc.command}</code>
                                </Tooltip>
                              </span>
                            ),
                          },
                          { key: "status", header: t("projects.common.status"), width: "var(--col-status)", render: (svc) => { const st = describeService(svc); return <StatusBadge tone={st.tone} label={st.label} />; } },
                          {
                            key: "port", header: t("projects.common.port"), width: "var(--table-num-w)", align: "right", mono: true,
                            render: (svc) => svc.port ? (
                              <CopyPill label={`:${svc.port}`} value={`http://localhost:${svc.port}`} title={t("projects.fleet.openBrowserUrlTip", { port: svc.port })} onActivate={() => void berthApi.openLocalURL(svc.port!).catch((e) => ctx.setLocalError(classifyError(e as Error)))} />
                            ) : "—",
                          },
                          { key: "memory", header: t("projects.common.memory"), width: "var(--table-num-w)", align: "right", mono: true, render: (svc) => { const lastSample = svc.sparkline[svc.sparkline.length - 1]; return svc.pid > 0 && lastSample ? `${Math.round(lastSample.mem_mb)} MB` : "—"; } },
                          { key: "actions", header: t("projects.common.actions"), width: "calc(var(--col-actions) * 2)", align: "right", render: () => null },
                        ]}
                        rowActions={(svc) => (
                          <>
                            <span
                              onAuxClick={(e) => {
                                if (e.button === 1 && ctx.settingsStore.middleClickNewWindow) {
                                  e.preventDefault();
                                  void berthApi.openServiceLogWindow(project.id, svc.name, "", true).catch((err) => ctx.setLocalError(classifyError(err as Error)));
                                }
                              }}
                            >
                              <ActionButton size="sm" variant={ctx.logTarget?.name === svc.name ? "secondary" : "ghost"} title={t("projects.window.viewLiveLogsTip", { name: svc.name })} shortcut={ctx.settingsStore.middleClickNewWindow ? t("projects.common.middleClickNewWin") : undefined} onClick={() => ctx.setLogTarget({ project_id: project.id, name: svc.name })}>{t("projects.window.logsBtn")}</ActionButton>
                            </span>
                            <IconButton icon="external" label={t("projects.window.openLogsWindowLabel", { name: svc.name })} onClick={() => void berthApi.openServiceLogWindow(project.id, svc.name, "", true).catch((e) => ctx.setLocalError(classifyError(e as Error)))} />
                            {svc.pid > 0 ? (
                              <>
                                <ActionButton size="sm" variant="ghost" onClick={() => void ctx.projectsStore.controlServices("restart", project.id, svc.name).catch((e) => ctx.setLocalError(classifyError(e as Error)))}>{t("projects.common.restart")}</ActionButton>
                                <ActionButton size="sm" variant="ghost" onClick={() => void ctx.projectsStore.controlServices("stop", project.id, svc.name).catch((e) => ctx.setLocalError(classifyError(e as Error)))}>{t("projects.common.stop")}</ActionButton>
                              </>
                            ) : (
                              <ActionButton size="sm" variant="ghost" onClick={() => { ctx.setLastStartAttempt(svc.name); void ctx.projectsStore.controlServices("start", project.id, svc.name).catch((e) => ctx.setLocalError(classifyError(e as Error))); }}>{t("projects.common.start")}</ActionButton>
                            )}
                            <ActionButton size="sm" variant="ghost" onClick={() => ctx.openEditServiceForm(project, svc)}>{t("projects.common.edit")}</ActionButton>
                          </>
                        )}
                      />
                    </div>
                  ) : null}

                  {(() => {
                    const activeAdoptTarget = ctx.adoptRestartTarget ?? ctx.lastAdoptRestartRef.current;
                    return (
                      <InlineCollapse open={Boolean(ctx.adoptRestartTarget)} variant="sunken">
                        {activeAdoptTarget ? (
                            <div className="pj-groove-section-body">
                              <div className="pj-groove-row">
                                <span>
                                  {t("projects.window.adoptRestartLead")}{" "}
                                  <strong>
                                    {activeAdoptTarget.short_label || activeAdoptTarget.identity.name || "process"} (PID{" "}
                                    {activeAdoptTarget.identity.pid})
                                  </strong>
                                  {activeAdoptTarget.ports.length > 0 ? t("projects.window.adoptRestartPort", { port: activeAdoptTarget.ports[0] }) : ""}
                                  {t("projects.v2.adoptRestartTailExact")}
                                </span>
                                <span className="pj-spacer" />
                                <ActionButton
                                  size="sm"
                                  variant="ghost"
                                  disabled={ctx.busyKey === `adoptrestart:${activeAdoptTarget.identity.pid}`}
                                  onClick={() => {
                                    ctx.setAdoptRestartTarget(null);
                                    ctx.setAdoptRestartError(null);
                                  }}
                                >
                                  {t("projects.common.cancel")}
                                </ActionButton>
                                <ActionButton
                                  size="sm"
                                  variant="primary"
                                  busy={ctx.busyKey === `adoptrestart:${activeAdoptTarget.identity.pid}`}
                                  onClick={() => {
                                    const proc = ctx.adoptRestartTarget;
                                    if (!proc) return;
                                    const svcName = sanitizeServiceName(
                                      proc.short_label || proc.identity.name || "service",
                                    );
                                    ctx.setBusyKey(`adoptrestart:${proc.identity.pid}`);
                                    ctx.setAdoptRestartError(null);
                                    void berthApi
                                      .adoptAndRestartService(
                                        proc.identity,
                                        project.name,
                                        project.local_path,
                                        svcName,
                                        proc.cmdline || proc.identity.exe || proc.short_label,
                                        proc.ports[0] ?? 0,
                                        true,
                                      )
                                      .then((snap) => {
                                        ctx.setAdoptRestartTarget(null);
                                        return Promise.all([ctx.machineStore.refreshRuntime(false, snap), ctx.projectsStore.refreshFleet(true)]);
                                      })
                                      .then(() => ctx.feedbackStore.showToast(t("projects.window.toastAdoptRestarted", { name: svcName })))
                                      .catch((e) => ctx.setAdoptRestartError(classifyError(e as Error)))
                                      .finally(() => ctx.setBusyKey(null));
                                  }}
                                >
                                  {t("projects.window.confirmAdoptRestartBtn")}
                                </ActionButton>
                              </div>
                              <FeedbackBanner error={ctx.adoptRestartError} onDismiss={() => ctx.setAdoptRestartError(null)} />
                            </div>
                        ) : null}
                      </InlineCollapse>
                    );
                  })()}

                  {ctx.unregProcs.length > 0 ? (
                    <div className="pj-table-scroll">
                      <DataTable
                        ariaLabel={t("projects.v2.unregProcsAria")}
                        rows={ctx.unregProcs}
                        getRowId={(u) => `${u.identity.pid}-${u.identity.create_time}`}
                        compact
                        columns={[
                          { key: "process", header: t("projects.window.unregTitle", { count: ctx.unregProcs.length }), width: "minmax(0, 1.2fr)", render: (u) => <Tooltip label={u.cmdline || u.identity.exe || `PID ${u.identity.pid}`}><strong>{u.short_label || u.identity.name || `PID ${u.identity.pid}`}</strong></Tooltip> },
                          { key: "kind", header: t("projects.window.colKind"), width: "var(--col-status)", render: (u) => <span className="pj-pill">{translateWorkloadKind(u.workload_kind, t)}</span> },
                          { key: "ports", header: t("projects.common.port"), width: "var(--col-port)", align: "right", mono: true, render: (u) => u.ports.length ? <span className="pj-row-actions">{u.ports.slice(0, 2).map((port) => <CopyPill key={port} label={`:${port}`} value={`http://localhost:${port}`} title={t("projects.fleet.openBrowserUrlTip", { port })} onActivate={() => void berthApi.openLocalURL(port).catch((e) => ctx.setLocalError(classifyError(e as Error)))} />)}</span> : "—" },
                          { key: "memory", header: t("projects.common.memory"), width: "var(--table-num-w)", align: "right", mono: true, render: (u) => `${Math.round(u.mem_mb)} MB` },
                          { key: "actions", header: t("projects.common.actions"), width: "calc(var(--col-actions) * 2)", align: "right", render: () => null },
                        ]}
                        rowActions={(u) => (
                          <>
                            <ActionButton size="sm" variant="ghost" busy={ctx.busyKey === `adoptrestart:${u.identity.pid}`} onClick={() => { ctx.setAdoptRestartError(null); ctx.setAdoptRestartTarget(u); }}>{t("projects.window.stopAdoptBtn")}</ActionButton>
                            <ActionButton size="sm" variant="ghost" busy={ctx.busyKey === `adopt:${u.identity.pid}`} onClick={() => {
                              ctx.setBusyKey(`adopt:${u.identity.pid}`);
                              const svcName = sanitizeServiceName(u.short_label || u.identity.name || "service");
                              void berthApi.adoptUnregistered(project.name, project.local_path, svcName, u.cmdline || u.identity.exe, u.ports[0] ?? 0)
                                .then(() => Promise.all([ctx.machineStore.refreshRuntime(true), ctx.projectsStore.refreshFleet(true)]))
                                .then(() => ctx.feedbackStore.showToast(t("projects.window.toastAdoptedService", { name: svcName })))
                                .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                                .finally(() => ctx.setBusyKey(null));
                            }}>{t("projects.window.adoptBtn")}</ActionButton>
                            <ActionButton size="sm" variant="ghost" busy={ctx.busyKey === `stopu:${u.identity.pid}`} onClick={() => {
                              ctx.setBusyKey(`stopu:${u.identity.pid}`);
                              void berthApi.stopUnregistered(u.identity)
                                .then((snap) => ctx.machineStore.refreshRuntime(false, snap))
                                .then(() => ctx.feedbackStore.showToast(t("projects.window.toastStoppedPid", { pid: u.identity.pid })))
                                .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                                .finally(() => ctx.setBusyKey(null));
                            }}>{t("projects.common.stop")}</ActionButton>
                          </>
                        )}
                      />
                    </div>
                  ) : null}
                </div>

                {ctx.logTarget ? (
                  <div className={embedded ? "pj-stack" : "pj-services-log-pane"}>
                    <ServiceLogInspector
                      services={ctx.svcs.map((s) => ({ project_id: project.id, name: s.name }))}
                      target={ctx.logTarget}
                      visible
                      onSelect={ctx.setLogTarget}
                      onClose={() => ctx.setLogTarget(null)}
                    />
                  </div>
                ) : null}
              </div>
  );
}
