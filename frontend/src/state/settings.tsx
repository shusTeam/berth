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
import { berthApi, classifyError } from "../api/client";
import type {
  DetectedAgentPreset,
  EffectiveActivityPolicy,
  OpenersOverview,
  StatusLayoutConfig,
  SyncWorkspaceRaw,
} from "../api/types";
import { readCached, writeCached } from "./cache";
import { t } from "../i18n";
import { useFeedbackRuntime } from "./feedback";
import { useMachine } from "./machine";

export interface SettingsValue {
  sync: SyncWorkspaceRaw | null;
  activityPolicy: EffectiveActivityPolicy | null;
  middleClickNewWindow: boolean;
  ignoredPatterns: string[];
  autostart: boolean | null;
  statusLayout: StatusLayoutConfig | null;
  detectedAgents: DetectedAgentPreset[] | null;
  openersOverview: OpenersOverview | null;
  refreshSync: (fresh?: boolean) => Promise<void>;
  refreshAutostart: () => Promise<void>;
  setAutostartState: (val: boolean) => void;
  refreshDetectedAgents: () => Promise<void>;
  saveStatusLayout: (patch: Partial<StatusLayoutConfig>) => Promise<void>;
  refreshOpeners: () => Promise<void>;
  acceptOpenersOverview: (overview: OpenersOverview) => void;
}

interface SettingsInternalValue {
  acceptActivityPolicy: (policy: EffectiveActivityPolicy) => void;
}

