import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { berthApi, classifyError } from "../api/client";
import type {
  ExtPluginActionSpec,
  ExtPluginMarketOverview,
  ExtPluginView,
  PluginState,
} from "../api/types";
import { useFeedbackRuntime } from "./feedback";
import { readCached, writeCached } from "./cache";
import { resolvePluginCapability, type PluginCapability } from "./types";

export interface PluginsValue {
  extPlugins: ExtPluginMarketOverview | null;
  builtinPlugins: PluginState[] | null;
  pluginCapability: (id: string) => PluginCapability;
  activeMenuActions: (menu: ExtPluginActionSpec["menu"]) => { plugin: ExtPluginView; action: ExtPluginActionSpec }[];
  invokePluginAction: (pluginId: string, actionId: string, params: Record<string, string>) => Promise<void>;
  refreshExtPlugins: () => Promise<void>;
  refreshBuiltinPlugins: () => Promise<void>;
  setBuiltinPlugins: (rows: PluginState[]) => void;
  openWithWinc: (pathOrFile: string, line?: number, column?: number) => Promise<void>;
}

const PluginsCtx = createContext<PluginsValue | null>(null);

export function PluginsProvider({ children }: { children: ReactNode }) {
  const { setReadError, setError } = useFeedbackRuntime();
  const [extPlugins, setExtPlugins] = useState<ExtPluginMarketOverview | null>(() => readCached<ExtPluginMarketOverview>("extPlugins"));
  const [builtinPlugins, setBuiltinPluginsState] = useState<PluginState[] | null>(() => readCached<PluginState[]>("builtinPlugins"));

  const refreshExtPlugins = useCallback(async () => {
    try {
      const ov = await berthApi.getExtPlugins();
      setExtPlugins(ov);
      writeCached("extPlugins", ov);
      setReadError("extPlugins", null);
    } catch (err) {
      // 保留缓存，失败原因记在分区上，由插件页就地说明
      setReadError("extPlugins", classifyError(err as Error));
    }
  }, [setReadError]);

  const refreshBuiltinPlugins = useCallback(async () => {
    try {
      const rows = await berthApi.getPlugins();
      setBuiltinPluginsState(rows);
      writeCached("builtinPlugins", rows);
      setReadError("builtinPlugins", null);
    } catch (err) {
      setBuiltinPluginsState((prev) => prev ?? []);
      setReadError("builtinPlugins", classifyError(err as Error));
    }
  }, [setReadError]);

  const setBuiltinPlugins = useCallback((rows: PluginState[]) => {
    setBuiltinPluginsState(rows);
    writeCached("builtinPlugins", rows);
  }, []);

  const pluginCapability = useCallback(
    (id: string) => resolvePluginCapability(extPlugins?.plugins, builtinPlugins, id),
    [extPlugins, builtinPlugins],
  );

  const activeMenuActions = useCallback(
    (menu: ExtPluginActionSpec["menu"]) => {
      const out: { plugin: ExtPluginView; action: ExtPluginActionSpec }[] = [];
      for (const p of extPlugins?.plugins ?? []) {
        if (!p.installed || !p.enabled || !p.ready) continue;
        for (const a of p.actions ?? []) {
          if (a.menu === menu) out.push({ plugin: p, action: a });
        }
      }
      return out;
    },
    [extPlugins],
  );

  const invokePluginAction = useCallback(
    async (pluginId: string, actionId: string, params: Record<string, string>) => {
      try {
        await berthApi.invokeExtPluginAction(pluginId, actionId, params);
      } catch (err) {
        setError(classifyError(err as Error));
      }
    },
    [setError],
  );

  const openWithWinc = useCallback(
    async (pathOrFile: string, line?: number) => {
      try {
        await berthApi.launchOpener("", "", pathOrFile, line ?? 0);
      } catch (err) {
        setError(classifyError(err as Error));
      }
    },
    [setError],
  );

  const value = useMemo<PluginsValue>(
    () => ({
      extPlugins,
      builtinPlugins,
      pluginCapability,
      activeMenuActions,
      invokePluginAction,
      refreshExtPlugins,
      refreshBuiltinPlugins,
      setBuiltinPlugins,
      openWithWinc,
    }),
    [
      extPlugins,
      builtinPlugins,
      pluginCapability,
      activeMenuActions,
      invokePluginAction,
      refreshExtPlugins,
      refreshBuiltinPlugins,
      setBuiltinPlugins,
      openWithWinc,
    ],
  );

  return <PluginsCtx.Provider value={value}>{children}</PluginsCtx.Provider>;
}

export function usePlugins(): PluginsValue {
  const ctx = useContext(PluginsCtx);
  if (!ctx) throw new Error("usePlugins must be used inside PluginsProvider");
  return ctx;
}
