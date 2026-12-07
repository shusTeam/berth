export function MeterRow({
  label,
  pct,
  valueText,
  tone,
  warnAt = 80,
  dangerAt = 90,
}: {
  label: string;
  pct: number;
  valueText: string;
  tone?: "accent" | "ok" | "warn" | "danger";
  warnAt?: number;
  dangerAt?: number;
}) {
  const safePct = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  const resolvedTone = tone ?? (safePct >= dangerAt ? "danger" : safePct >= warnAt ? "warn" : undefined);
  return (
    <div className="ui-meter-row">
      <span className="ui-meter-label">{label}</span>
      <div
        className="ui-meter-track"
        role="progressbar"
        aria-label={label}
        aria-valuenow={Math.round(safePct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span className="ui-meter-fill" data-tone={resolvedTone} style={{ transform: `translateX(${(safePct - 100).toFixed(1)}%)` }} />
      </div>
      <span className="ui-meter-value tabular-nums">{valueText}</span>
    </div>
  );
}
