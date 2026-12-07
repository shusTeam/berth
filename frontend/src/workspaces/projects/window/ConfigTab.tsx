import { berthApi, classifyError } from "../../../api/client";
import { describeGateStatus, translateBoundRole, translateGateViolationCode } from "../../../api/viewModels";
import { ActionButton } from "../../../ui/buttons";
import { Select, SettingRow, Switch, TextField } from "../../../ui/form";
import { DataTable, InlineCollapse } from "../../../ui/data";
import { SkeletonPanel } from "../../../ui/overlays";
import { PathChip, StatusBadge } from "../../../ui/readouts";
import { parseFixedPorts } from "./windowUtils";
import type { useProjectWindowController } from "./useProjectWindowController";
import { useI18n } from "../../../i18n";

type Ctx = ReturnType<typeof useProjectWindowController>;

export function ConfigTab({ ctx, embedded }: { ctx: Ctx; embedded: boolean }) {
  const { t } = useI18n();
  const project = ctx.project;
  if (!project) return null;
  return (
              <div className={embedded ? "pj-stack" : "pj-tab-scroll"}>
                <InlineCollapse open variant="sunken">
                  <SettingRow title={t("projects.window.localDirTitle")} description={<PathChip path={project.local_path} />}>
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void berthApi.openDirectory(project.local_path).catch((e) => ctx.setLocalError(classifyError(e as Error)))
                      }
                    >
                      {t("projects.common.openDir")}
                    </ActionButton>
                  </SettingRow>
                  {ctx.editors.length > 0 ? (
                    <SettingRow title={t("projects.window.defaultEditorRow")}>
                      <Select
                        label={t("projects.window.defaultEditorLabel")}
                        value={ctx.chosenEditor}
                        disabled={ctx.savingEditor}
                        onChange={(nextId) => {
                          const nextLabel = ctx.editors.find((e) => e.id === nextId)?.label ?? nextId;
                          ctx.setProjectEditorAndOpen(project, nextId, nextLabel, false);
                        }}
                        options={ctx.editors.map((e) => ({ value: e.id, label: e.label }))}
                      />
                    </SettingRow>
                  ) : null}
                </InlineCollapse>

                {ctx.busyKey === "gate" && !ctx.gateReport ? (
                  <SkeletonPanel variant="form-card" rows={3} />
                ) : (
                  <InlineCollapse open variant="sunken">
                    <div className="pj-stack">
                      <div className="pj-groove-row">
                        <strong>{t("projects.window.gateContractTitle")}</strong>
                        {ctx.gateReport ? (
                          <StatusBadge
                            tone={describeGateStatus(ctx.gateReport.status).tone}
                            label={describeGateStatus(ctx.gateReport.status).label}
                          />
                        ) : null}
                        <span className="pj-spacer" />
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          icon="refresh"
                          busy={ctx.busyKey === "gate"}
                          onClick={() => ctx.loadProjectGate(project, true)}
                        >
                          {t("projects.window.refreshGateBtn")}
                        </ActionButton>
                      </div>

                      {ctx.gateReport ? (
                        <div className="pj-inline-meta">
                          <div className="pj-row">
                            <span className="pj-note">
                              {t("projects.window.allowedPortsLabel")}
                              {(ctx.gateReport.allowed_ports ?? []).length > 0
                                ? (ctx.gateReport.allowed_ports ?? []).map((port) => `:${port}`).join(", ")
                                : t("projects.window.unrestrictedPorts")}
                            </span>
                            {ctx.gateReport.bound_resources.length > 0 ? (
                              <span className="pj-note">
                                {t("projects.window.boundContainersLabel")}
                                {ctx.gateReport.bound_resources
                                  .map(
                                    (r) => `${r.name}(${translateBoundRole(r.role)}${r.port ? ` :${r.port}` : ""})`,
                                  )
                                  .join(t("projects.common.listSep"))}
                              </span>
                            ) : null}
                          </div>

                          {ctx.gateReport.violations.length > 0 ? (
                            <div className="pj-table-scroll">
                              <DataTable
                                ariaLabel={t("projects.v2.gateViolationsAria")}
                                rows={ctx.gateReport.violations}
                                getRowId={(v) => `${v.code}:${v.summary}`}
                                compact
                                columns={[
                                  { key: "code", header: t("projects.window.colViolation"), width: "var(--col-status)", render: (v) => <strong>{translateGateViolationCode(v.code)}</strong> },
                                  { key: "summary", header: t("projects.window.colSummary"), width: "minmax(0, 1fr)", render: (v) => v.summary },
                                  { key: "remediation", header: t("projects.window.colSuggestion"), width: "minmax(0, 1fr)", render: (v) => <span className="pj-note">{v.remediation}</span> },
                                  { key: "severity", header: t("projects.window.colSeverity"), width: "var(--table-num-w)", align: "right", render: (v) => <StatusBadge tone={v.severity === "blocked" ? "danger" : "warn"} label={v.severity === "blocked" ? t("projects.common.blocked") : t("projects.common.warn")} /> },
                                ]}
                              />
                            </div>
                          ) : (
                            <span className="pj-note">{t("projects.window.noViolations")}</span>
                          )}
                        </div>
                      ) : (
                        <div className="pj-inline-meta">
                          <span className="pj-note">{t("projects.window.noGateConfigured")}</span>
                        </div>
                      )}

                      <SettingRow title={t("projects.window.previewUrlTitle")} description={t("projects.window.previewUrlDesc")}>
                        <TextField
                          aria-label={t("projects.window.previewUrlAria")}
                          placeholder="http://localhost:5173"
                          value={ctx.gateDraft.previewUrl}
                          onChange={(e) => ctx.setGateDraft((cur) => ({ ...cur, previewUrl: e.target.value }))}
                        />
                      </SettingRow>
                      <SettingRow title={t("projects.window.fixedPortsTitle")} description={t("projects.window.fixedPortsDesc")}>
                        <TextField
                          aria-label={t("projects.window.fixedPortsAria")}
                          placeholder="3000, 5173"
                          value={ctx.gateDraft.fixedPorts}
                          onChange={(e) => ctx.setGateDraft((cur) => ({ ...cur, fixedPorts: e.target.value }))}
                        />
                      </SettingRow>
                      <SettingRow title={t("projects.window.strictPortsTitle")} description={t("projects.window.strictPortsDesc")}>
                        <Switch
                          label={t("projects.window.disallowPortDriftLabel")}
                          checked={ctx.gateDraft.disallowPortDrift}
                          onChange={(next) => ctx.setGateDraft((cur) => ({ ...cur, disallowPortDrift: next }))}
                        />
                      </SettingRow>
                      <div className="pj-form-footer">
                        <ActionButton
                          size="sm"
                          variant="primary"
                          busy={ctx.busyKey === "savegate"}
                          onClick={() => {
                            ctx.setBusyKey("savegate");
                            void berthApi
                              .saveProjectGate({
                                project_id: project.id,
                                dir: project.local_path,
                                preview_url: ctx.gateDraft.previewUrl.trim() || undefined,
                                fixed_ports: parseFixedPorts(ctx.gateDraft.fixedPorts),
                                disallow_port_drift: ctx.gateDraft.disallowPortDrift,
                              })
                              .then(() => {
                                ctx.loadProjectGate(project, true);
                                return Promise.all([ctx.projectsStore.refreshFleet(true), ctx.machineStore.refreshRuntime(true)]);
                              })
                              .then(() => ctx.feedbackStore.showToast(t("projects.window.toastSavedGate", { name: project.name })))
                              .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                              .finally(() => ctx.setBusyKey(null));
                          }}
                        >
                          {t("projects.window.saveGateBtn")}
                        </ActionButton>
                      </div>
                    </div>
                  </InlineCollapse>
                )}
              </div>
  );
}
