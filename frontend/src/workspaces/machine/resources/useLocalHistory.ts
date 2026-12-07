import { useEffect, useState } from "react";
import { berthApi } from "../../../api/client";
import type {
  MonitorHistorySeries,
  MonitorHistoryView,
  MonitorHistoryWindow,
  MonitorView,
} from "../../../api/types";
import { t } from "../../../i18n";
import type { PerfGraphCulprit, PerfGraphPoint } from "../../../ui/readouts";

export type LocalResourceKey = "cpu" | "memory" | "disk" | "network" | "gpu";

export interface LocalMetricGraphData {
  points: PerfGraphPoint[];
  fromTs?: number;
  toTs?: number;
  maxValue: number;
  gapLabel?: string;
  culprits: PerfGraphCulprit[];
}

function formatLocalGapLabel(maxGapSec: number): string {
  if (maxGapSec >= 3600) {
    return t("runtime.v2.resources.gapHours", { hours: Math.max(1, Math.round(maxGapSec / 3600)) });
  }
  if (maxGapSec >= 60) {
    return t("runtime.v2.resources.gapMins", { mins: Math.max(1, Math.round(maxGapSec / 60)) });
  }
  return t("runtime.v2.resources.gapShort");
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sumPairOrNull(a: number | null | undefined, b: number | null | undefined): number | null {
  const va = finiteOrNull(a);
  const vb = finiteOrNull(b);
  if (va == null && vb == null) return null;
  return (va ?? 0) + (vb ?? 0);
}

function mapCulprits(raw?: MonitorHistorySeries["points"][number]["culprits"]): PerfGraphCulprit[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  return raw.map((c) => ({
    id: c.id,
    cpuPct: c.d_cpu_pct ?? undefined,
    ioBps: c.d_io_bps,
  }));
}

function fallbackValueOf(monitor: MonitorView, key: LocalResourceKey): number | null {
  if (key === "cpu") return finiteOrNull(monitor.cpu_pct);
  if (key === "memory") return finiteOrNull(monitor.mem_pct);
  if (key === "gpu") return finiteOrNull(monitor.gpu_pct);
  if (key === "disk") return sumPairOrNull(monitor.disk_read_bps, monitor.disk_write_bps);
  return sumPairOrNull(monitor.net_rx_bps, monitor.net_tx_bps);
}

/**
 * 将 RingStore 返回的 `local` 时序映射为 PerfGraph 点列、断档时长徽标与最近罪魁进程；
 * 冷启动或缺失字段（如 gpu_pct）平滑回退到当前瞬时快照，不伪造断档（ADR 0053）。
 */
export function buildLocalMetricGraphData(
  series: MonitorHistorySeries | undefined,
  view: MonitorHistoryView | null | undefined,
  key: LocalResourceKey,
  fallbackMonitor: MonitorView | null,
): LocalMetricGraphData {
  const isRate = key === "disk" || key === "network";
  const fields = series?.fields ?? [];
  const cpuIdx = fields.indexOf("cpu_pct");
  const memIdx = fields.indexOf("mem_pct");
  const gpuIdx = fields.indexOf("gpu_pct");
  const diskRIdx = fields.indexOf("disk_read_bps");
  const diskWIdx = fields.indexOf("disk_write_bps");
  const netRIdx = fields.indexOf("net_rx_bps");
  const netTIdx = fields.indexOf("net_tx_bps");

  const hasRequiredField =
    key === "cpu"
      ? cpuIdx >= 0
      : key === "memory"
        ? memIdx >= 0
        : key === "gpu"
          ? gpuIdx >= 0
          : key === "disk"
            ? diskRIdx >= 0 || diskWIdx >= 0
            : netRIdx >= 0 || netTIdx >= 0;

  if (series && hasRequiredField && series.points.length > 0) {
    const sorted = [...series.points].sort((a, b) => a.ts - b.ts);
    const stepSec = Math.max(1, view?.step_s ?? 2);
    const points: PerfGraphPoint[] = [];
    let maxRate = 1;
    let maxGapSec = 0;
    let lastValidTs: number | null = null;
    let gapStartTs: number | null = null;
    let lastNullTs: number | null = null;
    let inGap = false;
    let latestCulprits: PerfGraphCulprit[] = [];

    for (const pt of sorted) {
      let val: number | null = null;
      if (key === "cpu") val = finiteOrNull(pt.values[cpuIdx]);
      else if (key === "memory") val = finiteOrNull(pt.values[memIdx]);
      else if (key === "gpu") val = finiteOrNull(pt.values[gpuIdx]);
      else if (key === "disk") {
        val = sumPairOrNull(diskRIdx >= 0 ? pt.values[diskRIdx] : null, diskWIdx >= 0 ? pt.values[diskWIdx] : null);
      } else {
        val = sumPairOrNull(netRIdx >= 0 ? pt.values[netRIdx] : null, netTIdx >= 0 ? pt.values[netTIdx] : null);
      }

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

      const mappedCulprits = mapCulprits(pt.culprits);
      if (mappedCulprits && mappedCulprits.length > 0) {
        latestCulprits = mappedCulprits;
      }
      points.push(mappedCulprits ? { ts: pt.ts, value: val, culprits: mappedCulprits } : { ts: pt.ts, value: val });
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
      gapLabel: maxGapSec > 0 ? formatLocalGapLabel(maxGapSec) : undefined,
      culprits: latestCulprits,
    };
  }

  if (fallbackMonitor) {
    const val = fallbackValueOf(fallbackMonitor, key);
    if (val != null) {
      const parsedMs = fallbackMonitor.sampled_at ? Date.parse(fallbackMonitor.sampled_at) : Number.NaN;
      const ts = Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : Math.floor(Date.now() / 1000);
      return {
        points: [{ ts, value: val }],
        maxValue: isRate ? Math.max(1, val) : 100,
        culprits: [],
      };
    }
  }

  return {
    points: [],
    maxValue: isRate ? 1 : 100,
    culprits: [],
  };
}

/** 由守护进程推送节拍或时间窗切换驱动拉取本机 RingStore 历史，不新增前端定时器。 */
export function useLocalHistory(
  window: MonitorHistoryWindow,
  refreshKey?: string,
): {
  view: MonitorHistoryView | null;
  series: MonitorHistorySeries | undefined;
  loading: boolean;
} {
  const [view, setView] = useState<MonitorHistoryView | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void berthApi
      .getMonitorHistory(window, ["local"])
      .then((next) => {
        if (active && next) setView(next);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [window, refreshKey]);

  const series = view?.series?.find((item) => item.key === "local");
  return { view, series, loading };
}
