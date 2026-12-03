import { useId, useState } from "react";
import type { ProbeTrendPoint, SSHHostProbe } from "../api/types";
import { useI18n } from "../i18n";
import { formatNetRate, formatRemoteBytes } from "../workspaces/sshFormatting";

export interface HostNetTrafficChartProps {
  probe: SSHHostProbe;
  hostName: string;
}

/**
 * 远程主机实时上下行流量面积图（下行 ↓ / 上行 ↑ 双序列静态响应式 SVG）：
 * 支持悬停读取时间点速率，并显示网卡累计总收发字节。
 */
export function HostNetTrafficChart({ probe, hostName }: HostNetTrafficChartProps) {
  const { t } = useI18n();
  const gradId = useId().replace(/:/g, "");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const rawPoints: ProbeTrendPoint[] =
    probe.history && probe.history.length > 0
      ? probe.history
      : [
          {
            cpu_pct: probe.cpu_pct,
            mem_pct: probe.mem_pct,
            net_rx_bps: probe.net_rx_bps ?? 0,
            net_tx_bps: probe.net_tx_bps ?? 0,
          },
          {
            cpu_pct: probe.cpu_pct,
            mem_pct: probe.mem_pct,
            net_rx_bps: probe.net_rx_bps ?? 0,
            net_tx_bps: probe.net_tx_bps ?? 0,
          },
        ];

  const series = rawPoints.length === 1 ? [rawPoints[0], rawPoints[0]] : rawPoints;
  const rxValues = series.map((p) => Math.max(0, Number(p.net_rx_bps ?? p.rx_bps ?? 0)));
  const txValues = series.map((p) => Math.max(0, Number(p.net_tx_bps ?? p.tx_bps ?? 0)));
  const peak = Math.max(1024, ...rxValues, ...txValues);

  const width = 461;
  const height = 109;
  const padX = 5;
  const padTop = 9;
  const padBot = 9;
  const innerW = width - padX * 2;
  const innerH = height - padTop - padBot;

  const buildPath = (vals: number[]) => {
    const pts = vals.map((v, idx) => ({
      x: padX + (idx / Math.max(1, vals.length - 1)) * innerW,
      y: padTop + (1 - Math.min(1, v / peak)) * innerH,
      v,
    }));
    const line = pts.map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(" ");
    const area = `${line} L ${pts[pts.length - 1].x.toFixed(1)} ${(height - padBot).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(height - padBot).toFixed(1)} Z`;
    return { pts, line, area };
  };

  const rx = buildPath(rxValues);
  const tx = buildPath(txValues);
  const activeIdx = hoverIdx !== null && hoverIdx >= 0 && hoverIdx < series.length ? hoverIdx : series.length - 1;

  return (
    <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
      <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
        <div className="toolbar-row">
          <strong>{t("common.chart.netThroughput")}</strong>
          <span className="collection-note tabular-nums">
            {t("common.chart.netInbound", { rate: formatNetRate(rx.pts[activeIdx]?.v ?? probe.net_rx_bps) })} ·{" "}
            {t("common.chart.netOutbound", { rate: formatNetRate(tx.pts[activeIdx]?.v ?? probe.net_tx_bps) })}
          </span>
        </div>
        <span className="collection-note tabular-nums">
          {t("common.chart.netTotalRx", { total: probe.net_rx_total_bytes ? formatRemoteBytes(probe.net_rx_total_bytes) : "—" })} ·{" "}
          {t("common.chart.netTotalTx", { total: probe.net_tx_total_bytes ? formatRemoteBytes(probe.net_tx_total_bytes) : "—" })}
        </span>
      </div>

      <div
        className="ssh-net-chart-box"
        aria-label={t("common.chart.netAria", { host: hostName })}
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          setHoverIdx(Math.round(ratio * (series.length - 1)));
        }}
      >
        <svg className="ssh-sparkline-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id={`net-rx-${gradId}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-blue)" stopOpacity="0.24" />
              <stop offset="100%" stopColor="var(--chart-blue)" stopOpacity="0.01" />
            </linearGradient>
            <linearGradient id={`net-tx-${gradId}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-teal)" stopOpacity="0.22" />
              <stop offset="100%" stopColor="var(--chart-teal)" stopOpacity="0.01" />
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
          <path d={rx.area} fill={`url(#net-rx-${gradId})`} />
          <path d={tx.area} fill={`url(#net-tx-${gradId})`} />
          <path d={rx.line} fill="none" stroke="var(--chart-blue)" strokeWidth="1.75" strokeLinecap="round" />
          <path d={tx.line} fill="none" stroke="var(--chart-teal)" strokeWidth="1.75" strokeLinecap="round" />
          {hoverIdx !== null ? (
            <line
              x1={rx.pts[activeIdx].x}
              y1={padTop}
              x2={rx.pts[activeIdx].x}
              y2={height - padBot}
              stroke="var(--color-border)"
              strokeWidth="1"
            />
          ) : null}
          <circle cx={rx.pts[activeIdx].x} cy={rx.pts[activeIdx].y} r="2.7" fill="var(--chart-blue)" />
          <circle cx={tx.pts[activeIdx].x} cy={tx.pts[activeIdx].y} r="2.7" fill="var(--chart-teal)" />
        </svg>
      </div>
    </div>
  );
}
