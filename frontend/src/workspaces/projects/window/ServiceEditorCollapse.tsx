import { berthApi, classifyError } from "../../../api/client";
import type { ServiceSpecInput } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { InlineCollapse } from "../../../ui/data";
import { SettingRow, Switch, TextField } from "../../../ui/form";
import { FeedbackBanner, SkeletonPanel } from "../../../ui/overlays";
import { TagPill } from "../../../ui/readouts";
import {
  buildResetManagedOverridesPatch,
  buildServicePatch,
  describeLowerBaselineExtras,
  getServiceFieldLabels,
  parseSetupCommand,
  stringListsEqual,
} from "./windowUtils";
import type { useProjectWindowController } from "./useProjectWindowController";
import { useI18n } from "../../../i18n";

type Ctx = ReturnType<typeof useProjectWindowController>;

export function ServiceEditorCollapse({ ctx, projectId, projectPath }: { ctx: Ctx; projectId: string; projectPath: string }) {
  const { t } = useI18n();
  const fieldLabels = getServiceFieldLabels(t);
  const activeServiceEditor = ctx.serviceEditor ?? ctx.lastServiceEditorRef.current;
  const activeForm = activeServiceEditor?.form;
  const managedOverrideSet = new Set(activeForm?.managed_overrides ?? []);
  const hasLower = Boolean(activeForm?.has_lower_layer);
  const lowerBase = activeForm?.lower_baseline;
  const resettableOverrides = (activeForm?.managed_overrides ?? []).filter((f) => f !== "disabled");
  const lowerExtras = describeLowerBaselineExtras(lowerBase, t);
  const pendingEditPatch =
    activeServiceEditor?.mode === "edit" && activeForm
      ? buildServicePatch(activeServiceEditor, activeForm.effective)
      : null;
  const hasEditChanges = pendingEditPatch ? Object.keys(pendingEditPatch).length > 0 : true;

  const reloadEditForm = (svcName: string, fallbackCommand: string) => {
    if (!ctx.project) return;
    ctx.openEditServiceForm(ctx.project, { name: svcName, command: fallbackCommand });
  };

  const renderFieldLayerHint = (
    fieldKey: string,
    baselineLabel: string,
    differsFromBase: boolean,
    onResetField: () => void,
  ) => {
    if (activeServiceEditor?.mode !== "edit" || !activeForm) return null;
    const isOverridden = managedOverrideSet.has(fieldKey);
    const showReset = hasLower && lowerBase && (isOverridden || differsFromBase);
    if (!isOverridden && !showReset) return null;
    return (
      <span className="pj-row">
        {isOverridden ? <TagPill tone="accent" label={t("projects.v2.fieldOverriddenBadge")} /> : null}
        {hasLower && lowerBase ? <span className="pj-note">{t("projects.v2.lowerDefaultLabel", { val: baselineLabel })}</span> : null}
        {showReset ? (
          <ActionButton size="sm" variant="ghost" onClick={onResetField}>
            {t("projects.v2.restoreDefaultBtn")}
          </ActionButton>
        ) : null}
      </span>
    );
  };

  return (
    <InlineCollapse open={Boolean(ctx.serviceEditor)} variant="sunken">
      {activeServiceEditor ? (
          <div className="pj-groove-section-body">
            <div className="pj-row">
              <strong>
                {activeServiceEditor.mode === "edit"
                  ? t("projects.window.editServiceTitle", { name: activeServiceEditor.name })
                  : t("projects.window.addServiceTitle")}
              </strong>
              {activeServiceEditor.mode === "edit" && activeForm ? (
                <>
                  <TagPill
                    tone={hasLower ? "indigo" : "neutral"}
                    label={hasLower ? t("projects.v2.layerInheritedBadge") : t("projects.v2.layerManagedOnlyBadge")}
                    title={
                      hasLower
                        ? t("projects.v2.layerInheritedTip")
                        : t("projects.v2.layerManagedOnlyTip")
                    }
                  />
                  {(activeForm.managed_overrides ?? []).length > 0 ? (
                    <TagPill
                      tone="accent"
                      label={t("projects.v2.managedOverridesBadge", { count: (activeForm.managed_overrides ?? []).length })}
                      title={t("projects.v2.overriddenFieldsTip", {
                        fields: (activeForm.managed_overrides ?? [])
                          .map((f) => fieldLabels[f] ?? f)
                          .join(t("projects.common.listSep")),
                      })}
                    />
                  ) : hasLower ? (
                    <TagPill tone="neutral" label={t("projects.v2.matchesLowerBaselineBadge")} />
                  ) : null}
                  {activeForm.effective?.disabled || managedOverrideSet.has("disabled") ? (
                    <TagPill
                      tone="neutral"
                      label={activeForm.effective?.disabled ? t("projects.v2.disabledTruePreserved") : t("projects.v2.disabledPreserved")}
                    />
                  ) : null}
                </>
              ) : null}
              <span className="pj-spacer" />
              {activeServiceEditor.mode === "edit" &&
              activeForm &&
              hasLower &&
              resettableOverrides.length > 0 ? (
                <ActionButton
                  size="sm"
                  variant="ghost"
                  busy={ctx.busyKey === "resetsvc"}
                  title={t("projects.v2.resetLowerBaselineTip")}
                  onClick={() => {
                    const draft = ctx.serviceEditor;
                    if (!draft?.form) return;
                    const resetPatch = buildResetManagedOverridesPatch(draft.form);
                    if (Object.keys(resetPatch).length === 0) return;
                    ctx.setBusyKey("resetsvc");
                    ctx.setLocalError(null);
                    void berthApi
                      .patchProjectService(projectId, projectPath, draft.name, resetPatch, true)
                      .then(() => Promise.all([ctx.projectsStore.refreshFleet(true), ctx.machineStore.refreshRuntime(true)]))
                      .then(() => {
                        reloadEditForm(draft.name, draft.command);
                        ctx.feedbackStore.showToast(t("projects.v2.toastRestoredLowerDefault", { name: draft.name }));
                      })
                      .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                      .finally(() => ctx.setBusyKey(null));
                  }}
                >
                  {t("projects.v2.resetLowerBaselineBtn")}
                </ActionButton>
              ) : null}
            </div>

            {activeServiceEditor.mode === "edit" && activeServiceEditor.loadingForm ? (
              <SkeletonPanel variant="form-card" rows={4} />
            ) : activeServiceEditor.mode === "edit" && activeServiceEditor.formError ? (
              <div className="pj-stack">
                <FeedbackBanner
                  error={activeServiceEditor.formError}
                  onDismiss={() => ctx.setServiceEditor((cur) => (cur ? { ...cur, formError: null } : cur))}
                />
                <div className="pj-row">
                  <ActionButton
                    size="sm"
                    variant="secondary"
                    icon="refresh"
                    onClick={() => reloadEditForm(activeServiceEditor.name, activeServiceEditor.command)}
                  >
                    {t("projects.v2.retryReadFormBtn")}
                  </ActionButton>
                </div>
              </div>
            ) : (
              <>
                {activeServiceEditor.mode === "edit" && activeForm && hasLower && lowerBase ? (
                  <div className="pj-inline-meta">
                    <span className="pj-note">
                      {t("projects.v2.lowerBaselinePrefix")}{lowerBase.command || "—"}
                      {lowerBase.port ? ` · :${lowerBase.port}` : ""}
                      {lowerBase.working_subdir ? ` · ${lowerBase.working_subdir}` : ""}
                      {lowerBase.ready_http ? ` · HTTP ${lowerBase.ready_http}` : ""}
                      {lowerExtras.length > 0 ? t("projects.v2.preservedFieldsPrefix", { fields: lowerExtras.join(" / ") }) : ""}
                    </span>
                  </div>
                ) : null}

                <div className="pj-form-grid">
                  <div className="pj-form-field">
                    <span className="pj-form-label">{t("projects.window.serviceNameLabel")}</span>
                    <TextField
                      aria-label={t("projects.window.serviceNameLabel")}
                      placeholder="web / api"
                      disabled={activeServiceEditor.mode === "edit"}
                      value={activeServiceEditor.name}
                      onChange={(e) =>
                        ctx.setServiceEditor((cur) => (cur ? { ...cur, name: e.target.value } : cur))
                      }
                    />
                  </div>
                  <div className="pj-form-field">
                    <span className="pj-form-label">{t("projects.window.servicePortOptional")}</span>
                    <TextField
                      type="number"
                      aria-label={t("projects.window.servicePortAria")}
                      placeholder="5173"
                      value={activeServiceEditor.port}
                      onChange={(e) =>
                        ctx.setServiceEditor((cur) => (cur ? { ...cur, port: e.target.value } : cur))
                      }
                    />
                    {renderFieldLayerHint(
                      "port",
                      lowerBase?.port ? `:${lowerBase.port}` : t("projects.v2.unspecified"),
                      (activeServiceEditor.port.trim()
                        ? Number.parseInt(activeServiceEditor.port.trim(), 10)
                        : 0) !== (lowerBase?.port ?? 0),
                      () =>
                        ctx.setServiceEditor((cur) =>
                          cur
                            ? {
                                ...cur,
                                port: lowerBase?.port && lowerBase.port > 0 ? String(lowerBase.port) : "",
                              }
                            : cur,
                        ),
                    )}
                  </div>
                  <div className="pj-form-field pj-form-span">
                    <span className="pj-form-label">{t("projects.window.startCommandLabel")}</span>
                    <TextField
                      aria-label={t("projects.window.startCommandLabel")}
                      placeholder="pnpm --dir frontend dev"
                      value={activeServiceEditor.command}
                      onChange={(e) =>
                        ctx.setServiceEditor((cur) => (cur ? { ...cur, command: e.target.value } : cur))
                      }
                    />
                    {renderFieldLayerHint(
                      "command",
                      lowerBase?.command || "—",
                      activeServiceEditor.command.trim() !== (lowerBase?.command ?? ""),
                      () =>
                        ctx.setServiceEditor((cur) =>
                          cur ? { ...cur, command: lowerBase?.command ?? "" } : cur,
                        ),
                    )}
                  </div>
                  <div className="pj-form-field">
                    <span className="pj-form-label">{t("projects.window.subdirOptional")}</span>
                    <TextField
                      aria-label={t("projects.window.subdirAria")}
                      placeholder="frontend"
                      value={activeServiceEditor.workingSubdir}
                      onChange={(e) =>
                        ctx.setServiceEditor((cur) => (cur ? { ...cur, workingSubdir: e.target.value } : cur))
                      }
                    />
                    {renderFieldLayerHint(
                      "working_subdir",
                      lowerBase?.working_subdir || t("projects.v2.rootDir"),
                      activeServiceEditor.workingSubdir.trim() !== (lowerBase?.working_subdir ?? ""),
                      () =>
                        ctx.setServiceEditor((cur) =>
                          cur ? { ...cur, workingSubdir: lowerBase?.working_subdir ?? "" } : cur,
                        ),
                    )}
                  </div>
                  <div className="pj-form-field">
                    <span className="pj-form-label">{t("projects.window.setupCmdOptional")}</span>
                    <TextField
                      aria-label={t("projects.window.setupCmdAria")}
                      placeholder="pnpm install"
                      value={activeServiceEditor.setupCommand}
                      onChange={(e) =>
                        ctx.setServiceEditor((cur) => (cur ? { ...cur, setupCommand: e.target.value } : cur))
                      }
                    />
                    {renderFieldLayerHint(
                      "setup_command",
                      (lowerBase?.setup_command ?? []).join("; ") || t("projects.v2.none"),
                      !stringListsEqual(
                        parseSetupCommand(activeServiceEditor.setupCommand) ?? [],
                        lowerBase?.setup_command ?? [],
                      ),
                      () =>
                        ctx.setServiceEditor((cur) =>
                          cur
                            ? {
                                ...cur,
                                setupCommand: (lowerBase?.setup_command ?? []).join("; "),
                              }
                            : cur,
                        ),
                    )}
                  </div>
                  <div className="pj-form-field pj-form-span">
                    <span className="pj-form-label">{t("projects.v2.readyHttpOptionalLabel")}</span>
                    <TextField
                      aria-label={t("projects.v2.svcFieldReadyHttp")}
                      placeholder="/healthz"
                      value={activeServiceEditor.readyHttp}
                      onChange={(e) =>
                        ctx.setServiceEditor((cur) => (cur ? { ...cur, readyHttp: e.target.value } : cur))
                      }
                    />
                    {renderFieldLayerHint(
                      "ready_http",
                      lowerBase?.ready_http || t("projects.v2.none"),
                      activeServiceEditor.readyHttp.trim() !== (lowerBase?.ready_http ?? ""),
                      () =>
                        ctx.setServiceEditor((cur) =>
                          cur ? { ...cur, readyHttp: lowerBase?.ready_http ?? "" } : cur,
                        ),
                    )}
                  </div>
                </div>

                <SettingRow
                  title={t("projects.window.readyTcpTitle")}
                  description={
                    renderFieldLayerHint(
                      "ready_tcp",
                      lowerBase?.ready_tcp ? t("projects.v2.switchOn") : t("projects.v2.switchOff"),
                      activeServiceEditor.readyTcp !== Boolean(lowerBase?.ready_tcp),
                      () =>
                        ctx.setServiceEditor((cur) =>
                          cur ? { ...cur, readyTcp: Boolean(lowerBase?.ready_tcp) } : cur,
                        ),
                    ) ?? t("projects.window.readyTcpDesc")
                  }
                >
                  <Switch
                    label={t("projects.window.readyTcpTitle")}
                    checked={activeServiceEditor.readyTcp}
                    onChange={(next) =>
                      ctx.setServiceEditor((cur) => (cur ? { ...cur, readyTcp: next } : cur))
                    }
                  />
                </SettingRow>
                <SettingRow
                  title={t("projects.window.noActivateTitle")}
                  description={
                    renderFieldLayerHint(
                      "no_activate",
                      lowerBase?.no_activate ? t("projects.v2.switchOn") : t("projects.v2.switchOff"),
                      activeServiceEditor.noActivate !== Boolean(lowerBase?.no_activate),
                      () =>
                        ctx.setServiceEditor((cur) =>
                          cur ? { ...cur, noActivate: Boolean(lowerBase?.no_activate) } : cur,
                        ),
                    ) ?? t("projects.window.noActivateDesc")
                  }
                >
                  <Switch
                    label={t("projects.window.noActivateTitle")}
                    checked={activeServiceEditor.noActivate}
                    onChange={(next) =>
                      ctx.setServiceEditor((cur) => (cur ? { ...cur, noActivate: next } : cur))
                    }
                  />
                </SettingRow>
                <SettingRow
                  title={t("projects.window.autoRestartTitle")}
                  description={
                    renderFieldLayerHint(
                      "auto_restart",
                      lowerBase?.auto_restart ? t("projects.v2.switchOn") : t("projects.v2.switchOff"),
                      activeServiceEditor.autoRestart !== Boolean(lowerBase?.auto_restart),
                      () =>
                        ctx.setServiceEditor((cur) =>
                          cur ? { ...cur, autoRestart: Boolean(lowerBase?.auto_restart) } : cur,
                        ),
                    ) ?? t("projects.window.autoRestartDesc")
                  }
                >
                  <Switch
                    label={t("projects.window.autoRestartTitle")}
                    checked={activeServiceEditor.autoRestart}
                    onChange={(next) =>
                      ctx.setServiceEditor((cur) => (cur ? { ...cur, autoRestart: next } : cur))
                    }
                  />
                </SettingRow>
              </>
            )}

            <div className="pj-form-footer">
              <ActionButton size="sm" variant="ghost" onClick={ctx.closeServiceEditor}>
                {t("projects.common.cancel")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={ctx.busyKey === "savesvc"}
                disabled={
                  !activeServiceEditor.name.trim() ||
                  !activeServiceEditor.command.trim() ||
                  (activeServiceEditor.mode === "edit" &&
                    (Boolean(activeServiceEditor.loadingForm) ||
                      !activeServiceEditor.form ||
                      !hasEditChanges))
                }
                disabledReason={
                  activeServiceEditor.mode === "edit" && activeServiceEditor.loadingForm
                    ? t("projects.v2.loadingLayeredFormReason")
                    : activeServiceEditor.mode === "edit" && !activeServiceEditor.form
                      ? t("projects.v2.layeredFormNotLoadedReason")
                      : !activeServiceEditor.name.trim()
                        ? t("projects.window.reasonNoServiceName")
                        : !activeServiceEditor.command.trim()
                          ? t("projects.window.reasonNoCommand")
                          : activeServiceEditor.mode === "edit" && !hasEditChanges
                            ? t("projects.v2.noFieldChangedReason")
                            : undefined
                }
                onClick={() => {
                  const draft = ctx.serviceEditor;
                  if (!draft) return;
                  const portNum = draft.port.trim() ? Number.parseInt(draft.port.trim(), 10) : 0;
                  if (draft.port.trim() && (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535)) {
                    ctx.setLocalError({ kind: "business", message: t("projects.window.invalidServicePort") });
                    return;
                  }
                  const svcName = draft.name.trim();
                  if (draft.mode === "edit") {
                    if (!draft.form) return;
                    const patch = buildServicePatch(draft, draft.form.effective);
                    if (Object.keys(patch).length === 0) return;
                    ctx.setBusyKey("savesvc");
                    ctx.setLocalError(null);
                    void berthApi
                      .patchProjectService(projectId, projectPath, svcName, patch, true)
                      .then(() => Promise.all([ctx.projectsStore.refreshFleet(true), ctx.machineStore.refreshRuntime(true)]))
                      .then(() => {
                        ctx.closeServiceEditor();
                        ctx.feedbackStore.showToast(t("projects.v2.toastPatchedService", { name: svcName }));
                      })
                      .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                      .finally(() => ctx.setBusyKey(null));
                    return;
                  }
                  if (ctx.svcs.some((s) => s.name === svcName)) {
                    ctx.setLocalError({
                      kind: "business",
                      message: t("projects.v2.serviceExistsMsg", { name: svcName }),
                    });
                    return;
                  }
                  const spec: ServiceSpecInput = {
                    command: draft.command.trim(),
                    setup_command: parseSetupCommand(draft.setupCommand),
                    working_subdir: draft.workingSubdir.trim() || undefined,
                    port: portNum > 0 ? portNum : undefined,
                    ready_http: draft.readyHttp.trim() || undefined,
                    ready_tcp: draft.readyTcp,
                    no_activate: draft.noActivate,
                    auto_restart: draft.autoRestart,
                  };
                  ctx.setBusyKey("savesvc");
                  ctx.setLocalError(null);
                  void berthApi
                    .saveProjectService(projectId, projectPath, svcName, spec, true)
                    .then(() => Promise.all([ctx.projectsStore.refreshFleet(true), ctx.machineStore.refreshRuntime(true)]))
                    .then(() => {
                      ctx.closeServiceEditor();
                      ctx.feedbackStore.showToast(t("projects.window.toastSavedService", { name: svcName }));
                    })
                    .catch((e) => ctx.setLocalError(classifyError(e as Error)))
                    .finally(() => ctx.setBusyKey(null));
                }}
              >
                {activeServiceEditor.mode === "edit" ? t("projects.v2.savePatchBtn") : t("projects.window.saveServiceBtn")}
              </ActionButton>
            </div>
          </div>
      ) : null}
    </InlineCollapse>
  );
}
