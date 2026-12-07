import { useI18n } from "../../i18n";

export type PerfGraphTone = "ok" | "warn" | "danger" | "muted";

export interface PerfGraphCulprit {
  id: string;
  label?: string;
  cpuPct?: number;
  ioBps?: number | null;
}

export interface PerfGraphPoint {
  ts: number;
  value: number | null;
  culprits?: PerfGraphCulprit[];
}

export interface PerfSegment {
  pointsAttr: string;
  polygonAttr: string;
}

export interface PerfGapRect {
  xStart: number;
  xEnd: number;
}

export interface PerfSegmentResult {
  segments: PerfSegment[];
  gaps: PerfGapRect[];
  latestCulprits: PerfGraphCulprit[];
}

function clampMetric(value: number, maxValue: number): number {
  const ceil = maxValue > 0 && Number.isFinite(maxValue) ? maxValue : 100;
  return Number.isFinite(value) ? Math.max(0, Math.min(ceil, value)) : 0;
}

function mapY(value: number, maxValue: number): number {
  const ceil = maxValue > 0 && Number.isFinite(maxValue) ? maxValue : 100;
  return 51 - (clampMetric(value, ceil) / ceil) * 49;
}

function mapX(ts: number, minTs: number, span: number): number {
  const ratio = (ts - minTs) / span;
  return Math.max(0, Math.min(300, ratio * 300));
}

