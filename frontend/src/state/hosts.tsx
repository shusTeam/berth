import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { berthApi, classifyError, onDesktopEvent } from "../api/client";
import type { RemoteRecipeSpec, SSHHostProbe, SSHHostView, SSHPoolStats } from "../api/types";
import { readCached, writeCached } from "./cache";
import { useFeedbackRuntime } from "./feedback";

export interface HostsValue {
  sshHosts: SSHHostView[] | null;
  sshProbes: Record<string, SSHHostProbe>;
  updateSSHProbe: (snap: SSHHostProbe) => void;
  sshPoolStats: SSHPoolStats | null;
  remoteRecipes: RemoteRecipeSpec[];
  refreshSSH: () => Promise<void>;
}

const HostsCtx = createContext<HostsValue | null>(null);

export function HostsProvider({ children }: { children: ReactNode }) {
  const { trackLoad, noteUpdated, setError } = useFeedbackRuntime();
  const [sshHosts, setSshHosts] = useState<SSHHostView[] | null>(() => readCached<SSHHostView[]>("sshHosts"));
  const [sshProbes, setSshProbes] = useState<Record<string, SSHHostProbe>>(
    () => readCached<Record<string, SSHHostProbe>>("sshProbes") ?? {},
  );
  const [sshPoolStats, setSshPoolStats] = useState<SSHPoolStats | null>(null);
  const [remoteRecipes, setRemoteRecipes] = useState<RemoteRecipeSpec[]>([]);

  const updateSSHProbe = useCallback((snap: SSHHostProbe) => {
    if (!snap?.host_id) return;
    setSshProbes((prev) => {
      const next = { ...prev, [snap.host_id]: snap };
      writeCached("sshProbes", next);
      return next;
    });
  }, []);

  const refreshSSH = useCallback(async () => {
    try {
      const [rows, pool, recipes, cachedProbes] = await trackLoad(() =>
        Promise.all([
          berthApi.listSSHHosts(),
          berthApi.getSSHPoolStats().catch(() => null),
          berthApi.getRemoteRecipes().catch(() => null),
          berthApi.getCachedSSHProbes().catch(() => null),
        ]),
      );
      setSshHosts(rows);
      writeCached("sshHosts", rows);
      if (pool) setSshPoolStats(pool);
      if (recipes) setRemoteRecipes(recipes);
      if (cachedProbes && Object.keys(cachedProbes).length > 0) {
        setSshProbes((prev) => {
          const merged = { ...prev, ...cachedProbes };
          writeCached("sshProbes", merged);
          return merged;
        });
      }
    } catch (err) {
      setError(classifyError(err as Error));
    }
  }, [setError, trackLoad]);

  useEffect(() => {
    return onDesktopEvent<Record<string, SSHHostProbe>>("ssh:probes", (incoming) => {
      if (!incoming) return;
      setSshProbes((prev) => {
        const next = { ...prev, ...incoming };
        writeCached("sshProbes", next);
        return next;
      });
      noteUpdated();
    });
  }, [noteUpdated]);

  const value = useMemo<HostsValue>(
    () => ({
      sshHosts,
      sshProbes,
      updateSSHProbe,
      sshPoolStats,
      remoteRecipes,
      refreshSSH,
    }),
    [sshHosts, sshProbes, updateSSHProbe, sshPoolStats, remoteRecipes, refreshSSH],
  );

  return <HostsCtx.Provider value={value}>{children}</HostsCtx.Provider>;
}

export function useHosts(): HostsValue {
  const ctx = useContext(HostsCtx);
  if (!ctx) throw new Error("useHosts must be used inside HostsProvider");
  return ctx;
}
