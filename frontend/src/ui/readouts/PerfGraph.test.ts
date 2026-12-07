import { afterEach, describe, expect, it } from "vitest";
import { hasAppIconFailed, resetAppIconFailures } from "./AppIcon";
import { buildPerfSegments, type PerfGraphPoint } from "./PerfGraph";

describe("buildPerfSegments", () => {
  it("按真实时间戳而非下标等距映射坐标，并在 null 处断开折线收集断档", () => {
    const pts: PerfGraphPoint[] = [
      { ts: 1000, value: 20 },
      { ts: 1050, value: 40 },
      { ts: 1100, value: null },
      { ts: 1200, value: null },
      { ts: 1300, value: 60, culprits: [{ id: "gopls", cpuPct: 52.3 }] },
      { ts: 1400, value: 80 },
    ];
    const res = buildPerfSegments(pts, 1000, 1400, 100);
    expect(res.segments).toHaveLength(2);
    // 第1段 ts=1000 -> x=0, ts=1050 -> x=(50/400)*300=37.5
    expect(res.segments[0].pointsAttr).toContain("0.0,");
    expect(res.segments[0].pointsAttr).toContain("37.5,");
    // 第2段 ts=1300 -> x=(300/400)*300=225.0, ts=1400 -> x=300.0
    expect(res.segments[1].pointsAttr).toContain("225.0,");
    expect(res.segments[1].pointsAttr).toContain("300.0,");
    // 断档从最后一个有效点 x=37.5 到恢复点 x=225.0
    expect(res.gaps).toEqual([{ xStart: 37.5, xEnd: 225 }]);
    expect(res.latestCulprits).toEqual([{ id: "gopls", cpuPct: 52.3 }]);
  });

  it("单个有效点不丢弃且非有限数值视为断档", () => {
    const res = buildPerfSegments([{ ts: 100, value: 50 }, { ts: 200, value: Number.NaN }], 100, 200);
    expect(res.segments).toHaveLength(1);
    expect(res.gaps).toHaveLength(1);
    expect(res.gaps[0].xStart).toBe(0);
    expect(res.gaps[0].xEnd).toBe(300);
  });

  it("空序列返回空段、空断档与空罪魁", () => {
    expect(buildPerfSegments([])).toEqual({ segments: [], gaps: [], latestCulprits: [] });
  });
});

describe("AppIcon 404 失败缓存辅助", () => {
  afterEach(() => {
    resetAppIconFailures();
  });

  it("默认未命中失败集合且支持重置", () => {
    expect(hasAppIconFailed("C:\\Tools\\app.exe")).toBe(false);
    resetAppIconFailures();
    expect(hasAppIconFailed("")).toBe(false);
  });
});
