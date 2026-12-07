import type { WorktreeInfo } from "../../../api/types";
import type { core_WorktreeSpotlightStatus, projects_WorktreeLease } from "../../../api/types.gen";

export interface WorktreeLeaseBucket {
  active: projects_WorktreeLease[];
  orphans: projects_WorktreeLease[];
}

export function normalizeWorktreePath(pathText: string): string {
  return pathText.trim().replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
}

export function groupLeasesByWorktree(
  leases: readonly projects_WorktreeLease[] | null | undefined,
): Map<string, WorktreeLeaseBucket> {
  const grouped = new Map<string, WorktreeLeaseBucket>();
  for (const lease of leases ?? []) {
    const key = normalizeWorktreePath(lease.worktree_path);
    if (!key) continue;
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = { active: [], orphans: [] };
      grouped.set(key, bucket);
    }
    if (lease.orphan) bucket.orphans.push(lease);
    else bucket.active.push(lease);
  }
  return grouped;
}

export function parseListenPort(addr: string): number | null {
  const idx = addr.trim().lastIndexOf(":");
  if (idx < 0) return null;
  const parsed = Number.parseInt(addr.trim().slice(idx + 1), 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : null;
}

export function parsePortFromUrl(rawUrl?: string): number | null {
  if (!rawUrl?.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.port) {
      const p = Number.parseInt(u.port, 10);
      return Number.isInteger(p) && p > 0 && p <= 65535 ? p : null;
    }
    if (u.protocol === "https:") return 443;
    if (u.protocol === "http:") return 80;
    return null;
  } catch {
    return null;
  }
}

export function resolveWorktreePreviewPort(
  wt: Pick<WorktreeInfo, "slot" | "port_offset">,
  basePort = 3000,
): number {
  const offset = wt.port_offset > 0 ? wt.port_offset : Math.max(0, wt.slot || 0);
  return basePort + offset;
}

export function chooseDefaultSpotlightListenAddr(
  worktrees: readonly Pick<WorktreeInfo, "slot" | "port_offset">[],
  basePort = 3000,
): string {
  const usedPorts = new Set<number>([basePort]);
  for (const wt of worktrees) {
    usedPorts.add(resolveWorktreePreviewPort(wt, basePort));
  }
  if (!usedPorts.has(3000)) {
    return "127.0.0.1:3000";
  }
  for (let port = 3900; port <= 3999; port += 1) {
    if (!usedPorts.has(port)) {
      return `127.0.0.1:${port}`;
    }
  }
  return "127.0.0.1:3900";
}

export function isSpotlightOnWorktree(
  status: core_WorktreeSpotlightStatus | null | undefined,
  wt: Pick<WorktreeInfo, "slug" | "branch">,
): boolean {
  if (!status?.running || !status.target) return false;
  if (wt.slug && status.target.slug) return wt.slug === status.target.slug;
  return Boolean(wt.branch && status.target.branch && wt.branch === status.target.branch);
}

export function normalizeLoopbackListenAddr(raw: string): string {
  const trimmed = raw.trim();
  return trimmed || "127.0.0.1:3000";
}
