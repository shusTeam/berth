/* @vitest-environment node */
import { describe, expect, it } from "vitest";
import type { GitCommitNode } from "../../../api/types";
import { buildGitGraphLayout, laneColor, outgoingEdgeColor } from "./graph";

function commit(hash: string, parents: string[], subject = hash): GitCommitNode {
  return {
    hash,
    short_hash: hash.slice(0, 7),
    parents,
    refs: [],
    subject,
    author: "dev",
    email: "dev@example.com",
    timestamp: "2026-12-07T00:00:00Z",
  };
}

describe("buildGitGraphLayout & outgoingEdgeColor", () => {
  it("线性提交链保持在 col 0、isMerge 为 false 且末尾为 root", () => {
    const nodes = [commit("c3", ["c2"]), commit("c2", ["c1"]), commit("c1", [])];
    const rows = buildGitGraphLayout(nodes);
    expect(rows.map((r) => ({ col: r.col, isMerge: r.isMerge, isRoot: r.isRoot }))).toEqual([
      { col: 0, isMerge: false, isRoot: false },
      { col: 0, isMerge: false, isRoot: false },
      { col: 0, isMerge: false, isRoot: true },
    ]);
    expect(rows[0].maxCols).toBe(1);
  });

  it("双父合并提交标注 isMerge=true 且向副泳道连线采用被合入分支色，常规分支回并保留自身色", () => {
    const nodes = [
      commit("m", ["main2", "feat1"], "Merge feat"),
      commit("main2", ["main1"], "main work"),
      commit("feat1", ["main1"], "feat work"),
      commit("main1", [], "init"),
    ];
    const rows = buildGitGraphLayout(nodes);
    const [mergeRow, , featRow, rootRow] = rows;

    expect(mergeRow.isMerge).toBe(true);
    expect(mergeRow.col).toBe(0);
    expect(mergeRow.outgoing).toEqual([0, 1]);
    expect(outgoingEdgeColor(mergeRow, 0)).toBe(laneColor(0));
    expect(outgoingEdgeColor(mergeRow, 1)).toBe(laneColor(1));

    expect(featRow.col).toBe(1);
    expect(featRow.isMerge).toBe(false);
    expect(featRow.outgoing).toEqual([0]);
    expect(outgoingEdgeColor(featRow, 0)).toBe(laneColor(1));

    expect(rootRow.isRoot).toBe(true);
  });

  it("三并发泳道生成 maxCols>=3 并准确记录 passThrough 贯穿泳道", () => {
    const nodes = [
      commit("m", ["a1", "b1", "c1"], "Octopus"),
      commit("b1", ["a1"]),
      commit("c1", ["a1"]),
      commit("a1", []),
    ];
    const rows = buildGitGraphLayout(nodes);
    expect(rows[0].maxCols).toBeGreaterThanOrEqual(3);
    expect(rows[1].passThrough).toContain(2);
  });
});
