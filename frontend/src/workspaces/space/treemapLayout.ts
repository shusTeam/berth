import { ALL_VOLUMES_VALUE, type RecycleGroupKey, type RecycleItem } from "../../api/viewModels";

export type TreemapTileKind = "neutral" | "cache" | "lock" | "git" | "cloud";
export type TreemapSizeMode = "exclusive" | "logical";

export interface TreemapItem {
  id: string;
  label: string;
  sublabel: string;
  kind: TreemapTileKind;
  logicalBytes: number;
  exclusiveBytes: number | null;
  locked: boolean;
  lockReason?: string;
  groupKey?: RecycleGroupKey;
  volumeMount?: string;
  children?: TreemapItem[];
}

export interface LayoutTile {
  item: TreemapItem;
  value: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface AreaEntry {
  item: TreemapItem;
  value: number;
  area: number;
}

function itemSizeValue(item: TreemapItem, mode: TreemapSizeMode): number {
  const raw = mode === "exclusive" ? (item.exclusiveBytes ?? item.logicalBytes) : item.logicalBytes;
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function worstAspectRatio(row: readonly AreaEntry[], shortSide: number): number {
  if (row.length === 0 || shortSide <= 0) return Number.POSITIVE_INFINITY;
  let sum = 0;
  let maxA = 0;
  let minA = Number.POSITIVE_INFINITY;
  for (const entry of row) {
    sum += entry.area;
    if (entry.area > maxA) maxA = entry.area;
    if (entry.area < minA) minA = entry.area;
  }
  if (sum <= 0 || minA <= 0) return Number.POSITIVE_INFINITY;
  const w2 = shortSide * shortSide;
  const s2 = sum * sum;
  return Math.max((w2 * maxA) / s2, s2 / (w2 * minA));
}

function commitStrip(
  row: readonly AreaEntry[],
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  out: LayoutTile[],
): { rx: number; ry: number; rw: number; rh: number } {
  const sumArea = row.reduce((sum, entry) => sum + entry.area, 0);
  if (sumArea <= 0 || rw <= 0 || rh <= 0) return { rx, ry, rw, rh };

  if (rw >= rh) {
    const stripW = Math.min(rw, sumArea / rh);
    let curY = ry;
    row.forEach((entry, index) => {
      const h = index === row.length - 1 ? ry + rh - curY : (entry.area / sumArea) * rh;
      out.push({ item: entry.item, value: entry.value, x: rx, y: curY, w: stripW, h: Math.max(0, h) });
      curY += h;
    });
    return { rx: rx + stripW, ry, rw: Math.max(0, rw - stripW), rh };
  }

  const stripH = Math.min(rh, sumArea / rw);
  let curX = rx;
  row.forEach((entry, index) => {
    const w = index === row.length - 1 ? rx + rw - curX : (entry.area / sumArea) * rw;
    out.push({ item: entry.item, value: entry.value, x: curX, y: ry, w: Math.max(0, w), h: stripH });
    curX += w;
  });
  return { rx, ry: ry + stripH, rw, rh: Math.max(0, rh - stripH) };
}

/**
 * Bruls–Huizing–van Wijk 矩形树图（百分比坐标系 0..100 × 0..100）：
 * 保证无重叠、面积总和严格等于 10000 且长宽比紧凑。
 */
export function computeSquarifiedLayout(
  items: readonly TreemapItem[],
  mode: TreemapSizeMode,
): LayoutTile[] {
  const positive = items
    .map((item) => ({ item, value: itemSizeValue(item, mode) }))
    .filter((entry) => entry.value > 0)
    .sort((a, b) => b.value - a.value);

  if (positive.length === 0) return [];
  const totalValue = positive.reduce((sum, entry) => sum + entry.value, 0);
  if (totalValue <= 0) return [];

  const totalArea = 10000;
  const remaining: AreaEntry[] = positive.map((entry) => ({
    item: entry.item,
    value: entry.value,
    area: (entry.value / totalValue) * totalArea,
  }));

  const out: LayoutTile[] = [];
  let rect = { rx: 0, ry: 0, rw: 100, rh: 100 };
  let row: AreaEntry[] = [];

  while (remaining.length > 0) {
    const shortSide = Math.min(rect.rw, rect.rh);
    const candidate = remaining[0];
    if (
      row.length === 0 ||
      worstAspectRatio([...row, candidate], shortSide) <= worstAspectRatio(row, shortSide)
    ) {
      row.push(candidate);
      remaining.shift();
    } else {
      rect = commitStrip(row, rect.rx, rect.ry, rect.rw, rect.rh, out);
      row = [];
    }
  }
  if (row.length > 0) {
    commitStrip(row, rect.rx, rect.ry, rect.rw, rect.rh, out);
  }
  return out;
}

function leafKindOf(item: RecycleItem): TreemapTileKind {
  if (item.grade === "skip") return "lock";
  if (item.actionKind === "cache" || item.actionKind === "docker-buildcache") return "cache";
  if (item.grade === "warn") return "git";
  return "neutral";
}

function groupKindOf(group: RecycleGroupKey, leaves: readonly TreemapItem[]): TreemapTileKind {
  if (leaves.every((leaf) => leaf.locked)) return "lock";
  if (group === "cache") return "cache";
  if (leaves.some((leaf) => leaf.kind === "git")) return "git";
  return "neutral";
}

/** 按回收分类聚合成支持下钻的两层树结构，用于原生 TreemapCanvas 渲染。 */
export function buildCategoryTreemapTree(
  items: readonly RecycleItem[],
  labelOf: (group: RecycleGroupKey) => string,
): TreemapItem[] {
  const byGroup = new Map<RecycleGroupKey, RecycleItem[]>();
  for (const item of items) {
    if (!Number.isFinite(item.bytes) || item.bytes <= 0) continue;
    const list = byGroup.get(item.group);
    if (list) list.push(item);
    else byGroup.set(item.group, [item]);
  }

  const out: TreemapItem[] = [];
  for (const [group, groupItems] of byGroup) {
    const leaves: TreemapItem[] = groupItems.map((item) => ({
      id: item.id,
      label: item.title,
      sublabel: item.path,
      kind: leafKindOf(item),
      logicalBytes: item.bytes,
      exclusiveBytes: item.grade === "skip" ? 0 : item.bytes,
      locked: item.grade === "skip",
      lockReason: item.grade === "skip" ? item.note : undefined,
      groupKey: item.group,
      volumeMount: item.mount === ALL_VOLUMES_VALUE ? undefined : item.mount,
    }));
    const logicalSum = leaves.reduce((sum, leaf) => sum + leaf.logicalBytes, 0);
    if (logicalSum <= 0) continue;
    const exclusiveSum = leaves.reduce((sum, leaf) => sum + (leaf.exclusiveBytes ?? 0), 0);
    const mounts = new Set(leaves.map((leaf) => leaf.volumeMount).filter((m): m is string => Boolean(m)));
    out.push({
      id: `group:${group}`,
      label: labelOf(group),
      sublabel: `${leaves.length}`,
      kind: groupKindOf(group, leaves),
      logicalBytes: logicalSum,
      exclusiveBytes: exclusiveSum,
      locked: leaves.every((leaf) => leaf.locked),
      groupKey: group,
      volumeMount: mounts.size === 1 ? [...mounts][0] : undefined,
      children: leaves,
    });
  }
  return out;
}
