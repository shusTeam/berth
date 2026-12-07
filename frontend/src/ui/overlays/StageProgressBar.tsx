import { useI18n } from "../../i18n";

export function StageProgressBar({
  total,
  done,
  active = 0,
  warn = 0,
  label,
}: {
  total: number;
  done: number;
  active?: number;
  warn?: number;
  label?: string;
}) {
  const { t } = useI18n();
  const safeTotal = Math.max(total, 1);
  const okPct = Math.min(100, (done / safeTotal) * 100);
  const actPct = Math.min(100 - okPct, (active / safeTotal) * 100);
  const warnPct = Math.min(100 - okPct - actPct, (warn / safeTotal) * 100);
  return (
    <div className="ui-stage-progress" role="status" aria-live="polite">
      <div className="ui-stage-progress-head">
        <span>{label ?? t("common.progress.defaultLabel")}</span>
        <span className="tabular-nums">
          {done} / {total}
        </span>
      </div>
      <div className="ui-stage-progress-bar" aria-hidden="true">
        {okPct > 0 ? <span className="ui-stage-progress-seg" data-tone="ok" style={{ width: `${okPct.toFixed(1)}%` }} /> : null}
        {actPct > 0 ? <span className="ui-stage-progress-seg" data-tone="active" style={{ width: `${actPct.toFixed(1)}%` }} /> : null}
        {warnPct > 0 ? <span className="ui-stage-progress-seg" data-tone="warn" style={{ width: `${warnPct.toFixed(1)}%` }} /> : null}
      </div>
    </div>
  );
}
