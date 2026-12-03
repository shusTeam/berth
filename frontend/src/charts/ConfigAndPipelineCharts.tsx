import type { JournalEntry, RestoreStage } from "../api/types";
import { useI18n } from "../i18n";
import { ActionButton, StageProgressBar, StatusBadge } from "../ui/primitives";

export function RestorePipelineGraph({ stages }: { stages: RestoreStage[] }) {
  const { t } = useI18n();
  const toneOf = (st: RestoreStage["status"]): "ok" | "starting" | "info" | "danger" | "neutral" => {
    if (st === "done") return "ok";
    if (st === "ready") return "info";
    if (st === "failed") return "danger";
    return "neutral";
  };

  const statusText = (st: RestoreStage["status"]) => {
    if (st === "done") return t("common.chart.stage.done");
    if (st === "ready") return t("common.chart.stage.ready");
    if (st === "failed") return t("common.chart.stage.failed");
    if (st === "skipped") return t("common.chart.stage.skipped");
    return t("common.chart.stage.pending");
  };

  const doneCnt = stages.filter((s) => s.status === "done" || s.status === "skipped").length;
  const failCnt = stages.filter((s) => s.status === "failed").length;

  return (
    <div className="skel-row-stack">
      {stages.length > 0 ? (
        <StageProgressBar total={stages.length} done={doneCnt} warn={failCnt} label={t("common.chart.restoreProgress")} />
      ) : null}
      <div className="sunken-groove">
        {stages.map((st, idx) => (
          <div key={st.id} className="groove-row">
            <div className="toolbar-row">
              <code style={{ color: "var(--color-muted)" }}>0{idx + 1}</code>
              <strong>{st.label}</strong>
              {st.detail ? (
                <span style={{ fontSize: "var(--font-body)", color: "var(--color-muted)" }}>{st.detail}</span>
              ) : null}
            </div>
            <StatusBadge tone={toneOf(st.status)} label={statusText(st.status)} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function JournalTimelineChart({
  journals,
  onRollback,
}: {
  journals: JournalEntry[];
  onRollback: (entry: JournalEntry) => void;
}) {
  const { t } = useI18n();
  const shown = journals.slice(0, 12);

  if (shown.length === 0) {
    return <span style={{ color: "var(--color-muted)" }}>{t("common.chart.noJournals")}</span>;
  }

  return (
    <div className="sunken-groove">
      {shown.map((j) => {
        const tone = j.status === "committed" ? "ok" : j.status === "rolled_back" ? "info" : "danger";
        const statusText =
          j.status === "committed"
            ? t("common.chart.journal.committed")
            : j.status === "rolled_back"
              ? t("common.chart.journal.rolledBack")
              : t("common.chart.journal.rollbackError");
        return (
          <div key={j.operation_id} className="groove-row">
            <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-1)", minWidth: 0 }}>
              <div className="toolbar-row">
                <StatusBadge tone={tone} label={statusText} />
                <strong>{j.operation}</strong>
                <span className="tabular-nums" style={{ fontSize: "var(--font-body)", color: "var(--color-muted)" }}>
                  {t("common.chart.journal.steps", { count: j.steps.length })}
                </span>
              </div>
              <span
                style={{
                  fontSize: "var(--font-body)",
                  color: "var(--color-text)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {j.steps.map((s) => s.summary).join(" → ")}
              </span>
            </div>
            {j.status === "committed" ? (
              <ActionButton size="sm" onClick={() => onRollback(j)}>
                {t("common.chart.journal.rollback")}
              </ActionButton>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
