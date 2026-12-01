import { berthApi } from "../api/client";

export const persistentPaneSessions = new Map<string, string>();

export function closePersistentPaneSession(paneKey: string): void {
  const sid = persistentPaneSessions.get(paneKey);
  persistentPaneSessions.delete(paneKey);
  if (sid) {
    void berthApi.closeSSHTerminal(sid).catch(() => undefined);
  }
}

export function clearPersistentPaneSessions(): void {
  persistentPaneSessions.clear();
}
