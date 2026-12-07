import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  berthApi,
  classifyError,
  detectClientPlatform,
  getWindowSessionKey,
  normalizeRuntime,
  onDesktopEvent,
  type StructuredUIError,
} from "../api/client";
import type {
  DockerInventory,
  HeaderSummary,
  MemorySample,
  MonitorView,
  PortPulse,
  PortPulseEvent,
  RuntimeSnapshot,
} from "../api/types";
import { readCached, writeCached } from "./cache";
import { useFeedbackRuntime } from "./feedback";
import { useNav } from "./nav";
import { usePlugins } from "./plugins";
import type { MachineSubTab, SettingsSubTab } from "./types";

export interface MachineValue {
  summary: HeaderSummary | null;
  platform: "windows" | "darwin";
  monitor: MonitorView | null;
  runtime: RuntimeSnapshot | null;
  runtimeReadError: StructuredUIError | null;
  livePorts: PortPulse[];
  livePortMap: ReadonlyMap<number, PortPulse>;
  processPaused: boolean;
  setProcessPaused: (paused: boolean) => void;
  sortMode: "stable" | "realtime";
  setSortMode: (mode: "stable" | "realtime") => void;
  docker: DockerInventory | null;
  memory: MemorySample | null;
  wincReady: boolean;
  refreshHeader: () => Promise<void>;
  refreshRuntime: (fresh?: boolean, nextSnap?: RuntimeSnapshot) => Promise<void>;
  /** 本机页轻量刷新：容器列表 + 内存采样。 */
  refreshMachine: (fresh?: boolean) => Promise<void>;
}

interface MachineInternalValue {
  acceptMemory: (sample: MemorySample) => void;
  acceptDocker: (inventory: DockerInventory) => void;
  refreshMonitor: () => Promise<void>;
}

const MachineCtx = createContext<MachineValue | null>(null);
const MachineInternalCtx = createContext<MachineInternalValue | null>(null);

