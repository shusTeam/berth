/* @vitest-environment node */
import { describe, expect, it } from "vitest";
import { buildProcessTree, type TaskTableRow } from "./taskManagerModel";

function row(pid: number, name: string, ppid?: number): TaskTableRow {
  return {
    id: `pid:${pid}/1`,
    proc: { pid, ppid, created: 1, name, cpu: 1, memory: 1024 },
    category: "devtool",
    groupKey: `name:${pid}`,
    groupLabel: name,
    ports: [],
  };
}

describe("buildProcessTree", () => {
  it("按 ppid 嵌套子孙进程并准确标记 depth 与 hasChildren", () => {
    const rParent = row(100, "pnpm");
    const rChild = row(101, "vite", 100);
    const rGrand = row(102, "esbuild", 101);
    const rOther = row(200, "gopls");

    const tree = buildProcessTree([rParent, rOther, rChild, rGrand], new Set());
    expect(tree.rows.map((r) => r.proc.pid)).toEqual([100, 101, 102, 200]);
    expect(tree.depthById.get(rParent.id)).toBe(0);
    expect(tree.depthById.get(rChild.id)).toBe(1);
    expect(tree.depthById.get(rGrand.id)).toBe(2);
    expect(tree.depthById.get(rOther.id)).toBe(0);
    expect(tree.hasChildrenById.has(rParent.id)).toBe(true);
    expect(tree.hasChildrenById.has(rChild.id)).toBe(true);
    expect(tree.hasChildrenById.has(rGrand.id)).toBe(false);
    expect(tree.hasChildrenById.has(rOther.id)).toBe(false);
  });

  it("折叠父节点时隐藏其子孙行但保留父节点的 hasChildren 标记", () => {
    const rParent = row(100, "pnpm");
    const rChild = row(101, "vite", 100);
    const rGrand = row(102, "esbuild", 101);

    const tree = buildProcessTree([rParent, rChild, rGrand], new Set([rParent.id]));
    expect(tree.rows.map((r) => r.proc.pid)).toEqual([100]);
    expect(tree.hasChildrenById.has(rParent.id)).toBe(true);
  });

  it("对环形 ppid 引用保持安全不死循环且不丢行", () => {
    const a = row(10, "a", 20);
    const b = row(20, "b", 10);

    const tree = buildProcessTree([a, b], new Set());
    expect(tree.rows.map((r) => r.proc.pid)).toEqual([10, 20]);
    expect(tree.depthById.get(a.id)).toBe(0);
    expect(tree.depthById.get(b.id)).toBe(1);
  });

  it("缺少 ppid 时全量平铺在 depth 0", () => {
    const a = row(10, "a");
    const b = row(20, "b");

    const tree = buildProcessTree([a, b], new Set());
    expect(tree.rows.map((r) => r.proc.pid)).toEqual([10, 20]);
    expect(tree.depthById.get(a.id)).toBe(0);
    expect(tree.depthById.get(b.id)).toBe(0);
    expect(tree.hasChildrenById.size).toBe(0);
  });
});
