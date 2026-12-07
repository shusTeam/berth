/* @vitest-environment node */
import { describe, expect, it } from "vitest";
import { computeSquarifiedLayout, type TreemapItem } from "./treemapLayout";

function makeItem(id: string, logicalBytes: number, exclusiveBytes: number | null = logicalBytes): TreemapItem {
  return {
    id,
    label: id,
    sublabel: id,
    kind: "neutral",
    logicalBytes,
    exclusiveBytes,
    locked: false,
  };
}

describe("computeSquarifiedLayout", () => {
  it("空数组返回空布局", () => {
    expect(computeSquarifiedLayout([], "exclusive")).toEqual([]);
  });

  it("单项铺满 0..100 × 0..100 画布", () => {
    const tiles = computeSquarifiedLayout([makeItem("only", 1024)], "exclusive");
    expect(tiles).toHaveLength(1);
    expect(tiles[0]).toMatchObject({ x: 0, y: 0, w: 100, h: 100, value: 1024 });
  });

  it("8 个偏斜规模项的面积严格加总为 10000、无重叠且不出现 NaN", () => {
    const items = [
      makeItem("a", 50000),
      makeItem("b", 22000),
      makeItem("c", 9000),
      makeItem("d", 4000),
      makeItem("e", 1800),
      makeItem("f", 700),
      makeItem("g", 250),
      makeItem("h", 50),
    ];
    const tiles = computeSquarifiedLayout(items, "logical");
    expect(tiles).toHaveLength(8);

    let areaSum = 0;
    for (const tile of tiles) {
      expect(Number.isFinite(tile.x)).toBe(true);
      expect(Number.isFinite(tile.y)).toBe(true);
      expect(Number.isFinite(tile.w)).toBe(true);
      expect(Number.isFinite(tile.h)).toBe(true);
      expect(tile.x).toBeGreaterThanOrEqual(-1e-6);
      expect(tile.y).toBeGreaterThanOrEqual(-1e-6);
      expect(tile.x + tile.w).toBeLessThanOrEqual(100 + 1e-6);
      expect(tile.y + tile.h).toBeLessThanOrEqual(100 + 1e-6);
      expect(tile.w).toBeGreaterThan(0);
      expect(tile.h).toBeGreaterThan(0);
      areaSum += tile.w * tile.h;
    }
    expect(areaSum).toBeCloseTo(10000, 4);

    for (let i = 0; i < tiles.length; i += 1) {
      for (let j = i + 1; j < tiles.length; j += 1) {
        const a = tiles[i];
        const b = tiles[j];
        const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        expect(Math.max(0, overlapW) * Math.max(0, overlapH)).toBeLessThan(1e-6);
      }
    }
  });

  it("支持独占/逻辑双口径切换、null exclusive 回退逻辑大小以及过滤非正数项", () => {
    const items = [
      makeItem("locked", 4000, 0),
      makeItem("unknownExcl", 3000, null),
      makeItem("normal", 1000, 1000),
      makeItem("zero", 0, 0),
      makeItem("negative", -500, -500),
    ];

    const exclusiveTiles = computeSquarifiedLayout(items, "exclusive");
    expect(exclusiveTiles.map((t) => [t.item.id, t.value])).toEqual([
      ["unknownExcl", 3000],
      ["normal", 1000],
    ]);

    const logicalTiles = computeSquarifiedLayout(items, "logical");
    expect(logicalTiles.map((t) => [t.item.id, t.value])).toEqual([
      ["locked", 4000],
      ["unknownExcl", 3000],
      ["normal", 1000],
    ]);
  });
});
