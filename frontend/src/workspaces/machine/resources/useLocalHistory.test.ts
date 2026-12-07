/* @vitest-environment node */
import { describe, expect, it } from "vitest";
import type { MonitorHistorySeries, MonitorHistoryView, MonitorView } from "../../../api/types";
import { buildLocalMetricGraphData } from "./useLocalHistory";

const baseMonitor: MonitorView = {
  sampled_at: "2026-12-07T04:00:00Z",
  cpu_pct: 28,
  mem_pct: 61,
  net_rx_bps: 2048,
  net_tx_bps: 1024,
  disk_read_bps: 4096,
  disk_write_bps: 2048,
  ssd_free_gb: 120,
  min_free_gb: 20,
  battery_pct: null,
  dev_known: true,
  running_services: 2,
  failed_services: 0,
  wild_processes: 0,
  port_conflicts: 0,
  gpu_pct: 17,
  gpu_mem_used_mb: null,
  gpu_mem_total_mb: null,
  gpu_temp_c: null,
  cpu_temp_c: 58,
  fan_rpm: null,
  levels: {},
  overall: "ok",
  self: { cpu_pct: 0.4, mem_mb: 32, throttled: false },
  lines: [null, null],
};

describe("buildLocalMetricGraphData", () => {
  it("保留 null 断档桶、计算断档徽标并映射 culprits", () => {
    const view: MonitorHistoryView = {
      window: "1h",
      step_s: 30,
      from: 1000,
      to: 1600,
      series: [],
    };
    const series: MonitorHistorySeries = {
      key: "local",
      fields: ["cpu_pct", "mem_pct", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps"],
      points: [
        { ts: 1000, values: [22, 55, 100, 50, 200, 100] },
        { ts: 1030, values: [null, null, null, null, null, null] },
        {
          ts: 1330,
          values: [84, 62, 500, 200, 400, 300],
          culprits: [{ id: "node.exe", d_cpu_pct: 48.2, d_io_bps: 1024 }],
        },
      ],
    };

    const res = buildLocalMetricGraphData(series, view, "cpu", baseMonitor);
    expect(res.fromTs).toBe(1000);
    expect(res.toTs).toBe(1600);
    expect(res.maxValue).toBe(100);
    expect(res.gapLabel).toBe("断档 6m");
    expect(res.points).toEqual([
      { ts: 1000, value: 22 },
      { ts: 1030, value: null },
      {
        ts: 1330,
        value: 84,
        culprits: [{ id: "node.exe", cpuPct: 48.2, ioBps: 1024 }],
      },
    ]);
    expect(res.culprits).toEqual([{ id: "node.exe", cpuPct: 48.2, ioBps: 1024 }]);
  });

  it("对磁盘与网络双向速率求和并按峰值动态缩放（全零时保留 1）", () => {
    const view: MonitorHistoryView = {
      window: "10m",
      step_s: 2,
      from: 100,
      to: 200,
      series: [],
    };
    const series: MonitorHistorySeries = {
      key: "local",
      fields: ["cpu_pct", "mem_pct", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps"],
      points: [
        { ts: 100, values: [10, 40, 0, 0, 1024, 2048] },
        { ts: 102, values: [12, 41, 0, 0, 8192, 4096] },
      ],
    };

    const disk = buildLocalMetricGraphData(series, view, "disk", baseMonitor);
    expect(disk.maxValue).toBe(12288);
    expect(disk.gapLabel).toBeUndefined();
    expect(disk.points.map((pt) => pt.value)).toEqual([3072, 12288]);

    const net = buildLocalMetricGraphData(series, view, "network", baseMonitor);
    expect(net.maxValue).toBe(1);
    expect(net.points.map((pt) => pt.value)).toEqual([0, 0]);
  });

  it("冷启动无 RingStore 序列或缺少 gpu_pct 字段时平滑回退到瞬时快照且不伪造断档", () => {
    const emptyRes = buildLocalMetricGraphData(undefined, null, "memory", baseMonitor);
    expect(emptyRes.gapLabel).toBeUndefined();
    expect(emptyRes.culprits).toEqual([]);
    expect(emptyRes.maxValue).toBe(100);
    expect(emptyRes.points).toEqual([
      { ts: Math.floor(Date.parse(baseMonitor.sampled_at) / 1000), value: 61 },
    ]);

    const gpuFallbackSeries: MonitorHistorySeries = {
      key: "local",
      fields: ["cpu_pct", "mem_pct", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps"],
      points: [{ ts: 500, values: [10, 20, 0, 0, 0, 0] }],
    };
    const gpuRes = buildLocalMetricGraphData(gpuFallbackSeries, null, "gpu", baseMonitor);
    expect(gpuRes.gapLabel).toBeUndefined();
    expect(gpuRes.points.map((pt) => pt.value)).toEqual([17]);
  });
});
