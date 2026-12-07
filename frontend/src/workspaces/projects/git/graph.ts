import type { GitCommitNode } from "../../../api/types";
import { t, type MessageKey } from "../../../i18n";

const GRAPH_LANE_COLORS = [
  "var(--chart-blue)",
  "var(--chart-green)",
  "var(--chart-indigo)",
  "var(--chart-teal)",
  "var(--chart-orange)",
];

export function laneColor(lane: number): string {
  return GRAPH_LANE_COLORS[lane % GRAPH_LANE_COLORS.length];
}

export interface GraphRowLayout {
  node: GitCommitNode;
  col: number;
  color: string;
  isRoot: boolean;
  isMerge: boolean;
  passThrough: number[];
  incoming: number[];
  outgoing: number[];
  maxCols: number;
}

/**
 * 计算从当前节点发出的下行连线色彩：
 * - 双父合并节点向其他泳道引出的合并线，采用被合入分支的泳道色；
 * - 常规分支节点向下汇回主干时，沿用当前分支自身泳道色（对照表 ADR 0036）。
 */
export function outgoingEdgeColor(
  row: Pick<GraphRowLayout, "col" | "isMerge">,
  toLane: number,
): string {
  return row.isMerge && toLane !== row.col ? laneColor(toLane) : laneColor(row.col);
}

export function buildGitGraphLayout(nodes: GitCommitNode[]): GraphRowLayout[] {
  const lanes: (string | null)[] = [];
  const rawRows: Omit<GraphRowLayout, "maxCols">[] = [];
  let maxCols = 1;

  for (const node of nodes) {
    const incoming: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] === node.hash) incoming.push(i);
    }

    let col = incoming.length > 0 ? incoming[0] : -1;
    if (col === -1) {
      col = lanes.indexOf(null);
      if (col === -1) {
        col = lanes.length;
        lanes.push(null);
      }
    }

    const passThrough: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] !== null && lanes[i] !== node.hash) passThrough.push(i);
    }

    for (const idx of incoming) lanes[idx] = null;

    const outgoing: number[] = [];
    const parents = node.parents ?? [];
    parents.forEach((parentHash, pIdx) => {
      const existing = lanes.indexOf(parentHash);
      if (pIdx === 0 && existing === -1 && lanes[col] === null) {
        lanes[col] = parentHash;
        outgoing.push(col);
        return;
      }
      if (existing !== -1) {
        outgoing.push(existing);
        return;
      }
      let slot = lanes.indexOf(null);
      if (slot === -1) {
        slot = lanes.length;
        lanes.push(parentHash);
      } else {
        lanes[slot] = parentHash;
      }
      outgoing.push(slot);
    });

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

    const localMax = Math.max(
      col + 1,
      ...passThrough.map((lane) => lane + 1),
      ...incoming.map((lane) => lane + 1),
      ...outgoing.map((lane) => lane + 1),
      1,
    );
    if (localMax > maxCols) maxCols = localMax;

    rawRows.push({
      node,
      col,
      color: laneColor(col),
      isRoot: parents.length === 0,
      isMerge: parents.length > 1,
      passThrough,
      incoming,
      outgoing,
    });
  }

  return rawRows.map((row) => ({ ...row, maxCols }));
}

export function splitFilePath(relPath: string): { base: string; dir: string } {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { base: norm, dir: "" };
  return { base: norm.slice(idx + 1), dir: norm.slice(0, idx) };
}

export function compactFileStatus(
  indexStatus: string,
  worktreeStatus: string,
  translate: (key: MessageKey) => string = t,
): { code: string; tone: "ok" | "warn" | "danger" | "info" | "neutral"; title: string } {
  const idx = indexStatus.trim();
  const wt = worktreeStatus.trim();
  if (idx === "?" || wt === "?") return { code: "?", tone: "info", title: translate("projects.git.statusUntracked") };
  if (idx === "A") return { code: "A", tone: "ok", title: translate("projects.git.statusAdded") };
  if (idx === "D" || wt === "D") return { code: "D", tone: "danger", title: translate("projects.git.statusDeleted") };
  if (idx === "R") return { code: "R", tone: "info", title: translate("projects.git.statusRenamed") };
  if (idx === "M" && !wt) return { code: "M", tone: "ok", title: translate("projects.git.statusStagedMod") };
  return { code: wt || idx || "M", tone: "warn", title: translate("projects.git.statusModified") };
}
