import { useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../api/client";
import { useI18n } from "../../i18n";
import { useActivity } from "../../state/activity";
import { useFeedback } from "../../state/feedback";
import { useSettingsStore } from "../../state/settings";
import { ActionButton } from "../../ui/buttons";
import { InspectorActions, InspectorBody, InspectorSection, KeyValueRow } from "../../ui/inspector";
import { CopyPill, RelativeTime, StatusBadge, StatusLeds } from "../../ui/readouts";
import { ConfirmDialog, EmptyState, FeedbackBanner } from "../../ui/overlays";
import { translateRunStatus } from "./activityUtils";

export function ActivityRightPane({ mode, targetId }: { mode: "run" | "journal" | "approval"; targetId: string }) {
  const { t } = useI18n();
  const settingsStore = useSettingsStore();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const [busy, setBusy] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  if (mode === "approval") {
    const approval = activityStore.approvals.find((item) => item.id === targetId);
    if (!approval) return <EmptyState summary={t("settings.v2.activity.approvalNotFound")} />;
    const resolve = async (approved: boolean, sessionMinutes = 0) => {
      setBusy(true);
      setLocalError(null);
      try {
        await actionApi.resolveApproval(approval.id, approved, sessionMinutes);
        await activityStore.refreshActivityData();
        feedbackStore.showToast(approved ? (sessionMinutes > 0 ? t("runtime.activity.toastApprovedSession") : t("runtime.activity.toastApproved")) : t("runtime.activity.toastRejected"));
      } catch (err) {
        setLocalError(classifyError(err as Error));
      } finally {
        setBusy(false);
      }
    };
    return (
      <InspectorBody>
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        <InspectorActions>
          <ActionButton size="sm" variant="primary" busy={busy} onClick={() => void resolve(true, 0)}>{t("runtime.activity.approveExecBtn")}</ActionButton>
          <ActionButton size="sm" variant="secondary" busy={busy} onClick={() => void resolve(true, 30)}>{t("settings.v2.activity.approveSessionShort")}</ActionButton>
          <ActionButton size="sm" variant="danger" busy={busy} onClick={() => void resolve(false, 0)}>{t("runtime.activity.rejectBtn")}</ActionButton>
        </InspectorActions>
        <InspectorSection title={t("settings.v2.activity.approvalSection")}>
          <KeyValueRow label={t("settings.v2.activity.requestIdLabel")} value={approval.id} mono copyValue={approval.id} />
          <KeyValueRow label={t("settings.v2.activity.requesterLabel")} value={approval.who || t("common.unknown")} />
          <KeyValueRow label={t("settings.v2.activity.targetHostLabel")} value={approval.host_id || t("common.workspace.machine")} />
          <KeyValueRow label={t("settings.v2.activity.envLabel")} value={approval.env_tag || t("common.unknown")} tone={approval.env_tag === "prod" ? "warn" : "muted"} />
          <KeyValueRow label={t("settings.v2.activity.requestedAtLabel")} value={<RelativeTime iso={approval.created_at} />} />
          <KeyValueRow label={t("settings.v2.activity.reasonLabel")} value={approval.reason || t("common.unknown")} />
        </InspectorSection>
        <InspectorSection title={t("settings.v2.activity.pendingCommandSection")}>
          <KeyValueRow label={t("ssh.cron.colCommand")} value={<CopyPill value={approval.command} label={approval.command} />} />
        </InspectorSection>
      </InspectorBody>
    );
  }

  if (mode === "journal") {
    const journal = activityStore.activityJournals.find((item) => item.operation_id === targetId);
    if (!journal) return <EmptyState summary={t("settings.v2.activity.journalNotFound", { id: targetId })} />;
    const canUndo = journal.status === "committed" && journal.steps.length > 0;
    const rollback = async () => {
      setBusy(true);
      setLocalError(null);
      try {
        await berthApi.rollbackJournal(journal.operation_id);
        await Promise.all([settingsStore.refreshSync(true), activityStore.refreshActivityData()]);
        setConfirmUndo(false);
        feedbackStore.showToast(t("runtime.activity.toastRolledBack"));
      } catch (err) {
        setLocalError(classifyError(err as Error));
      } finally {
        setBusy(false);
      }
    };
    return (
      <InspectorBody>
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        <InspectorActions>
          {canUndo ? <ActionButton size="sm" variant="danger" icon="restore" onClick={() => setConfirmUndo(true)}>{t("common.chart.journal.rollback")}</ActionButton> : null}
          {journal.trace_id ? <ActionButton size="sm" variant="ghost" icon="copy" onClick={() => void navigator.clipboard.writeText(journal.trace_id!).catch(() => undefined)}>{t("settings.v2.activity.copyTraceBtn")}</ActionButton> : null}
        </InspectorActions>
        <InspectorSection title={t("settings.v2.activity.journalSection")}>
          <KeyValueRow label="Journal ID" value={journal.operation_id} mono copyValue={journal.operation_id} />
          <KeyValueRow label={t("settings.plugins.colActions")} value={journal.operation} />
          <KeyValueRow label={t("settings.plugins.colStatus")} value={journal.status === "rolled_back" ? t("common.chart.journal.rolledBack") : journal.status === "committed" ? t("common.chart.journal.committed") : journal.status} tone={journal.status === "committed" ? "ok" : "muted"} />
          <KeyValueRow label={t("settings.v2.activity.startedAtLabel")} value={<RelativeTime iso={journal.started_at} />} />
          {journal.trace_id ? <KeyValueRow label="Trace ID" value={journal.trace_id} mono copyValue={journal.trace_id} /> : null}
        </InspectorSection>
        <InspectorSection title={t("settings.v2.activity.changeStepsSection")} meta={journal.steps.length}>
          {journal.steps.length === 0 ? <KeyValueRow label={t("settings.v2.activity.colSteps")} value={t("settings.v2.activity.noWriteSteps")} /> : journal.steps.map((step) => (
            <KeyValueRow key={step.index} label={`#${step.index + 1} ${step.kind}`} value={step.summary || step.target || t("common.unknown")} tone={step.status === "succeeded" ? "ok" : step.status === "failed" ? "danger" : "muted"} />
          ))}
        </InspectorSection>
        <ConfirmDialog open={confirmUndo} danger title={t("runtime.activity.rollbackDialogTitle")} items={[journal.operation, journal.operation_id]} consequence={t("settings.v2.activity.rollbackAllStepsConsequence", { count: journal.steps.length })} confirmLabel={t("common.chart.journal.rollback")} busy={busy} onConfirm={() => void rollback()} onCancel={() => setConfirmUndo(false)} />
      </InspectorBody>
    );
  }

  const run = activityStore.runs.find((item) => item.run_id === targetId);
  if (!run) return <EmptyState summary={t("settings.v2.activity.runNotFound", { id: targetId })} />;
  const meta = translateRunStatus(run.status, t);
  return (
    <InspectorBody>
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <InspectorActions trailing={<span className="act-status-cell"><StatusLeds leds={[{ tone: meta.led, label: meta.label }]} size="sm" /><StatusBadge tone={meta.tone} label={meta.label} /></span>}>
        {run.status === "running" ? (
          <ActionButton size="sm" variant="danger" icon="stop" busy={busy} onClick={() => {
            setBusy(true);
            setLocalError(null);
            void actionApi.cancel(run.run_id).then(() => activityStore.refreshActivityData()).then(() => feedbackStore.showToast(t("runtime.activity.toastCancelRequested"))).catch((err) => setLocalError(classifyError(err as Error))).finally(() => setBusy(false));
          }}>{t("runtime.activity.cancelRunBtn")}</ActionButton>
        ) : null}
        <ActionButton size="sm" variant="ghost" icon="logs" onClick={() => void actionApi.show(run.run_id).catch((err) => setLocalError(classifyError(err as Error)))}>{t("settings.v2.activity.standaloneOutputBtn")}</ActionButton>
      </InspectorActions>
      <InspectorSection title={t("settings.v2.activity.runDetailsSection")}>
        <KeyValueRow label={t("settings.v2.activity.runIdLabel")} value={run.run_id} mono copyValue={run.run_id} />
        <KeyValueRow label={t("settings.v2.activity.titleLabel")} value={run.title} />
        <KeyValueRow label={t("runtime.ports.colSource")} value={run.source || t("common.unknown")} />
        <KeyValueRow label={t("runtime.common.project")} value={run.project_id || t("common.unknown")} mono />
        <KeyValueRow label={t("settings.v2.activity.stageLabel")} value={run.stage || t("common.unknown")} />
        <KeyValueRow label={t("settings.v2.activity.startedAtLabel")} value={<RelativeTime iso={run.started_at} />} />
        <KeyValueRow label={t("settings.v2.activity.durationLabel")} value={run.duration_ms ? `${(run.duration_ms / 1000).toFixed(1)}s` : t("common.unknown")} />
        {run.error ? <KeyValueRow label={t("settings.v2.activity.errorReasonLabel")} value={run.error} tone="danger" /> : null}
      </InspectorSection>
      {(run.steps ?? []).length > 0 ? (
        <InspectorSection title={t("settings.v2.activity.execStepsSection")} meta={(run.steps ?? []).length}>
          {(run.steps ?? []).map((step, index) => <KeyValueRow key={step.id} label={`${index + 1} · ${step.title}`} value={step.duration_ms ? `${(step.duration_ms / 1000).toFixed(1)}s` : step.status} tone={step.status === "succeeded" ? "ok" : step.status === "failed" ? "danger" : step.status === "running" ? "warn" : "muted"} />)}
        </InspectorSection>
      ) : null}
      {(run.compact_error ?? []).length > 0 ? (
        <InspectorSection title={t("settings.v2.activity.outputSummarySection")} meta={(run.compact_error ?? []).length}>
          {(run.compact_error ?? []).slice(0, 8).map((line, index) => <KeyValueRow key={`${run.run_id}-${index}`} label={`${index + 1}`} value={line} mono />)}
        </InspectorSection>
      ) : null}
    </InspectorBody>
  );
}