export function MachineProvider({ children }: { children: ReactNode }) {
  const { workspace } = useNav();
  const { navigate } = useNav();
  const { trackLoad, noteUpdated, setError } = useFeedbackRuntime();
  const { pluginCapability } = usePlugins();

  const [livePorts, setLivePorts] = useState<PortPulse[]>([]);
  const [processPaused, setProcessPaused] = useState(false);
  const [sortMode, setSortMode] = useState<"stable" | "realtime">("stable");
  const [summary, setSummary] = useState<HeaderSummary | null>(() => readCached<HeaderSummary>("summary"));
  const [monitor, setMonitor] = useState<MonitorView | null>(() => readCached<MonitorView>("monitor"));
  const [runtime, setRuntime] = useState<RuntimeSnapshot | null>(() => readCached<RuntimeSnapshot>("runtime"));
  const [runtimeReadError, setRuntimeReadError] = useState<StructuredUIError | null>(null);
  const [memory, setMemory] = useState<MemorySample | null>(() => readCached<MemorySample>("memory"));
  const [docker, setDocker] = useState<DockerInventory | null>(() => readCached<DockerInventory>("docker"));
  const runtimeReads = useRef(0);

  const refreshHeader = useCallback(async () => {
    try {
      const hdr = await berthApi.getHeaderSummaryForWindow();
      setSummary(hdr);
      writeCached("summary", { ...hdr, pending_nav: undefined });
      if (hdr.pending_nav) {
        const [rawWs, rawSub] = hdr.pending_nav.split(":");
        if (rawWs === "settings" || rawWs === "sync") {
          navigate({ workspace: "settings", settingsTab: (rawSub as SettingsSubTab) || "statusbar" });
        } else if (rawWs === "machine" || rawWs === "runtime") {
          navigate({ workspace: "machine", machineTab: rawSub === "processes" ? "resources" : (rawSub as MachineSubTab) || "resources" });
        } else if (rawWs === "projects" || rawWs === "fleet") {
          navigate({ workspace: "projects" });
        } else if (rawWs === "space" || rawWs === "storage") {
          navigate({ workspace: "space", spaceTab: rawSub === "recycle" ? "recycle" : "volumes" });
        } else if (rawWs === "hosts" || rawWs === "ssh") {
          navigate({ workspace: "hosts" });
        } else if (rawWs === "plugins") {
          navigate({ workspace: "plugins" });
        } else if (rawWs === "activity") {
          navigate({ workspace: "activity" });
        } else {
          navigate({ workspace: "overview" });
        }
      }
    } catch {
      // keep optimistic state
    }
  }, [navigate]);

  const refreshRuntime = useCallback(async (fresh = false, nextSnap?: RuntimeSnapshot) => {
    const sequence = ++runtimeReads.current;
    if (nextSnap) {
      setRuntime((current) => {
        const chosen = !current || nextSnap.sampled_at >= current.sampled_at ? nextSnap : current;
        writeCached("runtime", chosen);
        return chosen;
      });
      setRuntimeReadError(null);
      noteUpdated();
      void refreshHeader();
      return;
    }
    try {
      const snap = await (fresh ? trackLoad(() => berthApi.getRuntime(true)) : berthApi.getRuntime(false));
      if (sequence !== runtimeReads.current) return;
      setRuntime((current) => {
        if (current && current.sampled_at > snap.sampled_at) return current;
        writeCached("runtime", snap);
        return snap;
      });
      setRuntimeReadError(null);
      void refreshHeader();
    } catch (err) {
      if (sequence === runtimeReads.current) setRuntimeReadError(classifyError(err as Error));
    }
  }, [refreshHeader, noteUpdated, trackLoad]);

  const refreshMachine = useCallback(async (fresh = false) => {
    try {
      const [dk, mem] = await trackLoad(() =>
        Promise.all([berthApi.getDockerContainers(fresh), berthApi.sampleMemory(fresh).catch(() => null)]),
      );
      setDocker(dk);
      writeCached("docker", dk);
      if (mem) {
        setMemory(mem);
        writeCached("memory", mem);
      }
    } catch (err) {
      setError(classifyError(err as Error));
    }
  }, [setError, trackLoad]);

  const acceptMemory = useCallback((sample: MemorySample) => {
    setMemory(sample);
    writeCached("memory", sample);
  }, []);

  const acceptDocker = useCallback((inventory: DockerInventory) => {
    setDocker(inventory);
    writeCached("docker", inventory);
  }, []);

  const refreshMonitor = useCallback(async () => {
    const next = await berthApi.getMonitor(0);
    setMonitor(next);
    writeCached("monitor", next);
  }, []);

  useEffect(() => {
    const pushDemand = () => {
      const visible = document.visibilityState === "visible";
      void berthApi.setWindowSamplingDemand(getWindowSessionKey(), visible, workspace, processPaused).catch(() => undefined);
    };
    pushDemand();
    document.addEventListener("visibilitychange", pushDemand);
    return () => document.removeEventListener("visibilitychange", pushDemand);
  }, [workspace, processPaused]);

  useEffect(() => {
    const offs = [
      onDesktopEvent<HeaderSummary>("header:changed", (hdr) => {
        setSummary((current) => {
          const next = { ...hdr, pending_nav: current?.pending_nav };
          writeCached("summary", { ...hdr, pending_nav: undefined });
          return next;
        });
      }),
      onDesktopEvent<MonitorView>("monitor:changed", (m) => {
        if (workspace !== "machine" && workspace !== "settings") return;
        setMonitor(m);
        writeCached("monitor", m);
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [workspace]);

  useEffect(() => {
    const offs = [
      onDesktopEvent<PortPulseEvent>("ports:pulse", (evt) => {
        setLivePorts(evt?.ports ?? []);
        noteUpdated();
      }),
      onDesktopEvent<Partial<RuntimeSnapshot>>("runtime:changed", (snap) => {
        const next = normalizeRuntime(snap);
        setRuntime((current) => {
          const chosen = !current || next.sampled_at >= current.sampled_at ? next : current;
          writeCached("runtime", chosen);
          return chosen;
        });
        setRuntimeReadError(null);
        noteUpdated();
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [noteUpdated]);

  const livePortMap = useMemo(() => {
    const map = new Map<number, PortPulse>();
    for (const p of livePorts) map.set(p.port, p);
    return map;
  }, [livePorts]);

  const platform: "windows" | "darwin" = useMemo(() => {
    if (summary?.platform === "darwin") return "darwin";
    if (summary?.platform === "windows") return "windows";
    return detectClientPlatform();
  }, [summary?.platform]);

  const wincReady = useMemo(() => pluginCapability("winc").state === "ready", [pluginCapability]);

  const value = useMemo<MachineValue>(
    () => ({
      summary,
      platform,
      monitor,
      runtime,
      runtimeReadError,
      livePorts,
      livePortMap,
      processPaused,
      setProcessPaused,
      sortMode,
      setSortMode,
      docker,
      memory,
      wincReady,
      refreshHeader,
      refreshRuntime,
      refreshMachine,
    }),
    [
      summary,
      platform,
      monitor,
      runtime,
      runtimeReadError,
      livePorts,
      livePortMap,
      processPaused,
      sortMode,
      docker,
      memory,
      wincReady,
      refreshHeader,
      refreshRuntime,
      refreshMachine,
    ],
  );

  const internal = useMemo<MachineInternalValue>(
    () => ({ acceptMemory, acceptDocker, refreshMonitor }),
    [acceptMemory, acceptDocker, refreshMonitor],
  );

  return (
    <MachineInternalCtx.Provider value={internal}>
      <MachineCtx.Provider value={value}>{children}</MachineCtx.Provider>
    </MachineInternalCtx.Provider>
  );
}

export function useMachine(): MachineValue {
  const ctx = useContext(MachineCtx);
  if (!ctx) throw new Error("useMachine must be used inside MachineProvider");
  return ctx;
}

/** state 内部跨领域协作使用；页面组件统一走 useMachine。 */
export function useMachineInternals(): MachineInternalValue {
  const ctx = useContext(MachineInternalCtx);
  if (!ctx) throw new Error("useMachineInternals must be used inside MachineProvider");
  return ctx;
}
