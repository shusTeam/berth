import { actionApi, berthApi, classifyError } from "../../../api/client";
import { CopyPill, StatusBadge } from "../../../ui/readouts";
import { ActionButton } from "../../../ui/buttons";
import { Select, TextField } from "../../../ui/form";
import { DataTable, InlineCollapse, SurfacePanel } from "../../../ui/data";
import type { useProjectWindowController } from "./useProjectWindowController";
import { useI18n } from "../../../i18n";

type Ctx = ReturnType<typeof useProjectWindowController>;

export function ReleaseTab({ ctx, embedded }: { ctx: Ctx; embedded: boolean }) {
  const { t } = useI18n();
  const project = ctx.project;
  const relPreview = ctx.relPreview;
  const latestRelRun = ctx.latestRelRun;
  const latestRelSteps = latestRelRun?.steps ?? [];
  if (!project) return null;
  return (
              <div className={embedded ? "pj-stack" : "pj-tab-scroll"}>
                <InlineCollapse open variant="sunken">
                  <div className="pj-groove-row">
                    <span className="pj-row">
                      <strong>{t("projects.window.deployTargetHosts")}</strong>
                      {ctx.boundHosts.length > 0 ? (
                        ctx.boundHosts.map((bh) => (
                          <StatusBadge
                            key={bh.id}
                            tone={bh.env_tag === "prod" ? "danger" : "info"}
                            label={`${bh.name} (${bh.host})`}
                          />
                        ))
                      ) : (
                        <span className="pj-note">{t("projects.window.noBoundHosts")}</span>
                      )}
                    </span>
                    <span className="pj-spacer" />
                    {ctx.allHosts.length > 0 ? (
                      <Select
                        label={t("projects.window.selectReleaseHost")}
                        value={ctx.effectiveRelHostId}
                        options={[
                          { value: "", label: t("projects.window.defaultProjectHost") },
                          ...ctx.allHosts.map((h) => ({
                            value: h.id,
                            label: `${h.name} (${h.host})${h.project_id === project.id ? t("projects.window.hostBoundSuffix") : ""}`,
                          })),
                        ]}
                        onChange={ctx.setRelHostId}
                      />
                    ) : null}
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (ctx.effectiveRelHostId) ctx.navStore.setActiveSSHHostId(ctx.effectiveRelHostId);
                        ctx.navStore.navigate({ workspace: "hosts", hostsTab: "library" });
                      }}
                    >
                      {t("projects.window.goHostVault")}
                    </ActionButton>
                  </div>

                  <div className="pj-groove-row">
                    <span className="pj-row">
                      <span className="pj-note">{t("projects.window.releaseTemplateLabel")}</span>
                      <Select
                        label={t("projects.window.releaseTemplateAria")}
                        value={ctx.relTemplateKind}
                        options={[
                          { value: "systemd_binary", label: t("projects.window.tplSystemd") },
                          { value: "docker_compose", label: t("projects.window.tplDocker") },
                          { value: "static_site", label: t("projects.window.tplStatic") },
                        ]}
                        onChange={ctx.setRelTemplateKind}
                      />
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        busy={ctx.busyKey === "reltpl"}
                        onClick={() => {
                          ctx.setBusyKey("reltpl");
                          const hostList = ctx.effectiveRelHostId
                            ? [ctx.effectiveRelHostId]
                            : ctx.boundHosts.map((bh) => bh.id);
                          void berthApi
                            .generateProjectReleaseTemplate(project.id, ctx.relTemplateKind, hostList)
                            .then((toml) => actionApi.save(project.id, "action", "release", toml))
                            .then(() => ctx.feedbackStore.showToast(t("projects.window.toastGeneratedRelease")))
                            .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                            .finally(() => ctx.setBusyKey(null));
                        }}
                      >
                        {t("projects.window.generateReleaseBtn")}
                      </ActionButton>
                    </span>
                    <span className="pj-spacer" />
                    {ctx.allHosts.length > 0 ? (
                      <ActionButton
                        size="sm"
                        variant={ctx.rollbackOpen ? "secondary" : "ghost"}
                        onClick={() => ctx.setRollbackOpen((cur) => !cur)}
                      >
                        {ctx.rollbackOpen ? t("projects.window.collapseRollback") : t("projects.window.rollbackPrevBtn")}
                      </ActionButton>
                    ) : null}
                  </div>
                </InlineCollapse>

                <InlineCollapse open={ctx.rollbackOpen}>
                  <SurfacePanel title={t("projects.window.rollbackRemoteTitle")}>
                    <div className="pj-stack">
                      <div className="pj-row">
                        <TextField
                          type="text"
                          className="pj-fill-min"
                          aria-label={t("projects.window.remoteArtifactPathAria")}
                          placeholder={t("projects.window.remoteArtifactPathPlaceholder")}
                          value={ctx.rollbackPath}
                          onChange={(e) => ctx.setRollbackPath(e.target.value)}
                        />
                        <TextField
                          type="text"
                          className="pj-fill-min"
                          aria-label={t("projects.window.rollbackRestartAria")}
                          placeholder={t("projects.window.rollbackRestartPlaceholder")}
                          value={ctx.rollbackCmd}
                          onChange={(e) => ctx.setRollbackCmd(e.target.value)}
                        />
                        <ActionButton
                          size="sm"
                          variant="danger"
                          disabled={!ctx.effectiveRelHostId || !ctx.rollbackPath.trim()}
                          disabledReason={
                            !ctx.effectiveRelHostId
                              ? t("projects.window.reasonNoRollbackHost")
                              : !ctx.rollbackPath.trim()
                                ? t("projects.window.reasonNoRollbackPath")
                                : undefined
                          }
                          busy={ctx.busyKey === "relrb"}
                          onClick={() => {
                            ctx.setBusyKey("relrb");
                            void berthApi
                              .rollbackProjectRemoteRelease(
                                project.id,
                                ctx.effectiveRelHostId,
                                ctx.rollbackPath.trim(),
                                ctx.rollbackCmd.trim(),
                                true,
                              )
                              .then((run) => {
                                ctx.feedbackStore.showToast(t("projects.window.toastRollbackStarted", { title: run.title }));
                                return ctx.activityStore.refreshActivityData();
                              })
                              .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                              .finally(() => ctx.setBusyKey(null));
                          }}
                        >
                          {t("projects.window.rollbackNowBtn")}
                        </ActionButton>
                      </div>
                    </div>
                  </SurfacePanel>
                </InlineCollapse>

                <InlineCollapse open variant="sunken">
                  <div className="pj-groove-row">
                    <strong>{t("projects.window.remotePipelineTitle")}</strong>
                    <span className="pj-spacer" />
                    <ActionButton
                      size="sm"
                      variant={relPreview ? "ghost" : "primary"}
                      busy={ctx.busyKey === "relprev"}
                      onClick={() => {
                        ctx.setBusyKey("relprev");
                        void actionApi
                          .preview({ project_id: project.id, action_id: "release", parameters: ctx.relParams })
                          .then(ctx.setRelPreview)
                          .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                          .finally(() => ctx.setBusyKey(null));
                      }}
                    >
                      {t("projects.window.previewReleaseBtn")}
                    </ActionButton>
                  </div>
                  {relPreview ? (
                    <div className="pj-groove-row">
                      <span className="pj-row">
                        <span className="pj-note">{t("projects.window.planDigestLabel")}</span>
                        <CopyPill
                          label={relPreview.plan.digest.slice(0, 12)}
                          value={relPreview.plan.digest}
                          title={t("projects.window.copyPlanDigestTip", { digest: relPreview.plan.digest })}
                        />
                      </span>
                      <span className="pj-spacer" />
                      <ActionButton
                        size="sm"
                        variant="primary"
                        busy={ctx.busyKey === "relstart"}
                        onClick={() => {
                          ctx.setBusyKey("relstart");
                          void actionApi
                            .start({
                              project_id: project.id,
                              action_id: "release",
                              parameters: ctx.relParams,
                              confirm: {
                                confirmed: true,
                                plan_id: relPreview.plan.plan_id,
                                plan_digest: relPreview.plan.digest,
                              },
                            })
                            .then((run) => {
                              ctx.feedbackStore.showToast(t("projects.window.toastReleaseStarted", { title: run.title }));
                              return ctx.activityStore.refreshActivityData();
                            })
                            .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                            .finally(() => ctx.setBusyKey(null));
                        }}
                      >
                        {t("projects.window.confirmStartReleaseBtn")}
                      </ActionButton>
                    </div>
                  ) : null}
                </InlineCollapse>

                {latestRelSteps.length > 0 ? (
                  <div className="pj-table-scroll">
                    <DataTable
                      ariaLabel={t("projects.window.recentReleaseSteps")}
                      rows={latestRelSteps}
                      getRowId={(step) => step.id}
                      compact
                      columns={[
                        { key: "step", header: t("projects.window.recentReleaseSteps"), width: "minmax(0, 1.4fr)", render: (step) => `${latestRelSteps.indexOf(step) + 1}. ${step.title}` },
                        {
                          key: "status", header: t("projects.common.status"), width: "var(--col-status)",
                          render: (step) => (
                            <StatusBadge
                              tone={step.status === "succeeded" ? "ok" : step.status === "failed" ? "danger" : step.status === "running" ? "starting" : "neutral"}
                              label={step.status === "succeeded" ? t("projects.window.stepSucceeded") : step.status === "failed" ? t("projects.window.stepFailed") : step.status === "running" ? t("projects.window.stepRunning") : step.status === "skipped" ? t("projects.window.stepSkipped") : t("projects.window.stepPending")}
                            />
                          ),
                        },
                        { key: "duration", header: t("projects.window.colDuration"), width: "var(--table-num-w)", align: "right", mono: true, render: (step) => (step.duration_ms ? `${(step.duration_ms / 1000).toFixed(1)}s` : "—") },
                      ]}
                    />
                  </div>
                ) : null}

                {latestRelRun && latestRelRun.status === "failed" ? (
                  <InlineCollapse open variant="sunken">
                    <div className="pj-groove-row">
                      <strong>{t("projects.window.failedStepNotice")}</strong>
                      <span className="pj-spacer" />
                      <ActionButton
                        size="sm"
                        variant="primary"
                        busy={ctx.busyKey === "relresume"}
                        onClick={() => {
                          ctx.setBusyKey("relresume");
                          void actionApi
                            .start({
                              project_id: project.id,
                              action_id: "release",
                              parameters: ctx.relParams,
                              resume_from: latestRelRun.run_id,
                              confirm: { confirmed: true },
                            })
                            .then(() => {
                              ctx.feedbackStore.showToast(t("projects.window.toastResumedRelease"));
                              return ctx.activityStore.refreshActivityData();
                            })
                            .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                            .finally(() => ctx.setBusyKey(null));
                        }}
                      >
                        {t("projects.window.resumeFromFailedBtn")}
                      </ActionButton>
                    </div>
                    {latestRelRun.compact_error ? (
                      <pre className="pj-log-terminal">{latestRelRun.compact_error.join("\n")}</pre>
                    ) : null}
                  </InlineCollapse>
                ) : null}
              </div>

  );
}
