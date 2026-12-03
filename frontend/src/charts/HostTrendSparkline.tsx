import { useId, useState } from "react";
import type { ProbeTrendPoint } from "../api/types";
import { useI18n } from "../i18n";

export interface HostTrendSparklineProps {
  points?: ProbeTrendPoint[];
  field: "cpu_pct" | "mem_pct";
  fallbackValue?: number;
  tone?: "blue" | "green" | "orange" | "red" | "teal";
  label: string;
}

function resolveColor(tone: HostTrendSparklineProps["tone"], latest: number): string {
  if (latest >= 90) return "var(--color-danger)";
  if (latest >= 78) return "var(--color-warn)";
  switch (tone) {
    case "green":
      return "var(--chart-green)";
    case "orange":
      return "var(--chart-orange)";
    case "red":
      return "var(--chart-red)";
    case "teal":
      return "var(--chart-teal)";
    default:
      return "var(--chart-blue)";
  }
}

/**
 * 远程主机实时趋势面积迷你折线图（纯静态响应式 SVG，无空闲重绘定时器）：
 * 支持悬停读取任意采样点数值，适配浅色与深色语义色板。
 */
export function HostTrendSparkline({
  points,
  field,
  fallbackValue = 0,
  tone = "blue",
  label,
}: HostTrendSparklineProps) {
  const { t } = useI18n();
  const gradId = useId().replace(/:/g, "");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const rawValues = (points && points.length > 0)
    ? points.map((p) => Math.max(0, Math.min(100, Number(p[field]) || 0)))
    : [Math.max(0, Math.min(100, fallbackValue)), Math.max(0, Math.min(100, fallbackValue))];

  const values = rawValues.length === 1 ? [rawValues[0], rawValues[0]] : rawValues;
  const latest = values[values.length - 1] ?? 0;
  const stroke = resolveColor(tone, latest);

  const width = 181;
  const height = 43;
  const padX = 3;
  const padTop = 5;
  const padBot = 5;
  const innerW = width - padX * 2;
  const innerH = height - padTop - padBot;

  const coords = values.map((v, idx) => {
    const x = padX + (idx / Math.max(1, values.length - 1)) * innerW;
    const y = padTop + (1 - v / 100) * innerH;
    return { x, y, v };
  });

  const lineD = coords
    .map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
    .join(" ");
  const areaD = `${lineD} L ${coords[coords.length - 1].x.toFixed(1)} ${(height - padBot).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(height - padBot).toFixed(1)} Z`;

  const activeIndex = hoverIdx !== null && hoverIdx >= 0 && hoverIdx < coords.length ? hoverIdx : coords.length - 1;
  const activePt = coords[activeIndex];

  return (
    <div
      className="ssh-sparkline-box"
      aria-label={t("common.chart.sparklineAria", { label, pct: Math.round(latest) })}
      onMouseLeave={() => setHoverIdx(null)}
      onMouseMove={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        if (rect.width <= 0) return;
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        setHoverIdx(Math.round(ratio * (coords.length - 1)));
      }}
    >
      <svg
        className="ssh-sparkline-svg"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={`spark-${gradId}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity="0.24" />
            <stop offset="100%" stopColor={stroke} stopOpacity="0.01" />
          </linearGradient>
        </defs>
        <line
          x1={padX}
          y1={padTop + innerH * 0.5}
          x2={width - padX}
          y2={padTop + innerH * 0.5}
          stroke="var(--chart-grid)"
          strokeWidth="1"
          strokeDasharray="3 3"
        />
        <path d={areaD} fill={`url(#spark-${gradId})`} />
        <path d={lineD} fill="none" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
        {hoverIdx !== null ? (
          <line
            x1={activePt.x}
            y1={padTop}
            x2={activePt.x}
            y2={height - padBot}
            stroke="var(--color-border)"
            strokeWidth="1"
          />
        ) : null}
        <circle cx={activePt.x} cy={activePt.y} r="2.6" fill={stroke} />
      </svg>
      {hoverIdx !== null ? (
        <span className="ssh-sparkline-readout tabular-nums">
          {Math.round(activePt.v)}%
        </span>
      ) : null}
    </div>
  );
}
