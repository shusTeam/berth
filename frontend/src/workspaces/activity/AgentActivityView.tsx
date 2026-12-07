import { useMemo, useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { ActionRun } from "../../api/actions";
import { usePaneVisibleEntities } from "../../state/paneVisibleEntities";
import { useI18n } from "../../i18n";
import { useActivity } from "../../state/activity";
import { useFeedback } from "../../state/feedback";
import { ActionButton, IconButton } from "../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn, type DataTableGroup } from "../../ui/data";
import { SearchField, SegmentedPicker } from "../../ui/form";
import { CopyPill, RelativeTime, StatusBadge, StatusLeds, TagPill } from "../../ui/readouts";
import { EmptyState, FeedbackBanner } from "../../ui/overlays";
import { translateRunStatus } from "./activityUtils";
import { useActivityPane } from "./useActivityPane";

export function AgentActivityView({ detached = false }: { detached?: boolean }) {
  const { t } = useI18n();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const { navStore, openRunPane } = useActivityPane();
  const [agentSearch, setAgentSearch] = useState("");
  const [visibleAgentCount, setVisibleAgentCount] = useState(3);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const agentRuns = useMemo(() => activityStore.runs, [activityStore.runs]);
  const filteredAgentRuns = useMemo(() => {
    const q = agentSearch.trim().toLowerCase();
    return !q ? agentRuns : agentRuns.filter((run) => `${run.title} ${run.source} ${run.run_id} ${run.error ?? ""}`.toLowerCase().includes(q));
  }, [agentRuns, agentSearch]);
  const agentGroupedByDay = useMemo(() => {
    const map = new Map<string, ActionRun[]>();
    for (const run of filteredAgentRuns) {
      const d = new Date(run.started_at);
      const key = Number.isNaN(d.getTime()) ? t("runtime.activity.dayRecent") : `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      map.set(key, [...(map.get(key) ?? []), run]);
    }
    return [...map.entries()];
  }, [filteredAgentRuns, t]);
  const agentDisplayRuns = useMemo(() => agentGroupedByDay.slice(0, visibleAgentCount).flatMap(([, list]) => list), [agentGroupedByDay, visibleAgentCount]);
  usePaneVisibleEntities("activity:agent", agentDisplayRuns.map((run) => run.run_id));
  const selectedId = navStore.rightDockFocus?.entityType === "activity-run" ? navStore.rightDockFocus.entityId : null;

  const refreshAll = async () => {
    setBusyKey("refresh");
    try {
      await activityStore.refreshActivityData();
    } finally {
      setBusyKey(null);
    }
  };
  const openAgentLogWindow = () => {
    void berthApi
      .openToolWindow("agent-activity", "/?view=agent-activity", t("settings.v2.activity.agentLiveLogsTitle"), 731, 551, true)
      .catch((err) => setLocalError(classifyError(err as Error)));
  };
  const cancelRun = async (runId: string) => {
    setBusyKey(`cancel:${runId}`);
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

  const groups = useMemo<DataTableGroup[]>(() => agentGroupedByDay.slice(0, visibleAgentCount).map(([day, list]) => ({ key: day, label: day, rowIds: list.map((run) => run.run_id) })), [agentGroupedByDay, visibleAgentCount]);
  const columns = useMemo<DataTableColumn<ActionRun>[]>(() => [
    { key: "title", header: t("settings.v2.activity.colRun"), width: "minmax(181px,1.2fr)", render: (run) => <span className="act-primary-cell"><strong>{run.title}</strong><CopyPill label={run.run_id.slice(0, 8)} value={run.run_id} /></span> },
    { key: "host", header: t("settings.palette.badge.host"), width: "101px", render: (run) => <span className="plg-muted">{run.source || t("common.unknown")}</span> },
    { key: "time", header: t("runtime.activity.colTime"), width: "91px", align: "right", mono: true, render: (run) => <RelativeTime iso={run.started_at} /> },
    { key: "status", header: t("settings.plugins.colStatus"), width: "111px", align: "right", render: (run) => { const meta = translateRunStatus(run.status, t); return <span className="act-status-cell"><StatusLeds size="sm" leds={[{ tone: meta.led, label: meta.label }]} /><StatusBadge tone={meta.tone} label={meta.label} /></span>; } },
  ], [t]);
  const remainingCount = Math.max(0, agentGroupedByDay.reduce((acc, [, list]) => acc + list.length, 0) - agentDisplayRuns.length);

  return (
    <EdgeView toolbar={<Toolbar ariaLabel={t("settings.v2.activity.agentToolbarAria")}>
      {detached ? <SegmentedPicker size="sm" ariaLabel={t("runtime.activity.viewAria")} value={navStore.activityTab} onChange={navStore.setActivityTab} options={[{ value: "running", label: t("settings.nav.sub.activityRunning") }, { value: "history", label: t("runtime.activity.tabHistory") }, { value: "agent", label: t("runtime.activity.tabAgent") }]} /> : null}
      <SearchField label={t("settings.v2.activity.agentSearchLabel")} value={agentSearch} onChange={setAgentSearch} placeholder={t("settings.v2.activity.agentSearchPlaceholder")} />
      <ToolbarSpacer />
      <span data-toolbar-overflow="secondary" data-toolbar-label={t("settings.v2.activity.openAgentLogsBtn")}><IconButton icon="logs" label={t("settings.v2.activity.openAgentLogsBtn")} onClick={openAgentLogWindow} /></span>
      <span data-toolbar-overflow="secondary" data-toolbar-label={t("settings.v2.activity.refreshRecordsBtn")}><IconButton icon="refresh" label={t("settings.v2.activity.refreshRecordsBtn")} busy={busyKey === "refresh"} onClick={() => void refreshAll()} /></span>
    </Toolbar>}>
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <div className="act-guard"><TagPill tone="muted" label={t("settings.v2.activity.runsTotalPill", { count: activityStore.runs.length })} /></div>
      <DataTable
        ariaLabel={t("settings.v2.activity.agentTableAria")}
        columns={columns}
        rows={agentDisplayRuns}
        groups={groups}
        getRowId={(run) => run.run_id}
        selectedIds={selectedId ? [selectedId] : []}
        selectionMode="single"
        onSelectionChange={(ids) => { const run = agentDisplayRuns.find((item) => item.run_id === ids[0]); if (run) openRunPane(run); }}
        onActivate={openRunPane}
        empty={<EmptyState summary={t("settings.v2.activity.agentEmpty")} actionLabel={t("settings.common.clearSearch")} onAction={() => setAgentSearch("")} />}
        rowActions={(run) => run.status === "running" ? <ActionButton size="sm" variant="danger" busy={busyKey === `cancel:${run.run_id}`} onClick={() => void cancelRun(run.run_id)}>{t("settings.common.cancel")}</ActionButton> : null}
        contextMenu={(rows) => {
          const run = rows[0];
          if (!run) return [];
          return [
            { label: t("settings.v2.env.openInspector"), icon: "sidebar-open", action: () => openRunPane(run) },
            { label: t("runtime.activity.copyRunIdMenu"), icon: "copy", action: () => void navigator.clipboard.writeText(run.run_id).catch(() => undefined) },
          ];
        }}
      />
      {remainingCount > 0 ? <div className="act-more-row"><ActionButton size="sm" variant="ghost" onClick={() => setVisibleAgentCount((count) => count + 3)}>{t("runtime.activity.loadEarlier", { count: remainingCount })}</ActionButton></div> : null}
    </EdgeView>
  );
}
