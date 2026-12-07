import { useI18n } from "../../i18n";

export function SegMeter({
  value,
  segments = 10,
  warnAt = 80,
  dangerAt = 90,
}: {
  value: number | null;
  segments?: number;
  warnAt?: number;
  dangerAt?: number;
}) {
  const { t } = useI18n();
  const count = Math.max(1, Math.round(segments));
  const clamped = value == null || !Number.isFinite(value) ? null : Math.max(0, Math.min(100, value));
  const litCount = clamped == null ? 0 : Math.round((clamped / 100) * count);
  const hotStart = Math.max(0, count - 2);

  return (
    <span
      className="ui-seg-meter"
      role="progressbar"
      aria-label={t("common.v2.segMeter.aria")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped == null ? undefined : Math.round(clamped)}
      aria-valuetext={clamped == null ? t("common.unknown") : undefined}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
    >
      {Array.from({ length: count }, (_, index) => {
        const lit = index < litCount;
        const hot = lit && index >= hotStart && clamped != null && clamped >= warnAt;
        const tone = hot ? (clamped != null && clamped >= dangerAt ? "danger" : "warn") : undefined;
        return <span key={index} className="ui-seg-meter-cell" data-on={lit ? "true" : undefined} data-tone={tone} />;
      })}
    </span>
  );
}
