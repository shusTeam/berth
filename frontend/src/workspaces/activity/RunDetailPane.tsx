import { useEffect, useRef, useState } from "react";
import { actionApi, berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../../api/client";
import type { ActionRun, LogLine } from "../../api/actions";
import { useI18n } from "../../i18n";
import { ActionButton } from "../../ui/buttons";
import { SearchField, Switch } from "../../ui/form";
import { CopyPill, StatusBadge } from "../../ui/readouts";
import { ConfirmDialog, Tooltip } from "../../ui/overlays";
import { FEEDBACK_MS } from "../../ui/tokens";
import { translateRunStatus } from "./activityUtils";

export function RunDetailPane({
  run,
  isPopout,
  onError,
}: {
  run: ActionRun;
  isPopout: boolean;
  onError: (err: StructuredUIError | null) => void;
}) {
  const { t } = useI18n();
  const [lines, setLines] = useState<LogLine[]>([]);
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  const [copiedError, setCopiedError] = useState(false);
  const [undoConfirmOpen, setUndoConfirmOpen] = useState(false);
  const [undoError, setUndoError] = useState<StructuredUIError | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const outputRef = useRef<HTMLPreElement>(null);
  const st = translateRunStatus(run.status, t);

  useEffect(() => {
    let active = true;
    let cursor = 0;
    let reading = false;
    let pending = false;
    setLines([]);
    const read = async () => {
      pending = true;
      if (reading) return;
      reading = true;
      try {
        while (active && pending) {
          pending = false;
          const page = await actionApi.logs(run.run_id, cursor);
          if (!active || page.next_cursor <= cursor) continue;
          cursor = page.next_cursor;
          const rows = page.lines ?? [];
          pending ||= rows.length === 100;
          setLines((current) => [...current, ...rows].slice(-6000));
        }
      } catch {
        // 任务可能在窗口打开后才发布第一条日志。
      } finally {
        reading = false;
      }
    };
    const off = onDesktopEvent<{ run_id: string }>("job:log", (event) => {
      if (event.run_id === run.run_id) void read();
    });
    void read();
    return () => {
      active = false;
      off();
    };
  }, [run.run_id]);

  useEffect(() => {
    if (follow && outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [lines, follow]);

  const filtered = query ? lines.filter((line) => line.text.toLowerCase().includes(query.toLowerCase())) : lines;

  return (
    <div className="act-run-detail">
      <div className="act-detail-toolbar">
        <Tooltip label={run.title}><strong className="act-ellipsis">{run.title}</strong></Tooltip>
        <StatusBadge tone={st.tone} label={st.label} />
        <CopyPill label={run.run_id.slice(0, 8)} value={run.run_id} />
        <span className="act-toolbar-spacer" />
        {run.status === "running" ? (
          <ActionButton
            size="sm"
            variant="danger"
            busy={busyAction === "cancel"}
            onClick={() => {
              setBusyAction("cancel");
              onError(null);
              void actionApi.cancel(run.run_id).catch((err) => onError(classifyError(err as Error))).finally(() => setBusyAction(null));
            }}
          >{t("runtime.activity.cancelRunBtn")}</ActionButton>
        ) : null}
        {run.undoable && run.journal_id ? (
          <ActionButton size="sm" variant="ghost" onClick={() => { setUndoError(null); setUndoConfirmOpen(true); }}>{t("runtime.activity.catRollback")}</ActionButton>
        ) : run.journal_id ? (
          <ActionButton size="sm" variant="ghost" disabled disabledReason={run.status === "running" ? t("runtime.activity.rollbackRunRunning") : t("runtime.activity.rollbackRunUnavailable")}>{t("runtime.activity.catRollback")}</ActionButton>
        ) : null}
        {!isPopout ? (
          <ActionButton size="sm" variant="ghost" onClick={() => { onError(null); void actionApi.show(run.run_id).catch((err) => onError(classifyError(err as Error))); }}>{t("runtime.activity.popoutRunBtn")}</ActionButton>
        ) : null}
      </div>

      <ConfirmDialog
        open={undoConfirmOpen && Boolean(run.undoable && run.journal_id)}
        danger
        title={t("runtime.activity.rollbackRunDialogTitle")}
        items={run.journal_id ? [run.journal_id] : []}
        consequence={t("runtime.activity.rollbackRunConsequence")}
        confirmLabel={t("common.chart.journal.rollback")}
        busy={busyAction === "rollback"}
        error={undoError}
        onConfirm={() => {
          const journalId = run.journal_id;
          if (!journalId) return;
          setBusyAction("rollback");
          setUndoError(null);
          onError(null);
          void berthApi.rollbackJournal(journalId).then(() => setUndoConfirmOpen(false)).catch((err) => setUndoError(classifyError(err as Error))).finally(() => setBusyAction(null));
        }}
        onCancel={() => { setUndoConfirmOpen(false); setUndoError(null); }}
      />

      {(run.steps ?? []).length > 0 ? (
        <div className="act-step-list">
          {(run.steps ?? []).map((step, index) => (
            <div key={step.id} className="act-step-row" data-status={step.status}>
              <Tooltip label={step.title.length > 32 ? `${index + 1}. ${step.title}` : undefined}>
                <span className="act-step-main"><strong>{index + 1}. {step.title}</strong></span>
              </Tooltip>
              <span className="act-step-duration tabular-nums">{step.status === "skipped" ? t("runtime.activity.stepSkipped") : step.duration_ms ? `${(step.duration_ms / 1000).toFixed(1)}s` : step.status}</span>
            </div>
          ))}
        </div>
      ) : null}

      {(run.compact_error ?? []).length > 0 ? (
        <div className="act-error-box">
          <div className="act-detail-toolbar">
            <strong>{t("runtime.activity.errorSummary")}</strong>
            <span className="act-toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={() => {
              onError(null);
              void navigator.clipboard.writeText((run.compact_error ?? []).join("\n")).then(() => {
                setCopiedError(true);
                window.setTimeout(() => setCopiedError(false), FEEDBACK_MS.copied);
              }).catch((err) => onError(classifyError(err as Error)));
            }}>{copiedError ? t("runtime.activity.copiedBtn") : t("runtime.activity.copyErrorBtn")}</ActionButton>
          </div>
          <pre className="act-log-terminal">{(run.compact_error ?? []).join("\n")}</pre>
        </div>
      ) : null}

      <div className="act-detail-toolbar">
        <SearchField label={t("runtime.activity.filterLogsLabel")} value={query} onChange={setQuery} placeholder={t("common.log.filterPlaceholder")} />
        <span className="ui-switch-inline">
          <span className="act-follow-label">{t("runtime.activity.followLogs")}</span>
          <Switch label={t("runtime.activity.followLogs")} checked={follow} onChange={setFollow} />
        </span>
      </div>
      <pre ref={outputRef} className="act-log-terminal act-output" tabIndex={0}>
        {filtered.length > 0 ? filtered.map((line) => (line.stream === "stderr" ? `[stderr] ${line.text}` : line.text)).join("\n") : run.error || t("runtime.activity.waitingLogs")}
      </pre>
    </div>
  );
}
