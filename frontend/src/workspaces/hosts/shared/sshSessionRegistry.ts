import { berthApi } from "../../../api/client";

const PANE_SESSION_STORAGE_KEY = "berth.ssh.paneSessions.v1";

function readStoredPaneSessions(): Record<string, string> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(PANE_SESSION_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeStoredPaneSessions(map: Map<string, string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (map.size === 0) {
      localStorage.removeItem(PANE_SESSION_STORAGE_KEY);
      return;
    }
    localStorage.setItem(PANE_SESSION_STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
  } catch {
    // ignore storage quota errors
  }
}

export const persistentPaneSessions = new Map<string, string>(Object.entries(readStoredPaneSessions()));

export function getPersistentPaneSession(paneKey: string): string | undefined {
  const mem = persistentPaneSessions.get(paneKey);
  if (mem) return mem;
  const stored = readStoredPaneSessions()[paneKey];
  if (stored) {
    persistentPaneSessions.set(paneKey, stored);
    return stored;
  }
  return undefined;
}

export function setPersistentPaneSession(paneKey: string, sessionId: string): void {
  persistentPaneSessions.set(paneKey, sessionId);
  writeStoredPaneSessions(persistentPaneSessions);
}

export function deletePersistentPaneSession(paneKey: string): void {
  persistentPaneSessions.delete(paneKey);
  writeStoredPaneSessions(persistentPaneSessions);
}

export function listClaimedPaneSessionIds(excludeKey?: string): Set<string> {
  const claimed = new Set<string>();
  for (const [key, sid] of persistentPaneSessions.entries()) {
    if (key !== excludeKey && sid) claimed.add(sid);
  }
  return claimed;
}

export function closePersistentPaneSession(paneKey: string): void {
  const sid = getPersistentPaneSession(paneKey);
  deletePersistentPaneSession(paneKey);
  if (sid) {
    void berthApi.closeSSHTerminal(sid).catch(() => undefined);
  }
}

export function clearPersistentPaneSessions(): void {
  persistentPaneSessions.clear();
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(PANE_SESSION_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}
