import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { JournalEntry } from "../../api/types";
import { usePaneVisibleEntities } from "../../state/paneVisibleEntities";
import { useI18n } from "../../i18n";
import { useActivity } from "../../state/activity";
import { useFeedback } from "../../state/feedback";
import { useSettingsStore } from "../../state/settings";
import { ActionButton } from "../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn, type DataTableGroup } from "../../ui/data";
import { FilterChipBar, SearchField, SegmentedPicker } from "../../ui/form";
import { CopyPill, RelativeTime, StatusBadge, StatusLeds, TagPill } from "../../ui/readouts";
import { ConfirmDialog, EmptyState, FeedbackBanner } from "../../ui/overlays";
import { classifyJournalType, dayBucketLabel, getHistoryCategoryLabel, HISTORY_CATEGORIES, type HistoryCategory } from "./activityUtils";
import { useActivityPane } from "./useActivityPane";

export function HistoryActivityView({ detached = false }: { detached?: boolean }) {
  const { t } = useI18n();
  const settingsStore = useSettingsStore();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const { navStore, openJournalPane } = useActivityPane();
  const [historyFilter, setHistoryFilter] = useState<HistoryCategory>("all");
  const [historySearch, setHistorySearch] = useState("");
  const [visibleDays, setVisibleDays] = useState(3);
  const [confirmUndoId, setConfirmUndoId] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<StructuredUIError | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const journals = activityStore.activityJournals;

  const filteredJournals = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return journals.filter((journal) => {
      const type = classifyJournalType(journal.operation);
      if (historyFilter !== "all" && type !== historyFilter) return false;
      return !q || `${journal.operation} ${journal.operation_id}`.toLowerCase().includes(q);
    });
  }, [journals, historyFilter, historySearch]);
  const groupedByDay = useMemo(() => {
    const map = new Map<string, JournalEntry[]>();
    for (const journal of filteredJournals) {
      const day = dayBucketLabel(journal.started_at, t);
      map.set(day, [...(map.get(day) ?? []), journal]);
    }
    return [...map.entries()];
  }, [filteredJournals, t]);
  const visibleJournals = useMemo(() => groupedByDay.slice(0, visibleDays).flatMap(([, list]) => list), [groupedByDay, visibleDays]);
  usePaneVisibleEntities("activity:history", visibleJournals.map((journal) => journal.operation_id));
  const selectedId = navStore.rightDockFocus?.entityType === "activity-journal" ? navStore.rightDockFocus.entityId : null;
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const journal of journals) {
      const type = classifyJournalType(journal.operation);
      map.set(type, (map.get(type) ?? 0) + 1);
    }
    return map;
  }, [journals]);
  const groups = useMemo<DataTableGroup[]>(() => groupedByDay.slice(0, visibleDays).map(([day, list]) => ({ key: day, label: day, rowIds: list.map((journal) => journal.operation_id) })), [groupedByDay, visibleDays]);
  const remainingCount = groupedByDay.slice(visibleDays).reduce((acc, [, list]) => acc + list.length, 0);

  const rollback = async (operationId: string) => {
    setBusyKey(`undo:${operationId}`);
    setUndoError(null);
    let rolledBack = false;
    try {
      await berthApi.rollbackJournal(operationId);
      rolledBack = true;
      setConfirmUndoId(null);
      await Promise.all([settingsStore.refreshSync(true), activityStore.refreshActivityData()]);
      feedbackStore.showToast(t("runtime.activity.toastRolledBack"));
    } catch (err) {
      const failure = classifyError(err as Error);
      if (rolledBack) setLocalError(failure); else setUndoError(failure);
    } finally {
      setBusyKey(null);
    }
  };

  const columns = useMemo<DataTableColumn<JournalEntry>[]>(() => [
    { key: "operation", header: t("settings.plugins.colActions"), width: "minmax(181px,1.2fr)", render: (journal) => <span className="act-primary-cell"><strong>{journal.operation}</strong><CopyPill label={(journal.trace_id || journal.operation_id).slice(0, 8)} value={journal.trace_id || journal.operation_id} /></span>, sortValue: (journal) => journal.operation },
    { key: "type", header: t("settings.plugins.colType"), width: "81px", render: (journal) => <TagPill tone="muted" label={getHistoryCategoryLabel(classifyJournalType(journal.operation), t)} /> },
    { key: "steps", header: t("settings.v2.activity.colSteps"), width: "61px", align: "right", mono: true, render: (journal) => `${journal.steps.length}` },
    { key: "time", header: t("runtime.activity.colTime"), width: "91px", align: "right", mono: true, render: (journal) => <RelativeTime iso={journal.started_at} /> },
    { key: "status", header: t("settings.plugins.colStatus"), width: "111px", align: "right", render: (journal) => <span className="act-status-cell"><StatusLeds size="sm" leds={[{ tone: journal.status === "committed" ? "ok" : journal.status === "rolled_back" ? "off" : "warn", label: "Journal" }]} /><StatusBadge tone={journal.status === "committed" ? "ok" : "neutral"} label={journal.status === "rolled_back" ? t("common.chart.journal.rolledBack") : journal.status === "committed" ? t("common.chart.journal.committed") : journal.status} /></span> },
  ], [t]);

  return (
    <EdgeView toolbar={<Toolbar ariaLabel={t("settings.v2.activity.historyToolbarAria")}>
      {detached ? <SegmentedPicker size="sm" ariaLabel={t("runtime.activity.viewAria")} value={navStore.activityTab} onChange={navStore.setActivityTab} options={[{ value: "running", label: t("settings.nav.sub.activityRunning") }, { value: "history", label: t("runtime.activity.tabHistory") }, { value: "agent", label: t("runtime.activity.tabAgent") }]} /> : null}
      <FilterChipBar<HistoryCategory> ariaLabel={t("runtime.activity.historyFilterAria")} value={historyFilter} onChange={(value) => { setHistoryFilter(value); setVisibleDays(3); }} items={HISTORY_CATEGORIES.map((cat) => ({ value: cat, label: getHistoryCategoryLabel(cat, t), count: cat === "all" ? journals.length : counts.get(cat) ?? 0 }))} />
      <ToolbarSpacer /><SearchField label={t("runtime.activity.historySearchLabel")} value={historySearch} onChange={setHistorySearch} placeholder={t("runtime.activity.historySearchPlaceholder")} />
    </Toolbar>}>
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <DataTable
        ariaLabel={t("settings.v2.activity.historyTableAria")}
        columns={columns}
        rows={visibleJournals}
        groups={groups}
        getRowId={(journal) => journal.operation_id}
        selectedIds={selectedId ? [selectedId] : []}
        selectionMode="single"
        onSelectionChange={(ids) => { const journal = visibleJournals.find((item) => item.operation_id === ids[0]); if (journal) openJournalPane(journal); }}
        onActivate={openJournalPane}
        empty={<EmptyState summary={t("runtime.activity.emptyHistory")} actionLabel={t("settings.v2.activity.showAllBtn")} onAction={() => { setHistoryFilter("all"); setHistorySearch(""); }} />}
        rowActions={(journal) => journal.status === "committed" && journal.steps.length > 0 ? <ActionButton size="sm" variant="ghost" onClick={() => { setUndoError(null); setConfirmUndoId(journal.operation_id); }}>{t("common.chipGrid.undo")}</ActionButton> : null}
        contextMenu={(rows) => {
          const journal = rows[0];
          if (!journal) return [];
          return [
            { label: t("settings.v2.activity.viewJournal"), icon: "logs", action: () => openJournalPane(journal) },
            { label: t("settings.v2.activity.copyOpId"), icon: "copy", action: () => void navigator.clipboard.writeText(journal.operation_id).catch(() => undefined) },
            ...(journal.status === "committed" && journal.steps.length > 0 ? [{ label: t("runtime.activity.rollbackConfirm"), icon: "restore" as const, danger: true, dividerBefore: true, action: () => { setUndoError(null); setConfirmUndoId(journal.operation_id); } }] : []),
          ];
        }}
      />
      {remainingCount > 0 ? <div className="act-more-row"><ActionButton size="sm" variant="ghost" onClick={() => setVisibleDays((days) => days + 3)}>{t("runtime.activity.loadEarlier", { count: remainingCount })}</ActionButton></div> : null}
      <ConfirmDialog open={Boolean(confirmUndoId)} danger title={t("runtime.activity.rollbackDialogTitle")} items={confirmUndoId ? [confirmUndoId] : []} consequence={t("runtime.activity.rollbackConsequence")} confirmLabel={t("common.chart.journal.rollback")} busy={Boolean(confirmUndoId) && busyKey === `undo:${confirmUndoId}`} error={undoError} onConfirm={() => { if (confirmUndoId) void rollback(confirmUndoId); }} onCancel={() => { setConfirmUndoId(null); setUndoError(null); }} />
    </EdgeView>
  );
}
