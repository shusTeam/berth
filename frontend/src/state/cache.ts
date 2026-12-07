import type { ActionRun } from "../api/actions";

const CACHE_PREFIX = "berth.cache.v2.";
export const WORKSPACE_REUSE_MS = 30_000;

export function readCached<T>(key: string): T | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { v?: number; d?: T };
    return parsed && parsed.v === 2 && parsed.d !== undefined ? parsed.d : null;
  } catch {
    return null;
  }
}

const pendingCache = new Map<string, unknown>();
const pendingSlowCache = new Map<string, unknown>();
const HIGH_FREQ_CACHE_KEYS = new Set(["summary", "runtime", "monitor", "sshProbes"]);
const HIGH_FREQ_CACHE_MS = 15_000;
let cacheTimer: number | undefined;
let slowCacheTimer: number | undefined;

function writeStorageBatch(source: Map<string, unknown>): void {
  for (const [key, value] of source) {
    try {
      localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ v: 2, d: value }));
    } catch {
      // Keep the active snapshot when storage is unavailable.
    }
  }
  source.clear();
}

function flushFastCache(): void {
  cacheTimer = undefined;
  writeStorageBatch(pendingCache);
}

function flushSlowCache(): void {
  slowCacheTimer = undefined;
  writeStorageBatch(pendingSlowCache);
}

export function flushCache(): void {
  if (cacheTimer !== undefined) {
    window.clearTimeout(cacheTimer);
    cacheTimer = undefined;
  }
  if (slowCacheTimer !== undefined) {
    window.clearTimeout(slowCacheTimer);
    slowCacheTimer = undefined;
  }
  writeStorageBatch(pendingCache);
  writeStorageBatch(pendingSlowCache);
}

export function clearPendingCache(): void {
  if (cacheTimer !== undefined) {
    window.clearTimeout(cacheTimer);
    cacheTimer = undefined;
  }
  if (slowCacheTimer !== undefined) {
    window.clearTimeout(slowCacheTimer);
    slowCacheTimer = undefined;
  }
  pendingCache.clear();
  pendingSlowCache.clear();
}

export function writeCached<T>(key: string, value: T): void {
  if (typeof localStorage === "undefined") return;
  if (HIGH_FREQ_CACHE_KEYS.has(key)) {
    pendingSlowCache.set(key, value);
    if (slowCacheTimer === undefined) {
      slowCacheTimer = window.setTimeout(flushSlowCache, HIGH_FREQ_CACHE_MS);
    }
    return;
  }
  pendingCache.set(key, value);
  if (cacheTimer === undefined) {
    cacheTimer = window.setTimeout(flushFastCache, 500);
  }
}

const MAX_FRONT_WORKBENCH_CACHE = 8;

export function setBoundedCache<T>(prev: Record<string, T>, key: string, value: T): Record<string, T> {
  const next: Record<string, T> = {};
  const entries = Object.entries(prev).filter(([k]) => k !== key);
  const start = Math.max(0, entries.length - (MAX_FRONT_WORKBENCH_CACHE - 1));
  for (let i = start; i < entries.length; i++) {
    next[entries[i][0]] = entries[i][1];
  }
  next[key] = value;
  return next;
}

export function mergeActionRuns(incoming: ActionRun[], existing: ActionRun[]): ActionRun[] {
  const byId = new Map<string, ActionRun>();
  for (const item of [...existing, ...incoming]) {
    const prev = byId.get(item.run_id);
    if (!prev || (prev.status === "running" &&
      (item.status !== "running" || (item.progress_pct ?? 0) >= (prev.progress_pct ?? 0)))) {
      byId.set(item.run_id, item);
    }
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
}
