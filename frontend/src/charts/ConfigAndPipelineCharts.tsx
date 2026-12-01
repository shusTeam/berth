import type { JournalEntry, RestoreStage } from "../api/types";
import { ActionButton, StageProgressBar, StatusBadge } from "../ui/primitives";

export function RestorePipelineGraph({ stages }: { stages: RestoreStage[] }) {
  const toneOf = (st: RestoreStage["status"]): "ok" | "starting" | "info" | "danger" | "neutral" => {
    if (st === "done") return "ok";
    if (st === "ready") return "info";
    if (st === "failed") return "danger";
    return "neutral";
  };

  const statusText = (st: RestoreStage["status"]) => {
    if (st === "done") return "已完成";
    if (st === "ready") return "可执行";
    if (st === "failed") return "失败";
    if (st === "skipped") return "跳过";
    return "待定";
  };

  const doneCnt = stages.filter((s) => s.status === "done" || s.status === "skipped").length;
  const failCnt = stages.filter((s) => s.status === "failed").length;

  return (
    <div className="skel-row-stack">
      {stages.length > 0 ? (
        <StageProgressBar total={stages.length} done={doneCnt} warn={failCnt} label="新设备恢复阶段" />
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
  const shown = journals.slice(0, 12);

  if (shown.length === 0) {
    return <span style={{ color: "var(--color-muted)" }}>暂无本地变更操作记录</span>;
  }

  return (
    <div className="sunken-groove">
      {shown.map((j) => {
        const tone = j.status === "committed" ? "ok" : j.status === "rolled_back" ? "info" : "danger";
        const statusText =
          j.status === "committed" ? "已提交" : j.status === "rolled_back" ? "已回滚" : "回滚异常";
        return (
          <div key={j.operation_id} className="groove-row">
            <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-1)", minWidth: 0 }}>
              <div className="toolbar-row">
                <StatusBadge tone={tone} label={statusText} />
                <strong>{j.operation}</strong>
                <span className="tabular-nums" style={{ fontSize: "var(--font-body)", color: "var(--color-muted)" }}>
                  {j.steps.length} 步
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
                逆序回滚
              </ActionButton>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