function flushSegment(
  current: Array<{ x: number; y: number }>,
  singleTotalNoBounds: boolean,
  segments: PerfSegment[],
) {
  if (current.length === 0) return;
  let pts = current;
  if (current.length === 1) {
    const only = current[0];
    pts = singleTotalNoBounds
      ? [{ x: 0, y: only.y }, { x: 300, y: only.y }]
      : [{ x: Math.max(0, only.x - 1.5), y: only.y }, { x: Math.min(300, only.x + 1.5), y: only.y }];
  }
  const coords = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`);
  const firstX = pts[0].x.toFixed(1);
  const lastX = pts[pts.length - 1].x.toFixed(1);
  segments.push({
    pointsAttr: coords.join(" "),
    polygonAttr: `${firstX},51 ${coords.join(" ")} ${lastX},51`,
  });
}

/**
 * 按真实时间戳把历史序列切分为多段折线与断档区间（null / 非有限值打断折线，禁止按数组下标等距绘制，ADR 0053）。
 */
export function buildPerfSegments(
  points: readonly PerfGraphPoint[],
  fromTs?: number,
  toTs?: number,
  maxValue = 100,
): PerfSegmentResult {
  if (points.length === 0) {
    return { segments: [], gaps: [], latestCulprits: [] };
  }
  const sorted = [...points].sort((a, b) => a.ts - b.ts);
  const hasExplicitBounds = fromTs != null && Number.isFinite(fromTs) && toTs != null && Number.isFinite(toTs);
  const minTs = fromTs != null && Number.isFinite(fromTs) ? fromTs : sorted[0].ts;
  const rawMaxTs = toTs != null && Number.isFinite(toTs) ? toTs : sorted[sorted.length - 1].ts;
  const span = Math.max(1e-6, rawMaxTs - minTs);

  const segments: PerfSegment[] = [];
  const gaps: PerfGapRect[] = [];
  let current: Array<{ x: number; y: number }> = [];
  let latestCulprits: PerfGraphCulprit[] = [];
  let lastValidX: number | null = null;
  let inGap = false;
  let gapStartX: number | null = null;
  let lastNullX: number | null = null;

  for (const pt of sorted) {
    if (pt.culprits && pt.culprits.length > 0) {
      latestCulprits = pt.culprits;
    }
    const x = mapX(pt.ts, minTs, span);
    if (pt.value != null && Number.isFinite(pt.value)) {
      if (inGap) {
        const x0 = gapStartX ?? x;
        if (x > x0) gaps.push({ xStart: x0, xEnd: x });
        inGap = false;
        gapStartX = null;
        lastNullX = null;
      }
      current.push({ x, y: mapY(pt.value, maxValue) });
      lastValidX = x;
    } else {
      flushSegment(current, sorted.length === 1 && !hasExplicitBounds, segments);
      current = [];
      if (!inGap) {
        inGap = true;
        gapStartX = lastValidX ?? x;
      }
      lastNullX = x;
    }
  }

  flushSegment(current, sorted.length === 1 && !hasExplicitBounds, segments);

  if (inGap && gapStartX != null) {
    const x1 = toTs != null && Number.isFinite(toTs) ? 300 : (lastNullX ?? gapStartX);
    if (x1 > gapStartX) gaps.push({ xStart: gapStartX, xEnd: x1 });
  }

  return { segments, gaps, latestCulprits };
}

function legacySegments(series: readonly number[], maxValue: number): PerfSegment[] {
  const clean = series.filter((value) => Number.isFinite(value)).map((v) => clampMetric(v, maxValue));
  if (clean.length === 0) return [];
  const values = clean.length === 1 ? [clean[0], clean[0]] : clean;
  const coords = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * 300;
      const y = mapY(value, maxValue);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return [{ pointsAttr: coords, polygonAttr: `0,51 ${coords} 300,51` }];
}

export function PerfGraph({
  title,
  value,
  unit,
  series,
  points,
  fromTs,
  toTs,
  maxValue = 100,
  gapLabel,
  culprits,
  tone,
  threshold,
  footerStart,
  footerEnd,
}: {
  title: string;
  value: number | string | null;
  unit?: string;
  series?: readonly number[];
  points?: readonly PerfGraphPoint[];
  fromTs?: number;
  toTs?: number;
  maxValue?: number;
  gapLabel?: string;
  culprits?: readonly PerfGraphCulprit[];
  tone?: PerfGraphTone;
  threshold?: number;
  footerStart?: string;
  footerEnd?: string;
}) {
  const { t } = useI18n();
  const segmented = points ? buildPerfSegments(points, fromTs, toTs, maxValue) : null;
  const segments = segmented ? segmented.segments : legacySegments(series ?? [], maxValue);
  const gaps = segmented ? segmented.gaps : [];
  const activeCulprits = culprits && culprits.length > 0 ? culprits : (segmented?.latestCulprits ?? []);
  const thresholdY = threshold == null ? null : mapY(threshold, maxValue);

  return (
    <section className="ui-perf-graph" data-tone={tone} aria-label={title}>
      <header className="ui-perf-graph-head">
        <span className="ui-perf-graph-title">{title}</span>
        <span className="ui-perf-graph-value">
          {value == null ? t("common.unknown") : value}
          {value != null && unit ? <small>{unit}</small> : null}
        </span>
      </header>
      <div className="ui-perf-graph-plot">
        {segments.length > 0 || gaps.length > 0 ? (
          <svg viewBox="0 0 300 51" preserveAspectRatio="none" aria-hidden="true">
            {gaps.map((gap, index) => (
              <g key={`gap-${index}`}>
                <rect
                  x={gap.xStart.toFixed(1)}
                  y="0"
                  width={Math.max(1, gap.xEnd - gap.xStart).toFixed(1)}
                  height="51"
                  className="ui-perf-graph-gap"
                />
                <line x1={gap.xStart.toFixed(1)} x2={gap.xStart.toFixed(1)} y1="0" y2="51" className="ui-perf-graph-gap-edge" />
                <line x1={gap.xEnd.toFixed(1)} x2={gap.xEnd.toFixed(1)} y1="0" y2="51" className="ui-perf-graph-gap-edge" />
              </g>
            ))}
            {segments.map((seg, index) => (
              <g key={`seg-${index}`}>
                <polygon points={seg.polygonAttr} className="ui-perf-graph-area" />
                <polyline points={seg.pointsAttr} className="ui-perf-graph-line" />
              </g>
            ))}
            {thresholdY != null ? (
              <line
                x1="0"
                x2="300"
                y1={thresholdY}
                y2={thresholdY}
                className="ui-perf-graph-threshold"
              />
            ) : null}
          </svg>
        ) : null}
        {gaps.length > 0 && gapLabel ? (
          <span className="ui-perf-graph-gap-tag">{gapLabel}</span>
        ) : null}
      </div>
      <footer className="ui-perf-graph-foot">
        <span>{footerStart ?? ""}</span>
        <span>{footerEnd ?? ""}</span>
      </footer>
      {activeCulprits.length > 0 ? (
        <div className="ui-perf-graph-culprits">
          {activeCulprits.slice(0, 3).map((item) => (
            <span key={item.id} className="ui-perf-graph-culprit">
              <span>{item.label ?? item.id}</span>
              {item.cpuPct != null ? <span>{Math.round(item.cpuPct)}%</span> : null}
            </span>
          ))}
        </div>
      ) : null}
    </section>
  );
}
