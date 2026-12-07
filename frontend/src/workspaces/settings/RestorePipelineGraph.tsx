import type { RestoreStage } from "../../api/types";
import { StatusBadge } from "../../ui/readouts";
import { StageProgressBar } from "../../ui/overlays";
import { useI18n } from "../../i18n";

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
              <code className="set-muted tabular-nums">0{idx + 1}</code>
              <strong>{st.label}</strong>
              {st.detail ? (
                <span className="set-muted">{st.detail}</span>
              ) : null}
            </div>
            <StatusBadge tone={toneOf(st.status)} label={statusText(st.status)} />
          </div>
        ))}
      </div>
    </div>
  );
}
