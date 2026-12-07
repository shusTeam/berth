import { useMemo, useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { ActionRun, ApprovalRequest } from "../../api/actions";
import { usePaneVisibleEntities } from "../../state/paneVisibleEntities";
import { useI18n } from "../../i18n";
import { useActivity } from "../../state/activity";
import { useFeedback } from "../../state/feedback";
import { ActionButton } from "../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn } from "../../ui/data";
import { SegmentedPicker } from "../../ui/form";
import { CopyPill, RelativeTime, SegMeter, StatusBadge, StatusLeds, TagPill } from "../../ui/readouts";
import { EmptyState, FeedbackBanner, Tooltip } from "../../ui/overlays";
import { useActivityPane } from "./useActivityPane";

type RunningRow = { id: string; approval?: ApprovalRequest; run?: ActionRun };

export function RunningActivityView({ detached = false }: { detached?: boolean }) {
  const { t } = useI18n();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const { navStore, openRunPane, openApprovalPane } = useActivityPane();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const runningRuns = activityStore.runs.filter((run) => run.status === "running");
  const rows = useMemo<RunningRow[]>(() => [
    ...activityStore.approvals.map((approval) => ({ id: approval.id, approval })),
    ...runningRuns.map((run) => ({ id: run.run_id, run })),
  ], [activityStore.approvals, runningRuns]);
  usePaneVisibleEntities("activity:running", rows.map((row) => row.id));

  const selectedId = navStore.rightDockFocus?.entityType === "activity-run" || navStore.rightDockFocus?.entityType === "activity-approval" ? navStore.rightDockFocus.entityId : null;
  const runningCount = runningRuns.length;

  const resolveApproval = async (approval: ApprovalRequest, approved: boolean, sessionMinutes = 0) => {
    setBusyKey(`ap:${approval.id}`);
    setLocalError(null);
    try {
      await actionApi.resolveApproval(approval.id, approved, sessionMinutes);
      await activityStore.refreshActivityData();
      feedbackStore.showToast(approved ? (sessionMinutes > 0 ? t("runtime.activity.toastApprovedSession") : t("runtime.activity.toastApproved")) : t("runtime.activity.toastRejected"));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };
  const cancelRun = async (runId: string) => {
    setBusyKey(`cancel:${runId}`);
    setLocalError(null);
    try {
      await actionApi.cancel(runId);
      await activityStore.refreshActivityData();
      feedbackStore.showToast(t("runtime.activity.toastCancelRequested"));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const columns = useMemo<DataTableColumn<RunningRow>[]>(() => [
    {
      key: "object",
      header: t("settings.v2.activity.colObject"),
      width: "minmax(181px,1.2fr)",
      render: (row) => row.approval ? (
        <Tooltip label={row.approval.command}><span className="act-primary-cell"><strong>{t("settings.v2.activity.approvalRequestsExec", { who: row.approval.who })}</strong><CopyPill label={row.approval.id.slice(0, 8)} value={row.approval.id} /></span></Tooltip>
      ) : (
        <span className="act-primary-cell"><strong>{row.run?.title}</strong><CopyPill label={(row.run?.run_id ?? "").slice(0, 8)} value={row.run?.run_id ?? ""} /></span>
      ),
    },
    {
      key: "detail",
      header: t("settings.v2.activity.colStageCommand"),
      width: "minmax(171px,1fr)",
      render: (row) => row.approval ? <span className="act-ellipsis">{row.approval.command}</span> : (
        <span className="act-progress-cell"><span className="act-ellipsis">{row.run?.stage || t("runtime.activity.executing")}</span><SegMeter value={row.run?.progress_pct ?? 15} /></span>
      ),
    },
    {
      key: "time",
      header: t("runtime.activity.colTime"),
      width: "91px",
      align: "right",
      mono: true,
      render: (row) => <RelativeTime iso={row.approval?.created_at ?? row.run?.started_at} />,
    },
    {
      key: "status",
      header: t("settings.plugins.colStatus"),
      width: "111px",
      align: "right",
      render: (row) => row.approval ? (
        <span className="act-status-cell"><StatusLeds leds={[{ tone: "danger", label: t("settings.v2.activity.ledApproval") }]} size="sm" /><TagPill tone={row.approval.env_tag === "prod" ? "warn" : "neutral"} label={row.approval.env_tag || t("common.unknown")} /></span>
      ) : (
        <span className="act-status-cell"><StatusLeds leds={[{ tone: "warn", label: t("settings.v2.activity.ledRun") }]} size="sm" /><StatusBadge tone="starting" label={`${row.run?.progress_pct ?? 15}%`} /></span>
      ),
    },
  ], [t]);

  const detachedPicker = detached ? (
    <SegmentedPicker
      size="sm"
      ariaLabel={t("runtime.activity.viewAria")}
      value={navStore.activityTab}
      onChange={navStore.setActivityTab}
      options={[
        { value: "running", label: runningCount > 0 ? t("runtime.activity.tabRunningCount", { count: runningCount }) : t("settings.nav.sub.activityRunning") },
        { value: "history", label: t("runtime.activity.tabHistory") },
        { value: "agent", label: t("runtime.activity.tabAgent") },
      ]}
    />
  ) : null;

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("settings.v2.activity.runningToolbarAria")}>
          {detachedPicker ?? (
            <StatusBadge
              tone={activityStore.approvals.length > 0 ? "warn" : runningCount > 0 ? "starting" : "ok"}
              label={
                activityStore.approvals.length > 0
                  ? t("settings.v2.activity.approvalsAndRunningBadge", { approvals: activityStore.approvals.length, running: runningCount })
                  : runningCount > 0
                    ? t("settings.v2.activity.runningCountBadge", { count: runningCount })
                    : t("settings.v2.activity.noRunningBadge")
              }
            />
          )}
          <ToolbarSpacer />
          {!detached ? (
            <ActionButton size="sm" variant="ghost" icon="external" onClick={() => void berthApi.openToolWindow("activity", "/?view=activity", t("runtime.activity.windowTitle"), 681, 621, true).catch((e) => setLocalError(classifyError(e as Error)))}>{t("runtime.activity.popoutBtn")}</ActionButton>
          ) : null}
        </Toolbar>
      }
    >
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <DataTable
        ariaLabel={t("settings.v2.activity.runningTableAria")}
        columns={columns}
        rows={rows}
        getRowId={(row) => row.id}
        selectedIds={selectedId ? [selectedId] : []}
        selectionMode="single"
        onSelectionChange={(ids) => {
          const row = rows.find((item) => item.id === ids[0]);
          if (row?.approval) openApprovalPane(row.approval);
          if (row?.run) openRunPane(row.run);
        }}
        onActivate={(row) => row.approval ? openApprovalPane(row.approval) : row.run ? openRunPane(row.run) : undefined}
        empty={<EmptyState summary={t("settings.v2.activity.runningEmpty")} actionLabel={t("settings.v2.activity.refreshActivityBtn")} onAction={() => void activityStore.refreshActivityData()} />}
        rowActions={(row) => row.approval ? (
          <>
            <ActionButton size="sm" variant="primary" busy={busyKey === `ap:${row.approval.id}`} onClick={() => void resolveApproval(row.approval!, true, 0)}>{t("runtime.activity.approveBtn")}</ActionButton>
            <ActionButton size="sm" variant="ghost" busy={busyKey === `ap:${row.approval.id}`} onClick={() => void resolveApproval(row.approval!, false, 0)}>{t("runtime.activity.rejectBtn")}</ActionButton>
          </>
        ) : (
          <ActionButton size="sm" variant="danger" busy={busyKey === `cancel:${row.run?.run_id}`} onClick={() => row.run && void cancelRun(row.run.run_id)}>{t("settings.common.cancel")}</ActionButton>
        )}
        contextMenu={(selected) => {
          const row = selected[0];
          if (!row) return [];
          if (row.approval) return [
            { label: t("settings.v2.activity.inspectApproval"), icon: "shield", action: () => openApprovalPane(row.approval!) },
            { label: t("runtime.activity.approveExecBtn"), icon: "check", action: () => void resolveApproval(row.approval!, true, 0) },
            { label: t("runtime.activity.rejectBtn"), icon: "close", danger: true, dividerBefore: true, action: () => void resolveApproval(row.approval!, false, 0) },
          ];
          return [
            { label: t("runtime.activity.viewOutput"), icon: "logs", action: () => row.run && void actionApi.show(row.run.run_id).catch((e) => setLocalError(classifyError(e as Error))) },
            { label: t("runtime.activity.copyRunIdMenu"), icon: "copy", action: () => row.run && void navigator.clipboard.writeText(row.run.run_id).catch(() => undefined) },
            { label: t("runtime.activity.cancelRunBtn"), icon: "stop", danger: true, dividerBefore: true, action: () => row.run && void cancelRun(row.run.run_id) },
          ];
        }}
      />
    </EdgeView>
  );
}
