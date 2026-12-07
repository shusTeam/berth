/* @vitest-environment node */
import { describe, expect, it } from "vitest";
import type { MonitorHistorySeries, MonitorHistoryView, SSHHostProbe } from "../../../api/types";
import { buildHostMetricGraphData } from "./useHostHistory";

describe("buildHostMetricGraphData", () => {
  it("保留 RingStore 中的 null 断档点并生成对应时长的断档徽标", () => {
    const view: MonitorHistoryView = {
      window: "24h",
      step_s: 300,
      from: 1000,
      to: 12000,
      series: [],
    };
    const series: MonitorHistorySeries = {
      key: "host:prod-1",
      fields: ["cpu_pct", "mem_pct", "net_rx_bps", "net_tx_bps", "latency_ms"],
      points: [
        { ts: 1000, values: [22, 41, 1024, 512, 12] },
        { ts: 1300, values: [null, null, null, null, null] },
        { ts: 8500, values: [35, 48, 2048, 768, 15] },
      ],
    };

    const res = buildHostMetricGraphData(series, view, "cpu_pct", undefined, "cpu");
    expect(res.fromTs).toBe(1000);
    expect(res.toTs).toBe(12000);
    expect(res.maxValue).toBe(100);
    expect(res.points).toEqual([
      { ts: 1000, value: 22 },
      { ts: 1300, value: null },
      { ts: 8500, value: 35 },
    ]);
    expect(res.gapLabel).toBe("断档 2h");
  });

  it("对网络速率字段动态计算最大值且过滤非有限数", () => {
    const view: MonitorHistoryView = {
      window: "10m",
      step_s: 2,
      from: 100,
      to: 700,
      series: [],
    };
    const series: MonitorHistorySeries = {
      key: "host:prod-1",
      fields: ["cpu_pct", "mem_pct", "net_rx_bps", "net_tx_bps", "latency_ms"],
      points: [
        { ts: 100, values: [10, 20, 4096, 1024, 5] },
        { ts: 102, values: [12, 22, 16384, 2048, 6] },
      ],
    };

    const rx = buildHostMetricGraphData(series, view, "net_rx_bps", undefined, "rx");
    expect(rx.maxValue).toBe(16384);
    expect(rx.gapLabel).toBeUndefined();
    expect(rx.points.map((p) => p.value)).toEqual([4096, 16384]);
  });

  it("RingStore 冷启动无序列时平滑回退到 probe.history 而不伪造断档", () => {
    const probe: SSHHostProbe = {
      host_id: "h1",
      reachable: true,
      latency_ms: 18,
      cpu_pct: 42,
      mem_pct: 55,
      disk_pct: 30,
      capabilities: [],
      connected: true,
      sampled_at: "2026-12-07T00:00:00Z",
      history: [
        { ts: 10, cpu_pct: 30, mem_pct: 50 },
        { ts: 20, cpu_pct: 42, mem_pct: 55 },
      ],
    };

    const res = buildHostMetricGraphData(undefined, null, "mem_pct", probe, "mem");
    expect(res.gapLabel).toBeUndefined();
    expect(res.maxValue).toBe(100);
    expect(res.points).toEqual([
      { ts: 10, value: 50 },
      { ts: 20, value: 55 },
    ]);
  });
});
