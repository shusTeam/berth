import { useI18n } from "../../i18n";

export type HeatCellTone = "none" | "mid" | "warn" | "danger" | "muted";

function resolveHeatTone(
  value: number | string | null,
  tone: HeatCellTone | undefined,
  intensityPct: number | undefined,
): HeatCellTone {
  if (tone) return tone;
  if (value == null) return "muted";
  const pct = intensityPct ?? (typeof value === "number" ? value : Number(value));
  if (!Number.isFinite(pct)) return "none";
  if (pct >= 90) return "danger";
  if (pct >= 75) return "warn";
  if (pct >= 25) return "mid";
  return "none";
}

/** 等宽右对齐热力读数格，用于本机进程表等高频密集数值列（低/中/警告/高危四档）。 */
export function HeatCell({
  value,
  unit,
  tone,
  intensityPct,
  className,
}: {
  value: number | string | null;
  unit?: string;
  tone?: HeatCellTone;
  intensityPct?: number;
  className?: string;
}) {
  const { t } = useI18n();
  const activeTone = resolveHeatTone(value, tone, intensityPct);
  const unknown = value == null;

  return (
    <span
      className={className ? `ui-heat-cell ${className}` : "ui-heat-cell"}
      data-tone={activeTone}
      data-unknown={unknown ? "true" : undefined}
    >
      {unknown ? (
        t("common.unknown")
      ) : (
        <>
          <span>{value}</span>
          {unit ? <small className="ui-heat-cell-unit">{unit}</small> : null}
        </>
      )}
    </span>
  );
}