const SettingsCtx = createContext<SettingsValue | null>(null);
const SettingsInternalCtx = createContext<SettingsInternalValue | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const { trackLoad, setReadError } = useFeedbackRuntime();
  const { refreshHeader } = useMachine();
  const [sync, setSync] = useState<SyncWorkspaceRaw | null>(() => readCached<SyncWorkspaceRaw>("sync"));
  const [openersOverview, setOpenersOverview] = useState<OpenersOverview | null>(() => readCached<OpenersOverview>("openers"));
  const [activityPolicy, setActivityPolicy] = useState<EffectiveActivityPolicy | null>(null);
  const [ignoredPatterns, setIgnoredPatterns] = useState<string[]>([]);
  const [autostart, setAutostart] = useState<boolean | null>(() => readCached<boolean>("autostart"));
  const [detectedAgents, setDetectedAgents] = useState<DetectedAgentPreset[] | null>(() => readCached<DetectedAgentPreset[]>("detectedAgents"));
  const [statusLayout, setStatusLayout] = useState<StatusLayoutConfig | null>(() => readCached<StatusLayoutConfig>("statusLayout"));
  const statusLayoutDraft = useRef(statusLayout);
  const statusLayoutDirty = useRef(false);
  const statusLayoutWrites = useRef(Promise.resolve());
  const openersRevision = useRef(0);

  const refreshSync = useCallback(async (fresh = false) => {
    try {
      const [sy, ly, pol, ign] = await trackLoad(() =>
        Promise.all([
          berthApi.getSyncWorkspace(fresh),
          berthApi.getStatusLayout().catch((err: Error) => {
            setReadError("statusLayout", classifyError(err));
            return null;
          }),
          berthApi.getActivityPolicy().catch(() => null),
          berthApi.getIgnoredPatterns().catch(() => null),
        ]),
      );
      setSync(sy);
      writeCached("sync", sy);
      setReadError("sync", null);
      if (ly) setReadError("statusLayout", null);
      if (ly && !statusLayoutDirty.current) {
        statusLayoutDraft.current = ly;
        setStatusLayout(ly);
        writeCached("statusLayout", ly);
      }
      if (pol) setActivityPolicy(pol);
      if (ign) setIgnoredPatterns(ign);
      void refreshHeader();
    } catch (err) {
      setReadError("sync", classifyError(err as Error));
    }
  }, [refreshHeader, setReadError, trackLoad]);

  const refreshAutostart = useCallback(async () => {
    try {
      const val = await berthApi.getAutostart();
      setAutostart(val);
      writeCached("autostart", val);
    } catch {
      // keep cached
    }
  }, []);

  const setAutostartState = useCallback((val: boolean) => {
    setAutostart(val);
    writeCached("autostart", val);
  }, []);

  const refreshDetectedAgents = useCallback(async () => {
    try {
      const rows = await berthApi.getDetectedAgents();
      setDetectedAgents(rows);
      writeCached("detectedAgents", rows);
    } catch {
      setDetectedAgents((prev) => prev ?? []);
    }
  }, []);

  const acceptOpenersOverview = useCallback((overview: OpenersOverview) => {
    openersRevision.current++;
    setOpenersOverview(overview);
    writeCached("openers", overview);
  }, []);

  const refreshOpeners = useCallback(async () => {
    const revision = openersRevision.current;
    try {
      const ov = await berthApi.getOpenersOverview();
      if (revision === openersRevision.current) acceptOpenersOverview(ov);
    } catch {
      // keep cached
    }
  }, [acceptOpenersOverview]);

  const saveStatusLayout = useCallback((patch: Partial<StatusLayoutConfig>) => {
    if (!statusLayoutDraft.current) return Promise.reject(new Error(t("common.store.monitorNotLoaded")));
    const next = { ...statusLayoutDraft.current, ...patch };
    statusLayoutDirty.current = true;
    statusLayoutDraft.current = next;
    setStatusLayout(next);
    const write = statusLayoutWrites.current.then(async () => {
      const saved = await berthApi.saveStatusLayout(next);
      writeCached("statusLayout", saved);
      if (statusLayoutDraft.current === next) {
        statusLayoutDirty.current = false;
        statusLayoutDraft.current = saved;
        setStatusLayout(saved);
      }
    });
    statusLayoutWrites.current = write.catch(() => undefined);
    return write;
  }, []);

  const acceptActivityPolicy = useCallback((policy: EffectiveActivityPolicy) => {
    setActivityPolicy(policy);
  }, []);

  useEffect(() => {
    if (!statusLayout) return;
    document.documentElement.setAttribute("data-compact", statusLayout.compact ? "true" : "false");
  }, [statusLayout]);

  const middleClickNewWindow = activityPolicy?.middle_click_new_window ?? true;

  const value = useMemo<SettingsValue>(
    () => ({
      sync,
      activityPolicy,
      middleClickNewWindow,
      ignoredPatterns,
      autostart,
      statusLayout,
      detectedAgents,
      openersOverview,
      refreshSync,
      refreshAutostart,
      setAutostartState,
      refreshDetectedAgents,
      saveStatusLayout,
      refreshOpeners,
      acceptOpenersOverview,
    }),
    [
      sync,
      activityPolicy,
      middleClickNewWindow,
      ignoredPatterns,
      autostart,
      statusLayout,
      detectedAgents,
      openersOverview,
      refreshSync,
      refreshAutostart,
      setAutostartState,
      refreshDetectedAgents,
      saveStatusLayout,
      refreshOpeners,
      acceptOpenersOverview,
    ],
  );

  const internal = useMemo<SettingsInternalValue>(() => ({ acceptActivityPolicy }), [acceptActivityPolicy]);

  return (
    <SettingsInternalCtx.Provider value={internal}>
      <SettingsCtx.Provider value={value}>{children}</SettingsCtx.Provider>
    </SettingsInternalCtx.Provider>
  );
}

export function useSettingsStore(): SettingsValue {
  const ctx = useContext(SettingsCtx);
  if (!ctx) throw new Error("useSettingsStore must be used inside SettingsProvider");
  return ctx;
}

/** state 内部跨领域协作使用；页面组件统一走 useSettingsStore。 */
export function useSettingsInternals(): SettingsInternalValue {
  const ctx = useContext(SettingsInternalCtx);
  if (!ctx) throw new Error("useSettingsInternals must be used inside SettingsProvider");
  return ctx;
}
