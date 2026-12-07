import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi } from "../../../api/client";
import type {
  MonitorHistorySeries,
  MonitorHistoryView,
  MonitorHistoryWindow,
  SSHHostProbe,
} from "../../../api/types";
import { t } from "../../../i18n";
import type { PerfGraphCulprit, PerfGraphPoint } from "../../../ui/readouts";

export type HostHistoryField = "cpu_pct" | "mem_pct" | "net_rx_bps" | "net_tx_bps";
export type HostFallbackKind = "cpu" | "mem" | "rx" | "tx";

export interface HostMetricGraphData {
  points: PerfGraphPoint[];
  fromTs?: number;
  toTs?: number;
  maxValue: number;
  gapLabel?: string;
}

function formatGapLabel(maxGapSec: number): string {
  if (maxGapSec >= 3600) {
    return t("ssh.v2.monitor.gapHours", { hours: Math.max(1, Math.round(maxGapSec / 3600)) });
  }
  if (maxGapSec >= 60) {
    return t("ssh.v2.monitor.gapMins", { mins: Math.max(1, Math.round(maxGapSec / 60)) });
  }
  return t("ssh.v2.monitor.gapShort");
}

function fallbackValueOf(
  pt: NonNullable<SSHHostProbe["history"]>[number],
  kind: HostFallbackKind,
): number | null {
  let raw: number | undefined;
  if (kind === "cpu") raw = pt.cpu_pct;
  else if (kind === "mem") raw = pt.mem_pct;
  else if (kind === "rx") raw = pt.net_rx_bps ?? pt.rx_bps;
  else raw = pt.net_tx_bps ?? pt.tx_bps;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function mapCulprits(raw?: MonitorHistorySeries["points"][number]["culprits"]): PerfGraphCulprit[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  return raw.map((c) => ({
    id: c.id,
    cpuPct: c.d_cpu_pct ?? undefined,
    ioBps: c.d_io_bps,
  }));
}

/**
 * 把 RingStore 返回的 MonitorHistorySeries 映射为 PerfGraph 点列与断档徽标；
 * 冷启动尚无历史桶时平滑回退到 probe.history / 当前瞬时值，不伪造断档。
 */
export function buildHostMetricGraphData(
  series: MonitorHistorySeries | undefined,
  view: MonitorHistoryView | null | undefined,
  fieldName: HostHistoryField,
  fallbackProbe: SSHHostProbe | undefined,
  fallbackKind: HostFallbackKind,
): HostMetricGraphData {
  const isRate = fieldName === "net_rx_bps" || fieldName === "net_tx_bps";
  const colIndex = series ? series.fields.indexOf(fieldName) : -1;

  if (series && colIndex >= 0 && series.points.length > 0) {
    const sorted = [...series.points].sort((a, b) => a.ts - b.ts);
    const stepSec = Math.max(1, view?.step_s ?? 2);
    const points: PerfGraphPoint[] = [];
    let maxRate = 1;
    let maxGapSec = 0;
    let lastValidTs: number | null = null;
    let gapStartTs: number | null = null;
    let lastNullTs: number | null = null;
    let inGap = false;

    for (const pt of sorted) {
      const raw = pt.values[colIndex];
      const val = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
      if (val != null) {
        if (isRate && val > maxRate) maxRate = val;
        if (inGap) {
          const span = Math.max(stepSec, pt.ts - (gapStartTs ?? pt.ts));
          if (span > maxGapSec) maxGapSec = span;
          inGap = false;
          gapStartTs = null;
          lastNullTs = null;
        }
        lastValidTs = pt.ts;
      } else {
        if (!inGap) {
          inGap = true;
          gapStartTs = lastValidTs ?? pt.ts;
        }
        lastNullTs = pt.ts;
      }
      const culprits = mapCulprits(pt.culprits);
      points.push(culprits ? { ts: pt.ts, value: val, culprits } : { ts: pt.ts, value: val });
    }

    if (inGap && gapStartTs != null) {
      const endTs = Math.max(view?.to ?? 0, lastNullTs ?? gapStartTs);
      const span = Math.max(stepSec, endTs - gapStartTs);
      if (span > maxGapSec) maxGapSec = span;
    }

    return {
      points,
      fromTs: view?.from,
      toTs: view?.to,
      maxValue: isRate ? maxRate : 100,
      gapLabel: maxGapSec > 0 ? formatGapLabel(maxGapSec) : undefined,
    };
  }

  const history = fallbackProbe?.history ?? [];
  if (history.length > 0) {
    const sliced = history.slice(-41);
    const points: PerfGraphPoint[] = [];
    let maxRate = 1;
    for (let idx = 0; idx < sliced.length; idx += 1) {
      const item = sliced[idx];
      const val = fallbackValueOf(item, fallbackKind);
      if (isRate && val != null && val > maxRate) maxRate = val;
      const ts = typeof item.ts === "number" ? item.ts : typeof item.at === "number" ? item.at : idx + 1;
      points.push({ ts, value: val });
    }
    return { points, maxValue: isRate ? maxRate : 100 };
  }

  if (fallbackProbe?.reachable) {
    const singleRaw =
      fallbackKind === "cpu"
        ? fallbackProbe.cpu_pct_float ?? fallbackProbe.cpu_pct
        : fallbackKind === "mem"
          ? fallbackProbe.mem_pct_float ?? fallbackProbe.mem_pct
          : fallbackKind === "rx"
            ? fallbackProbe.net_rx_bps
            : fallbackProbe.net_tx_bps;
    if (typeof singleRaw === "number" && Number.isFinite(singleRaw)) {
      return {
        points: [{ ts: 1, value: singleRaw }],
        maxValue: isRate ? Math.max(1, singleRaw) : 100,
      };
    }
  }

  return { points: [], maxValue: isRate ? 1 : 100 };
}

export function useHostHistory(
  window: MonitorHistoryWindow,
  keys: readonly string[],
  refreshNonce = 0,
): {
  history: MonitorHistoryView | null;
  seriesByKey: Map<string, MonitorHistorySeries>;
  reload: () => void;
} {
  const [history, setHistory] = useState<MonitorHistoryView | null>(null);
  const [manualNonce, setManualNonce] = useState(0);
  const keysSignature = keys.join("\0");

  const reload = useCallback(() => {
    setManualNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const reqKeys = keysSignature ? keysSignature.split("\0").filter(Boolean) : [];
    void berthApi
      .getMonitorHistory(window, reqKeys)
      .then((view) => {
        if (!cancelled && view) setHistory(view);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [window, keysSignature, refreshNonce, manualNonce]);

  const seriesByKey = useMemo(() => {
    const map = new Map<string, MonitorHistorySeries>();
    for (const item of history?.series ?? []) {
      map.set(item.key, item);
    }
    return map;
  }, [history]);

  return { history, seriesByKey, reload };
}
