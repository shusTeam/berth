import { useI18n } from "../../i18n";
import { SegMeter } from "./SegMeter";

export type ReadoutTone = "auto" | "ok" | "warn" | "danger" | "muted";

function numericValue(value: number | string | null): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function autoTone(value: number | string | null, meter: number | null | undefined): Exclude<ReadoutTone, "auto"> | undefined {
  const basis = meter !== undefined ? meter : numericValue(value);
  if (basis == null || !Number.isFinite(basis)) {
    return value == null || meter === null ? "muted" : undefined;
  }
  if (basis >= 90) return "danger";
  if (basis >= 80) return "warn";
  return undefined;
}

export function Readout({
  value,
  unit,
  meter,
  tone = "auto",
  align = "right",
}: {
  value: number | string | null;
  unit?: string;
  meter?: number | null;
  tone?: ReadoutTone;
  align?: "left" | "right";
}) {
  const { t } = useI18n();
  const resolvedTone = tone === "auto" ? autoTone(value, meter) : tone;
  const unknown = value == null;

  return (
    <span className="ui-readout" data-tone={resolvedTone} data-align={align}>
      <span className="ui-readout-value" data-unknown={unknown ? "true" : undefined}>
        <span className="ui-readout-number">{unknown ? t("common.unknown") : value}</span>
        {!unknown && unit ? <span className="ui-readout-unit">{unit}</span> : null}
      </span>
      {meter !== undefined ? <SegMeter value={meter} /> : <span className="ui-readout-meter-empty" aria-hidden="true" />}
    </span>
  );
}
