import { TextField } from "./ui/controls";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  berthApi,
  classifyError,
  detectClientPlatform,
  onDesktopEvent,
  type StructuredUIError,
} from "./api/client";
import type { Appearance, UpdaterSnapshot } from "./api/types";
import { t as translate, useI18n, type LocalePref } from "./i18n";
import {
  buildUnifiedRecycleItems,
  formatBytes,
  getRecycleGroupLabel,
  type RecycleGroupKey,
} from "./api/viewModels";
import { describeHostLiveState } from "./charts/HostVitalMiniBars";
import { appearanceDefaults } from "./ui/AppearanceControls";
import { MorphIcon } from "./ui/MorphIcon";
import {
  computeWindowSizeTier,
  OverviewActionRow,
  OverviewCard,
  OverviewFoldSection,
  OverviewHotspotSection,
  OverviewRunTimeline,
  useOverviewCardController,
  type HotspotTipItem,
  type MeterCapsuleSpec,
  type TimelineStepView,
} from "./ui/RightOpsDock";
import {
  contextKeyForEntityType,
  getRightPaneContextKey,
  RIGHT_PANE_DEFAULT_W,
  RIGHT_PANE_MIN_W,
  RIGHT_PANE_STORAGE_KEY,
  RIGHT_PANE_XL_DEFAULT_W,
  RightWorkbenchPane,
  snapOddPaneWidth,
  useRightWorkbenchController,
  type RightWorkbenchTarget,
} from "./ui/RightWorkbenchPane";
import {
  isRightPaneEnabledView,
  useBerthStore,
  type ActivitySubTab,
  type EnvSubTab,
  type HostsSubTab,
  type MachineSubTab,
  type PluginsSubTab,
  type ProjectsSubTab,
  type SettingsSubTab,
  type SpaceSubTab,
} from "./state/BerthStore";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  NavRail,
  OverlayDialog,
  StatusBadge,
  TitleBar,
  ToastPill,
  ViewStage,
  type NavSubItem,
  type ThemeMode,
  type TitleBreadcrumb,
  type WorkspaceKey,
} from "./ui/primitives";
import { ActivityWorkspace } from "./workspaces/AgentActivity";
import { ProjectImportPane, ProjectsWorkspace } from "./workspaces/FleetWorkspace";
import { PluginsWorkspace } from "./workspaces/MonitorSettings";
import { ProjectWindowApp, type ProjectWindowTab } from "./workspaces/ProjectWindowApp";
import { MachineWorkspace, OverviewWorkspace } from "./workspaces/RuntimeWorkspace";
import { SSHBackupRightPane } from "./workspaces/SSHBackupMigrationView";
import { SSHWorkbenchView } from "./workspaces/SSHWorkbenchView";
import {
  HostBatchRecipePane,
  HostCreatePane,
  HostImportConfigPane,
  HostsWorkspace,
  SSHVaultKeychainPanel,
  SSHVaultTunnelsPanel,
} from "./workspaces/SSHWorkspace";
import { SpaceRightPane, SpaceWorkspace } from "./workspaces/StorageWorkspace";
import { EnvWorkspace, SettingsWorkspace } from "./workspaces/SyncWorkspace";

const THEME_STORAGE_KEY = "berth.theme.mode";
const APPEARANCE_CACHE_KEY = "berth.cache.v2.appearance";

const MAIN_PROTECT_W = 641;
const RAIL_EXPANDED_W = 175;
const RAIL_COLLAPSED_W = 57;
const MIN_MAIN_WINDOW_W = 699;
const MIN_DUAL_PANE_SCREEN_W = RAIL_COLLAPSED_W + MAIN_PROTECT_W + RIGHT_PANE_MIN_W; // 1079

const WORKSPACE_ORDER: WorkspaceKey[] = [
  "overview",
  "projects",
  "machine",
  "hosts",
  "space",
  "env",
  "plugins",
  "settings",
  "activity",
];

function readAppearanceCache(): Appearance | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(APPEARANCE_CACHE_KEY);
    return raw ? { ...appearanceDefaults, ...(JSON.parse(raw) as Partial<Appearance>) } : null;
  } catch {
    return null;
  }
}

function writeAppearanceCache(prefs: Appearance): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...prefs, wallpaper: "" }));
  } catch {
    // ignore
  }
}

function resolveEffectiveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function scoreToken(token: string, text: string): number {
  if (!token) return 1;
  const direct = text.indexOf(token);
  if (direct >= 0) {
    const boundary = direct === 0 || /[\s·:/\-_@]/.test(text[direct - 1]) ? 240 : 0;
    return 1000 + boundary - Math.min(direct, 200);
  }
  let qi = 0;
  let score = 0;
  let prev = -2;
  for (let i = 0; i < text.length && qi < token.length; i++) {
    if (text[i] === token[qi]) {
      score += 40;
      if (i === prev + 1) score += 35;
      if (i === 0 || /[\s·:/\-_@]/.test(text[i - 1])) score += 30;
      prev = i;
      qi++;
    }
  }
  return qi === token.length ? score : -1;
}

function scoreFuzzyItem(query: string, primary: string, secondary: string): number {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 1;
  const p = primary.toLowerCase();
  const s = secondary.toLowerCase();
  let total = 0;
  for (const tok of tokens) {
    const ps = scoreToken(tok, p);
    const ss = scoreToken(tok, s);
    const best = Math.max(ps >= 0 ? ps * 1.4 : -1, ss);
    if (best < 0) return -1;
    total += best;
  }
  return total;
}

type CommandGroup = "quick" | "services" | "projects" | "hosts" | "plugins" | "nav";

function getCommandGroupLabel(group: CommandGroup): string {
  switch (group) {
    case "quick":
      return translate("settings.palette.group.quick");
    case "services":
      return translate("settings.palette.group.services");
    case "projects":
      return translate("settings.palette.group.projects");
    case "hosts":
      return translate("settings.palette.group.hosts");
    case "plugins":
      return translate("settings.palette.group.plugins");
    case "nav":
      return translate("settings.palette.group.nav");
  }
}

interface SpotlightItem {
  id: string;
  group: CommandGroup;
  badge: string;
  tone: "ok" | "warn" | "danger" | "info" | "neutral";
  title: string;
  subtitle: string;
  keywords?: string;
  shortcut?: string;
  actionHint?: string;
  action: () => void;
}

function getSpaceCategoryLabel(key: string): string {
  switch (key) {
    case "cache":
    case "artifact":
    case "docker":
    case "toolchain":
    case "backup":
      return getRecycleGroupLabel(key);
    case "all":
      return translate("settings.spaceCategory.all");
    case "safe":
      return translate("settings.spaceCategory.safe");
    case "project-data":
      return translate("settings.spaceCategory.projectData");
    case "applications":
      return translate("settings.spaceCategory.applications");
    case "personal":
      return translate("settings.spaceCategory.personal");
    case "system":
      return translate("settings.spaceCategory.system");
    case "trash":
      return translate("settings.spaceCategory.trash");
    default:
      return key;
  }
}

export function App() {
  const store = useBerthStore();
  const { pref: localePref, setLocalePref, locale, t } = useI18n();
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
  });
  const [updaterSnap, setUpdaterSnap] = useState<UpdaterSnapshot | null>(null);

  useEffect(() => {
    let active = true;
    const off = onDesktopEvent<UpdaterSnapshot>("updater:state", (next) => {
      if (active && next) setUpdaterSnap(next);
    });
    if (typeof berthApi.getUpdaterSnapshot === "function") {
      void berthApi
        .getUpdaterSnapshot()
        .then((res) => {
          if (active && res) setUpdaterSnap(res);
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
      off();
    };
  }, []);

  const cachedAppearance = useMemo(() => readAppearanceCache(), []);
  const [appearance, setAppearance] = useState<Appearance>(() => cachedAppearance ?? appearanceDefaults);
  const appearanceRef = useRef(appearance);
  const savedAppearance = useRef(appearance);
  const [appearanceError, setAppearanceError] = useState<StructuredUIError | null>(null);
  const appearanceSaves = useRef(Promise.resolve());

  useEffect(() => {
    let active = true;
    berthApi
      .getAppearance()
      .then((prefs) => {
        if (!active) return;
        appearanceRef.current = prefs;
        savedAppearance.current = prefs;
        setAppearance(prefs);
        writeAppearanceCache(prefs);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const changeAppearance = useCallback((patch: Partial<Appearance>, persist = true) => {
    const next = { ...appearanceRef.current, ...patch };
    appearanceRef.current = next;
    setAppearance(next);
    writeAppearanceCache(next);
    if (!persist) return;
    appearanceSaves.current = appearanceSaves.current
      .then(async () => {
        await berthApi.saveAppearance(next);
        savedAppearance.current = { ...next, wallpaper: appearanceRef.current.wallpaper };
        setAppearanceError(null);
      })
      .catch((cause: Error) => {
        const restored = { ...savedAppearance.current, wallpaper: appearanceRef.current.wallpaper };
        appearanceRef.current = restored;
        setAppearance(restored);
        writeAppearanceCache(restored);
        const err = classifyError(cause);
        err.message = translate("settings.app.appearanceSaveFailed", { message: err.message });
        setAppearanceError(err);
      });
  }, []);

  const handleLocaleChange = useCallback(
    (next: LocalePref) => {
      setLocalePref(next);
      changeAppearance({ locale: next }, false);
      if (typeof berthApi.setLocale === "function") {
        void berthApi.setLocale(next).catch((cause) => store.setError(classifyError(cause as Error)));
      }
    },
    [changeAppearance, setLocalePref, store],
  );

  const changeWallpaper = async (file: File | null) => {
    try {
      if (file && file.size > 16 * 1024 * 1024) throw new Error(t("settings.app.wallpaperTooLarge"));
      const encoded = file
        ? await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
            reader.onerror = () => reject(new Error(t("settings.app.wallpaperReadFailed")));
            reader.readAsDataURL(file);
          })
        : "";
      const wallpaper = await berthApi.setWallpaper(encoded);
      changeAppearance({ wallpaper }, false);
      setAppearanceError(null);
      store.showToast(wallpaper ? t("settings.app.wallpaperUpdated") : t("settings.app.wallpaperRemoved"));
    } catch (cause) {
      setAppearanceError(classifyError(cause as Error));
    }
  };

  useEffect(() => {
    const root = document.documentElement;
    const style = root.style;
    if (appearance.accent) {
      style.setProperty("--user-accent", appearance.accent);
      const channels = [1, 3, 5].map((offset) => {
        const value = parseInt(appearance.accent.slice(offset, offset + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      style.setProperty("--user-accent-contrast", luminance > 0.179 ? "#000" : "#fff");
    } else {
      style.removeProperty("--user-accent");
      style.removeProperty("--user-accent-contrast");
    }
    style.setProperty("--ui-type-scale", String(appearance.text_size / 100));
    if (appearance.compact_rows) {
      root.setAttribute("data-compact-rows", "true");
    } else {
      root.removeAttribute("data-compact-rows");
    }
  }, [appearance.accent, appearance.text_size, appearance.compact_rows]);

  const appRootRef = useRef<HTMLDivElement>(null);
  const centerStageRef = useRef<HTMLDivElement>(null);
  const [shellWidth, setShellWidth] = useState<number>(() =>
    typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1541,
  );
  const [maximised, setMaximised] = useState(false);
  const [compactRailExpanded, setCompactRailExpanded] = useState(false);
  const [paneSyncPhase, setPaneSyncPhase] = useState<"idle" | "opening" | "closing">("idle");
  const [lockedCenterWidthPx, setLockedCenterWidthPx] = useState<number | null>(null);
  const [lockedAvailWidthPx, setLockedAvailWidthPx] = useState<number | null>(null);
  const paneSyncPhaseRef = useRef(paneSyncPhase);
  paneSyncPhaseRef.current = paneSyncPhase;
  const syncSeqRef = useRef(0);
  const accordionExpandedRef = useRef(false);
  const lastWasAccordionCloseRef = useRef(false);
  const lastIdleCenterWRef = useRef<number | null>(null);

  const rightPaneAllowed = isRightPaneEnabledView({
    workspace: store.workspace,
    projectsTab: store.projectsTab,
    hostsTab: store.hostsTab,
  });
  const activeContextKey = getRightPaneContextKey({
    workspace: store.workspace,
    projectsTab: store.projectsTab,
    hostsTab: store.hostsTab,
  });

  const hasRealScreenW = typeof window !== "undefined" && window.screen?.availWidth > 0;
  const screenAvailW = hasRealScreenW ? window.screen.availWidth : shellWidth;
  const forcePaneFullscreen = maximised
    ? shellWidth < MIN_DUAL_PANE_SCREEN_W
    : hasRealScreenW
      ? screenAvailW < MIN_DUAL_PANE_SCREEN_W
      : shellWidth < MIN_MAIN_WINDOW_W;
  const workbench = useRightWorkbenchController(forcePaneFullscreen, activeContextKey);

  const isWorkbenchDocked = workbench.mode === "docked";
  const wasDockedRef = useRef(false);

  const [userRightPaneWidth, setUserRightPaneWidth] = useState<number | null>(() => {
    if (typeof localStorage === "undefined") return null;
    const raw = Number(localStorage.getItem(RIGHT_PANE_STORAGE_KEY));
    return Number.isFinite(raw) && raw >= RIGHT_PANE_MIN_W ? snapOddPaneWidth(raw, RIGHT_PANE_MIN_W, 4095) : null;
  });

  const handleResizeRightPaneWidth = useCallback((nextWidth: number) => {
    const snapped = snapOddPaneWidth(nextWidth, RIGHT_PANE_MIN_W, 4095);
    setUserRightPaneWidth(snapped);
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(RIGHT_PANE_STORAGE_KEY, String(snapped));
    }
  }, []);

  const handleResetRightPaneWidth = useCallback(() => {
    setUserRightPaneWidth(null);
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(RIGHT_PANE_STORAGE_KEY);
    }
  }, []);

  const baseTier = computeWindowSizeTier(shellWidth);
  const defaultRightPaneWidth = baseTier === "xlarge" ? RIGHT_PANE_XL_DEFAULT_W : RIGHT_PANE_DEFAULT_W;
  const desiredRightPaneWidth = userRightPaneWidth ?? defaultRightPaneWidth;

  const startingAccordionOpen = isWorkbenchDocked && !wasDockedRef.current && !maximised;
  const startingAccordionClose =
    !isWorkbenchDocked && wasDockedRef.current && accordionExpandedRef.current && !maximised;
  const activeSyncPhase: "idle" | "opening" | "closing" = startingAccordionOpen
    ? "opening"
    : startingAccordionClose
      ? "closing"
      : paneSyncPhase;

  const willExpandWindow =
    isWorkbenchDocked &&
    (!wasDockedRef.current || paneSyncPhase === "opening") &&
    !maximised &&
    screenAvailW >= MIN_DUAL_PANE_SCREEN_W;
  const baseShellForExpand = lockedAvailWidthPx ?? shellWidth;
  const shellForPaneClamp = willExpandWindow
    ? Math.max(shellWidth, Math.min(screenAvailW, baseShellForExpand + desiredRightPaneWidth))
    : shellWidth;

  const maxRightPaneWidth = snapOddPaneWidth(
    Math.max(RIGHT_PANE_MIN_W, shellForPaneClamp - MIN_MAIN_WINDOW_W),
    RIGHT_PANE_MIN_W,
    Math.max(RIGHT_PANE_MIN_W, shellForPaneClamp - MIN_MAIN_WINDOW_W),
  );
  const effectiveRightPaneWidth = snapOddPaneWidth(
    desiredRightPaneWidth,
    RIGHT_PANE_MIN_W,
    maxRightPaneWidth,
  );

  const computedAvailW = isWorkbenchDocked ? Math.max(0, shellWidth - effectiveRightPaneWidth) : shellWidth;
  const lastDockedAvailWRef = useRef(computedAvailW);
  if (isWorkbenchDocked && activeSyncPhase === "idle") {
    lastDockedAvailWRef.current = computedAvailW;
  }
  const effectiveLockedAvailW = startingAccordionOpen
    ? (lockedAvailWidthPx ?? shellWidth)
    : startingAccordionClose
      ? (lockedAvailWidthPx ?? lastDockedAvailWRef.current)
      : lockedAvailWidthPx;
  const availW = activeSyncPhase !== "idle" && effectiveLockedAvailW !== null ? effectiveLockedAvailW : computedAvailW;
  const fallbackLockedCenterWRef = useRef(MAIN_PROTECT_W);
  fallbackLockedCenterWRef.current = Math.max(
    MAIN_PROTECT_W,
    Math.round((isWorkbenchDocked ? shellWidth : computedAvailW) - (appearance.collapsed ? RAIL_COLLAPSED_W : RAIL_EXPANDED_W)),
  );
  const effectiveLockedCenterW =
    lockedCenterWidthPx ??
    (activeSyncPhase !== "idle" ? (lastIdleCenterWRef.current ?? fallbackLockedCenterWRef.current) : null);

  const overviewTargetW = baseTier === "xlarge" ? 295 : 275;
  const userWantsRailCollapsed = appearance.collapsed;
  const minAvailWithOverview =
    (userWantsRailCollapsed ? RAIL_COLLAPSED_W : RAIL_EXPANDED_W) + MAIN_PROTECT_W + overviewTargetW;
  const overviewBlockedByProtect = availW < minAvailWithOverview;

  const overviewCard = useOverviewCardController(
    availW,
    isWorkbenchDocked,
    overviewBlockedByProtect,
  );

  const desiredRightPaneWidthRef = useRef(desiredRightPaneWidth);
  desiredRightPaneWidthRef.current = desiredRightPaneWidth;

  useLayoutEffect(() => {
    const measureCenterWidth = () => {
      if (lastIdleCenterWRef.current && lastIdleCenterWRef.current > 0) {
        return lastIdleCenterWRef.current;
      }
      const measured = centerStageRef.current?.getBoundingClientRect().width;
      if (measured && measured > 0) {
        return Math.round(measured);
      }
      return fallbackLockedCenterWRef.current;
    };

    if (isWorkbenchDocked) {
      if (!wasDockedRef.current) {
        wasDockedRef.current = true;
        const seq = ++syncSeqRef.current;
        if (!maximised) {
          accordionExpandedRef.current = true;
          lastWasAccordionCloseRef.current = false;
          setLockedCenterWidthPx(measureCenterWidth());
          setLockedAvailWidthPx(typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : shellWidth);
          setPaneSyncPhase("opening");
        } else {
          accordionExpandedRef.current = false;
        }
        void berthApi
          .syncMainWindowRightPane(true, desiredRightPaneWidthRef.current)
          .catch(() => undefined)
          .finally(() => {
            if (syncSeqRef.current !== seq) return;
            if (typeof window !== "undefined" && window.innerWidth > 0) {
              setShellWidth(window.innerWidth);
            }
            setPaneSyncPhase("idle");
            setLockedCenterWidthPx(null);
            setLockedAvailWidthPx(null);
          });
      }
      return;
    }

    if (wasDockedRef.current) {
      wasDockedRef.current = false;
      const seq = ++syncSeqRef.current;
      const useAccordionClose = !maximised && accordionExpandedRef.current;
      accordionExpandedRef.current = false;
      lastWasAccordionCloseRef.current = useAccordionClose;
      if (useAccordionClose) {
        setLockedCenterWidthPx(measureCenterWidth());
        setLockedAvailWidthPx(lastDockedAvailWRef.current);
        setPaneSyncPhase("closing");
      }
      void berthApi
        .syncMainWindowRightPane(false, 0)
        .catch(() => undefined)
        .finally(() => {
          if (syncSeqRef.current !== seq) return;
          if (typeof window !== "undefined" && window.innerWidth > 0) {
            setShellWidth(window.innerWidth);
          }
          setPaneSyncPhase("idle");
          setLockedCenterWidthPx(null);
          setLockedAvailWidthPx(null);
        });
    }
  }, [isWorkbenchDocked, maximised, shellWidth]);

  useEffect(() => {
    const captureIdleCenter = () => {
      const centerEl = centerStageRef.current;
      const w = centerEl?.getBoundingClientRect().width;
      if (w && w > 0) {
        lastIdleCenterWRef.current = Math.round(w);
      }
    };
    const updateFromWindow = () => {
      if (paneSyncPhaseRef.current !== "idle") return;
      if (typeof window !== "undefined" && window.innerWidth > 0) {
        setShellWidth(window.innerWidth);
      }
      captureIdleCenter();
    };
    window.addEventListener("resize", updateFromWindow);
    const el = appRootRef.current;
    const centerEl = centerStageRef.current;
    if ((!el && !centerEl) || typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", updateFromWindow);
    }
    const ro = new ResizeObserver((entries) => {
      if (paneSyncPhaseRef.current !== "idle") return;
      for (const entry of entries) {
        const w = entry.contentRect?.width;
        if (!w || w <= 0) continue;
        if (entry.target === el) {
          setShellWidth(Math.round(w));
        } else if (entry.target === centerEl) {
          lastIdleCenterWRef.current = Math.round(w);
        }
      }
    });
    if (el) ro.observe(el);
    if (centerEl) ro.observe(centerEl);
    captureIdleCenter();
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", updateFromWindow);
    };
  }, []);

  const [autoRailCollapsed, setAutoRailCollapsed] = useState<boolean>(() => availW < RAIL_EXPANDED_W + MAIN_PROTECT_W);
  useEffect(() => {
    if (availW < RAIL_EXPANDED_W + MAIN_PROTECT_W) {
      setAutoRailCollapsed(true);
    } else if (availW >= RAIL_EXPANDED_W + MAIN_PROTECT_W + 19) {
      setAutoRailCollapsed(false);
      setCompactRailExpanded(false);
    }
  }, [availW]);

  const effectiveRailCollapsed = autoRailCollapsed ? !compactRailExpanded : appearance.collapsed;
  const handleToggleSidebar = useCallback(() => {
    if (autoRailCollapsed) {
      setCompactRailExpanded((prev) => !prev);
    } else {
      changeAppearance({ collapsed: !appearanceRef.current.collapsed });
    }
  }, [autoRailCollapsed, changeAppearance]);

  const defaultTargetForContext = useMemo<RightWorkbenchTarget | null>(() => {
    if (!activeContextKey) return null;
    if (activeContextKey === "projects:local") {
      const projects = (store.fleet?.projects ?? []).filter((p) => !p.archived);
      const chosen = projects.find((p) => p.id === store.activeProjectId) ?? projects[0] ?? null;
      if (chosen) {
        return {
          id: `project:${chosen.id}`,
          contextKey: "projects:local",
          workspace: "projects",
          kind: "project",
          entityId: chosen.id,
          title: chosen.name,
          subtitle: chosen.local_path,
          icon: "fleet",
          iconSrc: chosen.logo_data_url,
          dotTone: chosen.running_count > 0 ? "ok" : "neutral",
          tab: "services",
        };
      }
      return {
        id: "project-import",
        contextKey: "projects:local",
        workspace: "projects",
        kind: "project-import",
        entityId: "import",
        title: t("settings.dock.projectImportTitle"),
        subtitle: t("settings.dock.projectImportSub"),
        icon: "folder",
        extra: { mode: "scan" },
      };
    }

    if (activeContextKey === "hosts:host") {
      const hosts = store.sshHosts ?? [];
      const chosen = hosts.find((h) => h.id === store.activeSSHHostId) ?? hosts[0] ?? null;
      if (chosen) {
        const live = describeHostLiveState(chosen, store.sshProbes[chosen.id]);
        return {
          id: `host:${chosen.id}`,
          contextKey: "hosts:host",
          workspace: "hosts",
          kind: "host",
          entityId: chosen.id,
          title: chosen.name,
          subtitle: `${chosen.user}@${chosen.host}:${chosen.port}`,
          icon: "server",
          dotTone: live.tone,
          tab: "overview",
        };
      }
      return {
        id: "host-create",
        contextKey: "hosts:host",
        workspace: "hosts",
        kind: "host-create",
        entityId: "new",
        title: t("settings.dock.hostCreateTitle"),
        subtitle: t("settings.dock.hostCreateSub"),
        icon: "server",
      };
    }

    if (activeContextKey === "hosts:backup") {
      return {
        id: "ssh-backup-create",
        contextKey: "hosts:backup",
        workspace: "hosts",
        kind: "ssh-backup-create",
        entityId: "create",
        title: t("settings.dock.sshBackupCreateTitle"),
        subtitle: t("settings.dock.sshBackupSub"),
        icon: "transfer",
      };
    }

    if (activeContextKey === "space") {
      const problems = (store.storage?.placement.items ?? []).filter((it) => it.problem && it.decision !== "declined");
      if (store.spaceTab === "volumes" && problems[0]) {
        const p0 = problems[0];
        return {
          id: `space-placement:${p0.id}`,
          contextKey: "space",
          workspace: "space",
          kind: "space-placement",
          entityId: p0.id,
          title: p0.label || p0.id,
          subtitle: p0.current_path,
          icon: "storage",
        };
      }
      return {
        id: "space-category:cache",
        contextKey: "space",
        workspace: "space",
        kind: "space-category",
        entityId: "cache",
        title: getSpaceCategoryLabel("cache"),
        subtitle: t("settings.dock.recycleSub"),
        icon: "trash",
      };
    }

    return null;
  }, [
    activeContextKey,
    store.fleet,
    store.activeProjectId,
    store.sshHosts,
    store.activeSSHHostId,
    store.sshProbes,
    store.storage,
    store.spaceTab,
    locale,
    t,
  ]);

  const handleCloseRightPane = useCallback(() => {
    workbench.closePane();
    store.clearRightDockFocus();
  }, [workbench, store]);

  const handleToggleRightPane = useCallback(() => {
    if (!rightPaneAllowed) return;
    if (workbench.isOpen) {
      workbench.closePane();
      store.clearRightDockFocus();
      return;
    }
    const candidate = workbench.storedTarget ?? defaultTargetForContext;
    if (candidate) {
      store.focusRightDock({
        entityType: candidate.kind,
        entityId: candidate.entityId,
        tab: candidate.tab,
        title: candidate.title,
        extra: candidate.extra,
        workspace: candidate.workspace,
        forceOpen: true,
      });
    }
  }, [rightPaneAllowed, workbench, defaultTargetForContext, store]);

  const focusNonce = store.rightDockFocus?.nonce ?? 0;
  const handledFocusNonceRef = useRef(0);
  useEffect(() => {
    const req = store.rightDockFocus;
    if (!req || !req.entityType || focusNonce === 0 || handledFocusNonceRef.current === focusNonce) return;
    handledFocusNonceRef.current = focusNonce;

    const ctxKey = contextKeyForEntityType(req.entityType);
    if (!ctxKey) return;

    const opts = req.fullscreen ? { fullscreen: true } : undefined;
    const hosts = store.sshHosts ?? [];
    const projects = store.fleet?.projects ?? [];

    if (req.entityType === "project" && req.entityId) {
      const proj = projects.find((p) => p.id === req.entityId);
      workbench.openTarget(
        {
          id: `project:${req.entityId}`,
          contextKey: "projects:local",
          workspace: "projects",
          kind: "project",
          entityId: req.entityId,
          title: req.title || proj?.name || req.entityId,
          subtitle: proj?.local_path,
          icon: "fleet",
          iconSrc: proj?.logo_data_url,
          dotTone: proj && proj.running_count > 0 ? "ok" : "neutral",
          tab: req.tab || "services",
          extra: req.extra,
        },
        opts,
      );
      return;
    }

    if (req.entityType === "project-import") {
      const mode = req.extra?.mode;
      workbench.openTarget(
        {
          id: "project-import",
          contextKey: "projects:local",
          workspace: "projects",
          kind: "project-import",
          entityId: req.entityId || "import",
          title:
            mode === "clone"
              ? t("settings.dock.projectCloneTitle")
              : mode === "roots"
                ? t("settings.dock.projectRootsTitle")
                : t("settings.dock.projectImportTitle"),
          subtitle: t("settings.dock.projectImportSub"),
          icon: "folder",
          extra: req.extra,
        },
        opts,
      );
      return;
    }

    if (req.entityType === "host" && req.entityId) {
      const hostObj = hosts.find((h) => h.id === req.entityId);
      const live = hostObj ? describeHostLiveState(hostObj, store.sshProbes[hostObj.id]) : null;
      workbench.openTarget(
        {
          id: `host:${req.entityId}`,
          contextKey: "hosts:host",
          workspace: "hosts",
          kind: "host",
          entityId: req.entityId,
          title: req.title || hostObj?.name || req.entityId,
          subtitle: hostObj ? `${hostObj.user}@${hostObj.host}:${hostObj.port}` : undefined,
          icon: "server",
          dotTone: live?.tone ?? "neutral",
          tab: req.tab || "overview",
          extra: req.extra,
        },
        opts,
      );
      return;
    }

    if (req.entityType === "host-create") {
      workbench.openTarget(
        {
          id: "host-create",
          contextKey: "hosts:host",
          workspace: "hosts",
          kind: "host-create",
          entityId: "new",
          title: req.title || t("settings.dock.hostCreateTitle"),
          subtitle: t("settings.dock.hostCreateSub"),
          icon: "server",
        },
        opts,
      );
      return;
    }

    if (req.entityType === "host-import-config") {
      workbench.openTarget(
        {
          id: "host-import-config",
          contextKey: "hosts:host",
          workspace: "hosts",
          kind: "host-import-config",
          entityId: "import",
          title: req.title || t("settings.dock.hostImportConfigTitle"),
          subtitle: t("settings.dock.hostImportConfigSub"),
          icon: "folder",
        },
        opts,
      );
      return;
    }

    if (req.entityType === "host-vault-extras") {
      workbench.openTarget(
        {
          id: "host-vault-extras",
          contextKey: "hosts:host",
          workspace: "hosts",
          kind: "host-vault-extras",
          entityId: req.entityId || "vault-extras",
          title: req.title || t("settings.dock.hostVaultExtrasTitle"),
          subtitle: t("settings.dock.hostVaultExtrasSub"),
          icon: "key",
        },
        opts,
      );
      return;
    }

    if (req.entityType === "host-batch") {
      workbench.openTarget(
        {
          id: "host-batch",
          contextKey: "hosts:host",
          workspace: "hosts",
          kind: "host-batch",
          entityId: "batch",
          title: req.title || t("settings.dock.hostBatchTitle"),
          subtitle: t("settings.dock.hostBatchSub"),
          icon: "layers",
        },
        opts,
      );
      return;
    }

    if (
      req.entityType === "ssh-backup-create" ||
      req.entityType === "ssh-backup-snaps" ||
      req.entityType === "ssh-migrate"
    ) {
      const title =
        req.title ||
        (req.entityType === "ssh-migrate"
          ? t("settings.dock.sshMigrateTitle")
          : req.entityType === "ssh-backup-snaps"
            ? t("settings.dock.sshSnapsTitle")
            : t("settings.dock.sshBackupCreateTitle"));
      workbench.openTarget(
        {
          id: `${req.entityType}:${req.entityId || "default"}`,
          contextKey: "hosts:backup",
          workspace: "hosts",
          kind: req.entityType,
          entityId: req.entityId || "create",
          title,
          subtitle:
            req.entityType === "ssh-migrate"
              ? t("settings.dock.sshMigrateSub")
              : t("settings.dock.sshBackupSub"),
          icon: "transfer",
          extra: req.extra,
        },
        opts,
      );
      return;
    }

    if (req.entityType === "space-placement") {
      const prob = (store.storage?.placement.items ?? []).find((it) => it.id === req.entityId);
      workbench.openTarget(
        {
          id: `space-placement:${req.entityId}`,
          contextKey: "space",
          workspace: "space",
          kind: "space-placement",
          entityId: req.entityId,
          title: req.title || prob?.label || req.entityId,
          subtitle: prob?.current_path,
          icon: "storage",
          extra: req.extra,
        },
        opts,
      );
      return;
    }

    if (req.entityType === "space-relocate") {
      workbench.openTarget(
        {
          id: "space-relocate:custom",
          contextKey: "space",
          workspace: "space",
          kind: "space-relocate",
          entityId: req.entityId || "custom",
          title: req.title || t("settings.dock.spaceRelocateTitle"),
          subtitle: t("settings.dock.spaceRelocateSub"),
          icon: "folder",
          extra: req.extra,
        },
        opts,
      );
      return;
    }

    if (req.entityType === "space-category") {
      const catKey = req.entityId || "cache";
      const catTitle = req.title || getSpaceCategoryLabel(catKey);
      workbench.openTarget(
        {
          id: `space-category:${catKey}`,
          contextKey: "space",
          workspace: "space",
          kind: "space-category",
          entityId: catKey,
          title: catTitle,
          subtitle: req.extra?.mount
            ? t("settings.dock.recycleMountSub", { mount: req.extra.mount })
            : t("settings.dock.recycleSub"),
          icon: "trash",
          extra: req.extra,
        },
        opts,
      );
    }
  }, [focusNonce, store.rightDockFocus, store.sshHosts, store.sshProbes, store.fleet, store.storage, workbench]);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteIndex, setPaletteIndex] = useState(0);
  const paletteInputRef = useRef<HTMLInputElement>(null);
  const paletteListRef = useRef<HTMLDivElement>(null);

  const platform = store.summary?.platform ?? detectClientPlatform();
  const modPrefix = platform === "darwin" ? "⌘" : "Ctrl ";

  useEffect(() => {
    const apply = () => {
      const root = document.documentElement;
      const effective = resolveEffectiveTheme(themeMode);
      root.setAttribute("data-theme-switching", "");
      root.setAttribute("data-theme", effective);
      void berthApi.setWindowTheme(effective).catch(() => undefined);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          root.removeAttribute("data-theme-switching");
        });
      });
    };
    apply();
    localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    if (themeMode === "system" && typeof window.matchMedia === "function") {
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      mql.addEventListener("change", apply);
      return () => mql.removeEventListener("change", apply);
    }
    return undefined;
  }, [themeMode]);

  useEffect(() => {
    void berthApi.windowIsMaximised().then((v) => setMaximised(Boolean(v))).catch(() => undefined);
    return onDesktopEvent<boolean | { maximised?: boolean }>("main-window:maximised", (payload) => {
      if (typeof payload === "boolean") {
        setMaximised(payload);
      } else if (payload && typeof payload.maximised === "boolean") {
        setMaximised(payload.maximised);
      }
    });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const hasMod = e.ctrlKey || e.metaKey;
      const keyLower = e.key.toLowerCase();

      if (hasMod && !e.altKey && keyLower === "k") {
        e.preventDefault();
        setPaletteOpen((open) => {
          const next = !open;
          if (next) {
            setPaletteQuery("");
            setPaletteIndex(0);
          }
          return next;
        });
        return;
      }

      if (e.key === "Escape" && paletteOpen) {
        e.preventDefault();
        setPaletteOpen(false);
        return;
      }

      if (e.key === "Escape" && workbench.fullscreen) {
        e.preventDefault();
        workbench.exitFullscreen();
        return;
      }

      if (hasMod && !e.altKey && keyLower === "b") {
        e.preventDefault();
        handleToggleSidebar();
        return;
      }

      if (hasMod && e.shiftKey && !e.altKey && keyLower === "m") {
        if (!rightPaneAllowed) return;
        e.preventDefault();
        workbench.toggleFullscreen(defaultTargetForContext);
        return;
      }

      if (hasMod && !e.altKey && (e.key === "\\" || e.key === "|")) {
        if (e.shiftKey) {
          e.preventDefault();
          overviewCard.toggleCard();
          return;
        }
        if (!rightPaneAllowed) return;
        e.preventDefault();
        handleToggleRightPane();
        return;
      }

      if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        if ((hasMod && !e.altKey) || (e.altKey && !hasMod && !isEditableTarget(e.target))) {
          const targetWs = WORKSPACE_ORDER[idx];
          if (targetWs) {
            e.preventDefault();
            setPaletteOpen(false);
            store.navigate({ workspace: targetWs });
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    paletteOpen,
    handleToggleSidebar,
    rightPaneAllowed,
    workbench,
    overviewCard,
    defaultTargetForContext,
    handleToggleRightPane,
    store,
  ]);

  useEffect(() => {
    if (!paletteOpen) return undefined;
    const raf = requestAnimationFrame(() => {
      paletteInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [paletteOpen]);

  const reclaimableBytes = useMemo(
    () => buildUnifiedRecycleItems(store.storage).filter((i) => i.grade === "safe").reduce((s, i) => s + i.bytes, 0),
    [store.storage],
  );

  const subItemsByWorkspace = useMemo<Partial<Record<WorkspaceKey, NavSubItem[]>>>(() => {
    const mk = <T extends string>(
      ws: WorkspaceKey,
      items: [T, string, (string | number)?][],
      cur: T,
      set: (v: T) => void,
    ): NavSubItem[] =>
      items.map(([key, label, badge]) => ({
        key,
        label,
        badge,
        active: store.workspace === ws && cur === key,
        onSelect: () => {
          if (store.workspace !== ws) store.navigate({ workspace: ws });
          set(key);
        },
      }));

    return {
      projects: mk<ProjectsSubTab>(
        "projects",
        [
          ["local", t("settings.nav.sub.projectsLocal"), store.fleet?.projects.filter((p) => !p.archived).length],
          ["remote", t("settings.nav.sub.projectsRemote"), store.githubRepos.length || undefined],
          ["starred", t("settings.nav.sub.projectsStarred"), store.starredRepos.length || undefined],
        ],
        store.projectsTab,
        store.setProjectsTab,
      ),
      machine: mk<MachineSubTab>(
        "machine",
        [
          ["resources", t("settings.nav.sub.machineResources")],
          ["gate", t("settings.nav.sub.machineGate"), (store.runtime?.unregistered.length ?? 0) || undefined],
          ["ports", t("settings.nav.sub.machinePorts")],
          ["docker", t("settings.nav.sub.machineDocker")],
        ],
        store.machineTab,
        store.setMachineTab,
      ),
      hosts: mk<HostsSubTab>(
        "hosts",
        [
          ["vault", t("settings.nav.sub.hostsVault"), store.sshHosts?.length || undefined],
          [
            "workbench",
            t("settings.nav.sub.hostsWorkbench"),
            store.terminalUnreadCount > 0
              ? `● ${store.workbenchHostIds.length || 1}`
              : store.workbenchHostIds.length || undefined,
          ],
          ["monitor", t("settings.nav.sub.hostsMonitor")],
          ["sftp", t("settings.nav.sub.hostsSftp")],
          ["backup", t("settings.nav.sub.hostsBackup")],
        ],
        store.hostsTab,
        store.setHostsTab,
      ),
      space: mk<SpaceSubTab>(
        "space",
        [
          ["volumes", t("settings.nav.sub.spaceVolumes")],
          ["recycle", t("settings.nav.sub.spaceRecycle"), reclaimableBytes > 0 ? formatBytes(reclaimableBytes) : undefined],
        ],
        store.spaceTab,
        store.setSpaceTab,
      ),
      env: mk<EnvSubTab>(
        "env",
        [
          ["toolchains", t("settings.nav.sub.envToolchains")],
          ["rules", t("settings.nav.sub.envRules"), (store.sync?.diagnostics.length ?? 0) || undefined],
          ["path", t("settings.nav.sub.envPath")],
          ["agent", t("settings.nav.sub.envAgent")],
        ],
        store.envTab,
        store.setEnvTab,
      ),
      plugins: mk<PluginsSubTab>(
        "plugins",
        [
          ["discover", t("settings.nav.sub.pluginsDiscover")],
          ["installed", t("settings.nav.sub.pluginsInstalled")],
          ["openers", t("settings.nav.sub.pluginsOpeners")],
        ],
        store.pluginsTab,
        store.setPluginsTab,
      ),
      settings: mk<SettingsSubTab>(
        "settings",
        [
          ["appearance", t("settings.nav.sub.settingsAppearance")],
          ["statusbar", t("settings.nav.sub.settingsStatusbar")],
          ["activity_win", t("settings.nav.sub.settingsActivityWin")],
          ["sync", t("settings.nav.sub.settingsSync"), (store.summary?.sync_behind ?? 0) || undefined],
          ["accounts", t("settings.nav.sub.settingsAccounts")],
          ["startup", t("settings.nav.sub.settingsStartup")],
        ],
        store.settingsTab,
        store.setSettingsTab,
      ),
      activity: mk<ActivitySubTab>(
        "activity",
        [
          ["running", t("settings.nav.sub.activityRunning"), store.runs.filter((r) => r.status === "running").length || undefined],
          ["history", t("settings.nav.sub.activityHistory")],
          ["agent", t("settings.nav.sub.activityAgent")],
        ],
        store.activityTab,
        store.setActivityTab,
      ),
    };
  }, [store, reclaimableBytes, locale, t]);

  const activeSubItems = subItemsByWorkspace[store.workspace] ?? [];

  const breadcrumb = useMemo<TitleBreadcrumb>(() => {
    const hints: Record<typeof store.workspace, string> = {
      overview: t("settings.nav.hint.overview"),
      projects: t("settings.nav.hint.projects"),
      machine: t("settings.nav.hint.machine"),
      hosts: t("settings.nav.hint.hosts"),
      space: t("settings.nav.hint.space"),
      env: t("settings.nav.hint.env"),
      plugins: t("settings.nav.hint.plugins"),
      settings: t("settings.nav.hint.settings"),
      activity: t("settings.nav.hint.activity"),
    };
    const titles: Record<typeof store.workspace, string> = {
      overview: t("settings.nav.overview"),
      projects: t("settings.nav.projects"),
      machine: t("settings.nav.machine"),
      hosts: t("settings.nav.hosts"),
      space: t("settings.nav.space"),
      env: t("settings.nav.env"),
      plugins: t("settings.nav.plugins"),
      settings: t("settings.nav.settings"),
      activity: t("settings.nav.activity"),
    };
    const activeSub = activeSubItems.find((tab) => tab.active);
    if (activeSub) {
      return {
        parentLabel: titles[store.workspace],
        currentLabel: activeSub.label,
        subtitleHint: hints[store.workspace],
      };
    }
    return {
      currentLabel: titles[store.workspace],
      subtitleHint: hints[store.workspace],
    };
  }, [store.workspace, activeSubItems, locale, t]);

  const scrollContainer = useRef<HTMLElement>(null);
  const workspaceScroll = useRef(new Map<string, number>());
  const scrollKey = `${store.workspace}:${activeSubItems.find((tab) => tab.active)?.key ?? ""}`;
  useLayoutEffect(() => {
    const container = scrollContainer.current;
    if (!container) return;
    container.scrollTop = workspaceScroll.current.get(scrollKey) ?? 0;
  }, [scrollKey]);

  const allSpotlightItems = useMemo<SpotlightItem[]>(() => {
    const items: SpotlightItem[] = [
      {
        id: "act:theme:dark",
        group: "quick",
        badge: themeMode === "dark" ? t("settings.palette.badge.current") : t("settings.palette.badge.appearance"),
        tone: themeMode === "dark" ? "ok" : "neutral",
        title: t("settings.palette.themeDarkTitle"),
        subtitle: t("settings.palette.themeDarkSub"),
        keywords: t("settings.palette.themeDarkKw"),
        actionHint: t("settings.palette.hintExec"),
        action: () => {
          setThemeMode("dark");
          store.showToast(t("settings.palette.themeDarkToast"));
        },
      },
      {
        id: "act:theme:light",
        group: "quick",
        badge: themeMode === "light" ? t("settings.palette.badge.current") : t("settings.palette.badge.appearance"),
        tone: themeMode === "light" ? "ok" : "neutral",
        title: t("settings.palette.themeLightTitle"),
        subtitle: t("settings.palette.themeLightSub"),
        keywords: t("settings.palette.themeLightKw"),
        actionHint: t("settings.palette.hintExec"),
        action: () => {
          setThemeMode("light");
          store.showToast(t("settings.palette.themeLightToast"));
        },
      },
      {
        id: "act:theme:system",
        group: "quick",
        badge: themeMode === "system" ? t("settings.palette.badge.current") : t("settings.palette.badge.appearance"),
        tone: themeMode === "system" ? "ok" : "neutral",
        title: t("settings.palette.themeSysTitle"),
        subtitle: t("settings.palette.themeSysSub"),
        keywords: t("settings.palette.themeSysKw"),
        actionHint: t("settings.palette.hintExec"),
        action: () => {
          setThemeMode("system");
          store.showToast(t("settings.palette.themeSysToast"));
        },
      },
      {
        id: "act:compact-rows",
        group: "quick",
        badge: appearance.compact_rows ? t("settings.palette.badge.enabled") : t("settings.palette.badge.layoutType"),
        tone: appearance.compact_rows ? "ok" : "neutral",
        title: appearance.compact_rows ? t("settings.palette.compactOffTitle") : t("settings.palette.compactOnTitle"),
        subtitle: appearance.compact_rows ? t("settings.palette.compactOffSub") : t("settings.palette.compactOnSub"),
        keywords: t("settings.palette.compactKw"),
        actionHint: t("settings.palette.hintToggle"),
        action: () => {
          const next = !appearanceRef.current.compact_rows;
          changeAppearance({ compact_rows: next });
          store.showToast(t(next ? "settings.palette.compactOnToast" : "settings.palette.compactOffToast"));
        },
      },
      {
        id: "act:toggle-rail",
        group: "quick",
        badge: t("settings.palette.badge.layout"),
        tone: "neutral",
        title: effectiveRailCollapsed ? t("settings.palette.railExpandTitle") : t("settings.palette.railCollapseTitle"),
        subtitle: t("settings.palette.railSub"),
        keywords: t("settings.palette.railKw"),
        shortcut: `${modPrefix}B`,
        actionHint: t("settings.palette.hintToggle"),
        action: () => handleToggleSidebar(),
      },
    ];

    if (rightPaneAllowed) {
      items.push({
        id: "act:toggle-right-dock",
        group: "quick",
        badge: workbench.isOpen ? t("settings.palette.badge.opened") : t("settings.palette.badge.dock"),
        tone: workbench.isOpen ? "ok" : "info",
        title: workbench.isOpen ? t("settings.palette.dockCloseTitle") : t("settings.palette.dockOpenTitle"),
        subtitle: t("settings.palette.dockSub"),
        keywords: t("settings.palette.dockKw"),
        shortcut: `${modPrefix}\\`,
        actionHint: t("settings.palette.hintToggle"),
        action: () => handleToggleRightPane(),
      });
    }

    items.push(
      {
        id: "act:toggle-overview-card",
        group: "quick",
        badge: overviewCard.isOpen ? t("settings.palette.badge.expanded") : t("settings.palette.badge.overview"),
        tone: overviewCard.isOpen ? "ok" : "neutral",
        title: overviewCard.isOpen ? t("settings.palette.cardCollapseTitle") : t("settings.palette.cardExpandTitle"),
        subtitle: t("settings.palette.cardSub"),
        keywords: t("settings.palette.cardKw"),
        shortcut: `${modPrefix}⇧\\`,
        actionHint: t("settings.palette.hintToggle"),
        action: () => overviewCard.toggleCard(),
      },
      {
        id: "act:task-manager",
        group: "quick",
        badge: t("settings.palette.badge.window"),
        tone: "info",
        title: t("settings.palette.taskMgrTitle"),
        subtitle: t("settings.palette.taskMgrSub"),
        keywords: t("settings.palette.taskMgrKw"),
        actionHint: t("settings.palette.hintOpen"),
        action: () => {
          void berthApi
            .openToolWindow("task-manager", "/?view=task-manager", t("common.win.taskManager"), 761, 561, true)
            .catch((e) => store.setError(classifyError(e)));
        },
      },
      {
        id: "act:win:space",
        group: "quick",
        badge: t("settings.palette.badge.window"),
        tone: "info",
        title: t("settings.palette.winSpaceTitle"),
        subtitle: t("settings.palette.winSpaceSub"),
        keywords: t("settings.palette.winSpaceKw"),
        actionHint: t("settings.palette.hintOpen"),
        action: () => void berthApi.openSpaceWindow(store.spaceTab).catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:win:ssh-backup",
        group: "quick",
        badge: t("settings.palette.badge.window"),
        tone: "info",
        title: t("settings.palette.winBackupTitle"),
        subtitle: t("settings.palette.winBackupSub"),
        keywords: t("settings.palette.winBackupKw"),
        actionHint: t("settings.palette.hintOpen"),
        action: () => void berthApi.openSSHBackupWindow().catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:win:ssh-network",
        group: "quick",
        badge: t("settings.palette.badge.window"),
        tone: "info",
        title: t("settings.palette.winNetworkTitle"),
        subtitle: t("settings.palette.winNetworkSub"),
        keywords: t("settings.palette.winNetworkKw"),
        actionHint: t("settings.palette.hintOpen"),
        action: () => void berthApi.openSSHNetworkWindow().catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:win:ports",
        group: "quick",
        badge: t("settings.palette.badge.window"),
        tone: "info",
        title: t("settings.palette.winPortsTitle"),
        subtitle: t("settings.palette.winPortsSub"),
        keywords: t("settings.palette.winPortsKw"),
        actionHint: t("settings.palette.hintOpen"),
        action: () => void berthApi.openPortsWindow().catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:win:docker",
        group: "quick",
        badge: t("settings.palette.badge.window"),
        tone: "info",
        title: t("settings.palette.winDockerTitle"),
        subtitle: t("settings.palette.winDockerSub"),
        keywords: t("settings.palette.winDockerKw"),
        actionHint: t("settings.palette.hintOpen"),
        action: () => void berthApi.openDockerWindow().catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:refresh-runtime",
        group: "quick",
        badge: t("settings.palette.badge.sample"),
        tone: "info",
        title: t("settings.palette.refreshRuntimeTitle"),
        subtitle: t("settings.palette.refreshRuntimeSub"),
        keywords: t("settings.palette.refreshRuntimeKw"),
        actionHint: t("settings.palette.hintExec"),
        action: () => {
          void Promise.all([store.refreshRuntime(true), store.refreshHeader()])
            .then(() => store.showToast(t("settings.palette.refreshRuntimeToast")))
            .catch((e) => store.setError(classifyError(e)));
        },
      },
      {
        id: "act:scan-recycle",
        group: "quick",
        badge: reclaimableBytes > 0 ? formatBytes(reclaimableBytes) : t("settings.palette.badge.space"),
        tone: "info",
        title: t("settings.palette.scanRecycleTitle"),
        subtitle:
          reclaimableBytes > 0
            ? t("settings.palette.scanRecycleReclaimSub", { size: formatBytes(reclaimableBytes) })
            : t("settings.palette.scanRecycleEmptySub"),
        keywords: t("settings.palette.scanRecycleKw"),
        actionHint: t("settings.palette.hintExec"),
        action: () => {
          store.navigate({ workspace: "space", spaceTab: "recycle" });
          void store.refreshStorage(true);
        },
      },
    );

    const managedList = store.serviceStates.length > 0 ? store.serviceStates : store.runtime?.managed_services ?? [];
    for (const svc of managedList) {
      const running = ["Running", "Launched", "Foreground"].includes(svc.status) && svc.pid > 0;
      if (!running) continue;
      if (svc.port) {
        items.push({
          id: `svc-open:${svc.project_id}:${svc.name}:${svc.port}`,
          group: "services",
          badge: `:${svc.port}`,
          tone: "ok",
          title: t("settings.palette.svcOpenTitle", { port: svc.port, project: svc.project_name, service: svc.name }),
          subtitle: `http://localhost:${svc.port} · PID ${svc.pid}`,
          keywords: `port localhost open url :${svc.port} ${svc.port} ${svc.project_name} ${svc.name}`,
          actionHint: t("settings.palette.hintOpen"),
          action: () => void berthApi.openLocalURL(svc.port!).catch((e) => store.setError(classifyError(e))),
        });
      }
      items.push({
        id: `svc-stop:${svc.project_id}:${svc.name}`,
        group: "services",
        badge: t("settings.palette.badge.stop"),
        tone: "danger",
        title: t("settings.palette.svcStopTitle", { project: svc.project_name, service: svc.name }),
        subtitle: svc.port
          ? t("settings.palette.svcStopSub", { port: svc.port, command: svc.command })
          : svc.command,
        keywords: `stop kill service ${svc.project_name} ${svc.name} ${svc.port ?? ""}`,
        actionHint: t("settings.palette.hintStop"),
        action: () => {
          void store.controlServices("stop", svc.project_id, svc.name).then((ok) => {
            if (ok) store.showToast(t("settings.app.stoppedService", { project: svc.project_name, service: svc.name }));
          });
        },
      });
    }

    for (const u of (store.runtime?.unregistered ?? []).filter((item) => item.ports.length > 0).slice(0, 6)) {
      const port = u.ports[0];
      items.push({
        id: `unreg-port:${u.identity.pid}:${port}`,
        group: "services",
        badge: `:${port}`,
        tone: "warn",
        title: t("settings.palette.unregPortTitle", { port, label: u.short_label }),
        subtitle: `${u.project_name ? `${u.project_name} · ` : ""}PID ${u.identity.pid}`,
        keywords: `port unregistered wild :${port} ${port} ${u.short_label} ${u.project_name ?? ""}`,
        actionHint: t("settings.palette.hintOpen"),
        action: () => void berthApi.openLocalURL(port).catch((e) => store.setError(classifyError(e))),
      });
    }

    for (const p of store.fleet?.projects ?? []) {
      items.push({
        id: `proj:${p.id}`,
        group: "projects",
        badge: p.running_count > 0 ? t("settings.palette.projRunningBadge", { count: p.running_count }) : p.git.branch || p.kind,
        tone: p.running_count > 0 ? "ok" : "neutral",
        title: p.name,
        subtitle: p.local_path,
        keywords: `project ${p.name} ${p.git.branch} ${p.kind} ${p.local_path}`,
        actionHint: t("settings.palette.hintGo"),
        action: () => store.navigate({ workspace: "projects", projectsTab: "local", openProjectId: p.id }),
      });
      items.push({
        id: `proj-dir:${p.id}`,
        group: "projects",
        badge: t("settings.palette.badge.dir"),
        tone: "neutral",
        title: t("settings.palette.projDirTitle", { name: p.name }),
        subtitle: p.local_path,
        keywords: `open folder dir explorer finder ${p.name} ${p.local_path}`,
        actionHint: t("settings.palette.hintOpen"),
        action: () => void berthApi.openDirectory(p.local_path).catch((e) => store.setError(classifyError(e))),
      });
      items.push({
        id: `proj-svc:${p.id}`,
        group: "projects",
        badge: p.running_count > 0 ? t("settings.palette.badge.stop") : t("settings.palette.badge.start"),
        tone: p.running_count > 0 ? "neutral" : "ok",
        title: p.running_count > 0 ? t("settings.palette.projStopTitle", { name: p.name }) : t("settings.palette.projStartTitle", { name: p.name }),
        subtitle:
          p.running_count > 0
            ? t("settings.palette.projRunningSub", { count: p.running_count })
            : t("settings.palette.projStartSub", { name: p.name }),
        keywords: `${p.running_count > 0 ? "stop" : "start"} project service ${p.name}`,
        actionHint: p.running_count > 0 ? t("settings.palette.hintStop") : t("settings.palette.hintStart"),
        action: () => {
          const intent = p.running_count > 0 ? "stop" : "start";
          void store.controlServices(intent, p.id).then((ok) => {
            if (ok) store.showToast(t(intent === "stop" ? "settings.app.stoppedProject" : "settings.app.startedProject", { name: p.name }));
          });
        },
      });
    }

    for (const h of store.sshHosts ?? []) {
      items.push({
        id: `host-term:${h.id}`,
        group: "hosts",
        badge: t("settings.palette.badge.sshTerm"),
        tone: h.env_tag === "prod" ? "info" : "ok",
        title: t("settings.palette.hostTermTitle", { name: h.name }),
        subtitle: `${h.user}@${h.host}:${h.port}${h.note ? ` · ${h.note}` : ""}`,
        keywords: `ssh terminal connect host ${h.name} ${h.host} ${h.user} ${h.port} ${h.env_tag ?? ""}`,
        actionHint: t("settings.palette.hintTerminal"),
        action: () => void berthApi.openSSHHostTerminal(h.id).catch((e) => store.setError(classifyError(e))),
      });
      items.push({
        id: `host-test:${h.id}`,
        group: "hosts",
        badge: `${h.host}`,
        tone: "info",
        title: t("settings.palette.hostTestTitle", { name: h.name }),
        subtitle: t("settings.palette.hostTestSub", { user: h.user, host: h.host, port: h.port }),
        keywords: `ssh test ping probe host ${h.name} ${h.host} ${h.user}`,
        actionHint: t("settings.palette.hintPing"),
        action: () => {
          store.navigate({ workspace: "hosts", openHostId: h.id });
          void berthApi
            .testSSHHost(h.id)
            .then((res) => {
              if (res.reachable) {
                store.showToast(t("settings.app.hostConnected", { name: h.name, latency: res.latency_ms }));
              } else {
                store.setError({
                  kind: "network",
                  message: res.detail
                    ? t("settings.app.hostConnectFailedDetail", { name: h.name, detail: res.detail })
                    : t("settings.app.hostConnectFailed", { name: h.name }),
                });
              }
            })
            .catch((e) => store.setError(classifyError(e)));
        },
      });
    }

    for (const bp of store.builtinPlugins ?? []) {
      items.push({
        id: `plugin:${bp.id}`,
        group: "plugins",
        badge: bp.enabled ? t("settings.palette.badge.pluginEnabled") : t("settings.palette.badge.pluginBuiltin"),
        tone: bp.enabled ? "ok" : "neutral",
        title: bp.name,
        subtitle: bp.description,
        keywords: `plugin builtin ${bp.id} ${bp.name}`,
        actionHint: t("settings.palette.hintGo"),
        action: () => store.navigate({ workspace: "plugins", pluginsTab: "installed", pluginId: bp.id }),
      });
    }

    for (const ep of store.extPlugins?.plugins ?? []) {
      items.push({
        id: `plugin:${ep.id}`,
        group: "plugins",
        badge: ep.installed
          ? ep.enabled
            ? t("settings.palette.badge.pluginEnabled")
            : t("settings.palette.badge.pluginInstalled")
          : t("settings.palette.badge.pluginAvailable"),
        tone: ep.installed && ep.enabled ? "ok" : "neutral",
        title: ep.name,
        subtitle: ep.summary,
        keywords: `plugin ${ep.id} ${ep.name} ${ep.category} ${ep.publisher}`,
        actionHint: t("settings.palette.hintGo"),
        action: () =>
          store.navigate({ workspace: "plugins", pluginsTab: ep.installed ? "installed" : "discover", pluginId: ep.id }),
      });
    }

    const navEntries: {
      id: string;
      badge: string;
      title: string;
      subtitle: string;
      keywords: string;
      shortcut?: string;
      action: () => void;
    }[] = [
      {
        id: "ws:overview",
        badge: t("settings.palette.badge.overview"),
        title: t("settings.palette.navOverviewTitle"),
        subtitle: t("settings.palette.navOverviewSub"),
        keywords: "overview home gailan",
        shortcut: `${modPrefix}1`,
        action: () => store.navigate({ workspace: "overview" }),
      },
      {
        id: "ws:projects",
        badge: t("settings.palette.badge.work"),
        title: t("settings.palette.navProjectsTitle"),
        subtitle: t("settings.palette.navProjectsSub"),
        keywords: "projects fleet git xiangmu",
        shortcut: `${modPrefix}2`,
        action: () => store.navigate({ workspace: "projects", projectsTab: "local" }),
      },
      {
        id: "ws:machine",
        badge: t("settings.palette.badge.device"),
        title: t("settings.palette.navMachineTitle"),
        subtitle: t("settings.palette.navMachineSub"),
        keywords: "machine runtime cpu mem benji",
        shortcut: `${modPrefix}3`,
        action: () => store.navigate({ workspace: "machine", machineTab: "resources" }),
      },
      {
        id: "ws:hosts",
        badge: t("settings.palette.badge.device"),
        title: t("settings.palette.navHostsTitle"),
        subtitle: t("settings.palette.navHostsSub"),
        keywords: "hosts ssh remote server yuancheng",
        shortcut: `${modPrefix}4`,
        action: () => store.navigate({ workspace: "hosts" }),
      },
      {
        id: "sub:hosts:backup",
        badge: t("settings.palette.badge.host"),
        title: t("settings.palette.navBackupTitle"),
        subtitle: t("settings.palette.navBackupSub"),
        keywords: t("settings.palette.navBackupKw"),
        action: () => store.navigate({ workspace: "hosts", hostsTab: "backup" }),
      },
      {
        id: "ws:space",
        badge: t("settings.palette.badge.maintain"),
        title: t("settings.palette.navSpaceTitle"),
        subtitle: t("settings.palette.navSpaceSub"),
        keywords: "space storage disk volume kongjian",
        shortcut: `${modPrefix}5`,
        action: () => store.navigate({ workspace: "space", spaceTab: "volumes" }),
      },
      {
        id: "ws:env",
        badge: t("settings.palette.badge.maintain"),
        title: t("settings.palette.navEnvTitle"),
        subtitle: t("settings.palette.navEnvSub"),
        keywords: "env toolchain mise rules path agent kaifa",
        shortcut: `${modPrefix}6`,
        action: () => store.navigate({ workspace: "env", envTab: "toolchains" }),
      },
      {
        id: "ws:plugins",
        badge: t("settings.palette.badge.ext"),
        title: t("settings.palette.navPluginsTitle"),
        subtitle: t("settings.palette.navPluginsSub"),
        keywords: "plugins openers chajian",
        shortcut: `${modPrefix}7`,
        action: () => store.navigate({ workspace: "plugins", pluginsTab: "discover" }),
      },
      {
        id: "ws:settings",
        badge: t("settings.palette.badge.settings"),
        title: t("settings.palette.navSettingsTitle"),
        subtitle: t("settings.palette.navSettingsSub"),
        keywords: "settings preferences shezhi",
        shortcut: `${modPrefix}8`,
        action: () => store.navigate({ workspace: "settings", settingsTab: "appearance" }),
      },
      {
        id: "ws:activity",
        badge: t("settings.palette.badge.activity"),
        title: t("settings.palette.navActivityTitle"),
        subtitle: t("settings.palette.navActivitySub"),
        keywords: "activity runs journal rollback huodong",
        shortcut: `${modPrefix}9`,
        action: () => store.navigate({ workspace: "activity", activityTab: "running" }),
      },
      {
        id: "sub:machine:gate",
        badge: t("settings.palette.badge.machine"),
        title: t("settings.palette.navGateTitle"),
        subtitle: t("settings.palette.navGateSub"),
        keywords: "gate process wild menjin jincheng",
        action: () => store.navigate({ workspace: "machine", machineTab: "gate" }),
      },
      {
        id: "sub:machine:ports",
        badge: t("settings.palette.badge.machine"),
        title: t("settings.palette.navPortsTitle"),
        subtitle: t("settings.palette.navPortsSub"),
        keywords: "ports listen duankou",
        action: () => store.navigate({ workspace: "machine", machineTab: "ports" }),
      },
      {
        id: "sub:machine:docker",
        badge: t("settings.palette.badge.machine"),
        title: t("settings.palette.navDockerTitle"),
        subtitle: t("settings.palette.navDockerSub"),
        keywords: "docker container rongqi",
        action: () => store.navigate({ workspace: "machine", machineTab: "docker" }),
      },
      {
        id: "sub:settings:statusbar",
        badge: t("settings.palette.badge.settings"),
        title: t("settings.palette.navStatusbarTitle"),
        subtitle: t("settings.palette.navStatusbarSub"),
        keywords: "statusbar monitor strip tray jianshi",
        action: () => store.navigate({ workspace: "settings", settingsTab: "statusbar" }),
      },
      {
        id: "sub:activity:history",
        badge: t("settings.palette.badge.activity"),
        title: t("settings.palette.navHistoryTitle"),
        subtitle: t("settings.palette.navHistorySub"),
        keywords: "history rollback journal undo lishi huigun",
        action: () => store.navigate({ workspace: "activity", activityTab: "history" }),
      },
    ];

    for (const nav of navEntries) {
      items.push({
        id: nav.id,
        group: "nav",
        badge: nav.badge,
        tone: "info",
        title: nav.title,
        subtitle: nav.subtitle,
        keywords: nav.keywords,
        shortcut: nav.shortcut,
        actionHint: t("settings.palette.hintGo"),
        action: nav.action,
      });
    }

    return items;
  }, [
    themeMode,
    appearance.compact_rows,
    effectiveRailCollapsed,
    handleToggleSidebar,
    rightPaneAllowed,
    workbench.isOpen,
    handleToggleRightPane,
    overviewCard,
    changeAppearance,
    modPrefix,
    reclaimableBytes,
    store,
    locale,
    t,
  ]);

  const spotlightItems = useMemo<SpotlightItem[]>(() => {
    const q = paletteQuery.trim();
    if (!q) {
      const quick = allSpotlightItems.filter((it) => it.group === "quick").slice(0, 6);
      const svcs = allSpotlightItems.filter((it) => it.group === "services").slice(0, 4);
      const hosts = allSpotlightItems.filter((it) => it.group === "hosts" && it.id.startsWith("host-term:")).slice(0, 3);
      const projs = allSpotlightItems.filter((it) => it.group === "projects" && it.id.startsWith("proj:")).slice(0, 3);
      const navs = allSpotlightItems.filter((it) => it.group === "nav" && it.shortcut).slice(0, 9);
      return [...quick, ...svcs, ...hosts, ...projs, ...navs];
    }
    return allSpotlightItems
      .map((item) => ({
        item,
        score: scoreFuzzyItem(q, `${item.title} ${item.badge}`, `${item.subtitle} ${item.keywords ?? ""} ${getCommandGroupLabel(item.group)}`),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 16)
      .map((entry) => entry.item);
  }, [allSpotlightItems, paletteQuery]);

  const clampedPaletteIndex = spotlightItems.length > 0 ? Math.min(paletteIndex, spotlightItems.length - 1) : 0;

  useEffect(() => {
    setPaletteIndex(0);
  }, [paletteQuery, paletteOpen]);

  useEffect(() => {
    if (!paletteOpen) return;
    const activeNode = paletteListRef.current?.querySelector<HTMLElement>(`[data-palette-index="${clampedPaletteIndex}"]`);
    activeNode?.scrollIntoView?.({ block: "nearest" });
  }, [clampedPaletteIndex, paletteOpen]);

  const executeSpotlightItem = useCallback((item: SpotlightItem | undefined) => {
    if (!item) return;
    setPaletteOpen(false);
    setPaletteQuery("");
    item.action();
  }, []);

  const runningRuns = store.runs.filter((r) => r.status === "running");
  const avgRunPct =
    runningRuns.length > 0
      ? Math.round(runningRuns.reduce((s, r) => s + (r.progress_pct ?? 20), 0) / runningRuns.length)
      : 0;
  const installedPluginsCount =
    (store.builtinPlugins?.filter((b) => b.enabled).length ?? 0) +
    (store.extPlugins?.plugins.filter((p) => p.installed && p.enabled).length ?? 0);

  const shellStyle: CSSProperties = {
    ["--rail-w" as string]: effectiveRailCollapsed ? "var(--rail-collapsed-w)" : undefined,
    ["--wallpaper-dim" as string]: `${appearance.veil}%`,
  };

  return (
    <div
      ref={appRootRef}
      className="app-root"
      data-shell-tier={baseTier}
      data-collapsed={effectiveRailCollapsed ? "true" : undefined}
      data-has-wallpaper={appearance.wallpaper ? "true" : undefined}
      data-compact-rows={appearance.compact_rows ? "true" : undefined}
      style={shellStyle}
    >
      {appearance.wallpaper ? (
        <div
          className="app-wallpaper-layer"
          style={{
            backgroundImage: `url("${appearance.wallpaper.replaceAll('"', '\\"')}")`,
            filter: appearance.blur > 0 ? `blur(${appearance.blur}px)` : undefined,
          }}
          aria-hidden="true"
        />
      ) : null}

      <div className="detail-pane">
        <TitleBar
          activeWorkspace={store.workspace}
          breadcrumb={breadcrumb}
          sidebarCollapsed={effectiveRailCollapsed}
          onToggleSidebar={handleToggleSidebar}
          overviewCardOpen={overviewCard.isOpen}
          onToggleOverviewCard={overviewCard.toggleCard}
          rightDockOpen={rightPaneAllowed && workbench.isOpen}
          rightDockDisabled={!rightPaneAllowed}
          onToggleRightDock={handleToggleRightPane}
          onOpenPalette={() => {
            setPaletteQuery("");
            setPaletteIndex(0);
            setPaletteOpen(true);
          }}
          onOpenActivity={() => store.navigate({ workspace: "activity" })}
          runningTasksCount={runningRuns.length}
          runningTasksPct={avgRunPct}
          pendingApprovalsCount={store.approvals.length}
          themeMode={themeMode}
          onCycleTheme={() => setThemeMode((cur) => (cur === "system" ? "light" : cur === "light" ? "dark" : "system"))}
          localePref={localePref}
          onChangeLocale={handleLocaleChange}
          extraActions={
            updaterSnap?.state === "ready" && updaterSnap.release?.version ? (
              <ActionButton size="sm" variant="primary" onClick={() => void berthApi.openUpdaterWindow().catch(() => undefined)}>
                {t("updater.titlebar.ready", { version: updaterSnap.release.version })}
              </ActionButton>
            ) : updaterSnap?.state === "available" && updaterSnap.release?.version ? (
              <ActionButton size="sm" variant="primary" onClick={() => void berthApi.openUpdaterWindow().catch(() => undefined)}>
                {t("updater.titlebar.available", { version: updaterSnap.release.version })}
              </ActionButton>
            ) : undefined
          }
          summary={store.summary}
          maximised={maximised}
          onMinimise={() => void berthApi.windowMinimise().catch((e) => store.setError(classifyError(e)))}
          onToggleMaximise={() =>
            void berthApi.windowToggleMaximise().then(setMaximised).catch((e) => store.setError(classifyError(e)))
          }
          onHideToTray={() => void berthApi.closeMainWindow().catch((e) => store.setError(classifyError(e)))}
        />

        <div className="app-shell" data-rail-collapsed={effectiveRailCollapsed ? "true" : undefined}>
          <NavRail
            active={store.workspace}
            collapsed={effectiveRailCollapsed}
            subItemsByWorkspace={subItemsByWorkspace}
            summary={store.summary}
            pluginCount={installedPluginsCount}
            onSelect={(ws) => store.navigate({ workspace: ws })}
          />

          <div
            className="shell-stage-split"
            data-wb-mode={workbench.mode}
            data-wb-sync={activeSyncPhase !== "idle" ? activeSyncPhase : undefined}
            style={
              effectiveLockedCenterW
                ? ({ ["--center-stage-lock-w" as string]: `${effectiveLockedCenterW}px` } as CSSProperties)
                : undefined
            }
          >
            <div ref={centerStageRef} className="center-stage-row">
              <main
                ref={scrollContainer}
                className="workspace-main inner-scroll"
                onScroll={(event) => workspaceScroll.current.set(scrollKey, event.currentTarget.scrollTop)}
              >
                <FeedbackBanner error={appearanceError} onDismiss={() => setAppearanceError(null)} />
                <FeedbackBanner error={store.error} onDismiss={() => store.setError(null)} />
                <ViewStage activeKey={store.workspace} className="workspace-container">
                  {store.workspace === "overview" ? <OverviewWorkspace /> : null}
                  {store.workspace === "projects" ? <ProjectsWorkspace /> : null}
                  {store.workspace === "machine" ? <MachineWorkspace /> : null}
                  {store.workspace === "hosts" ? <HostsWorkspace workbenchKeepAlive /> : null}
                  {store.workspace === "space" ? <SpaceWorkspace /> : null}
                  {store.workspace === "env" ? <EnvWorkspace /> : null}
                  {store.workspace === "plugins" ? <PluginsWorkspace /> : null}
                  {store.workspace === "settings" ? (
                    <SettingsWorkspace
                      appearance={appearance}
                      themeMode={themeMode}
                      onThemeModeChange={setThemeMode}
                      localePref={localePref}
                      onLocalePrefChange={handleLocaleChange}
                      onAppearanceChange={(patch) => changeAppearance(patch)}
                      onWallpaperChange={(file) => void changeWallpaper(file)}
                    />
                  ) : null}
                  {store.workspace === "activity" ? <ActivityWorkspace /> : null}
                </ViewStage>
                {store.workbenchHostIds.length > 0 || (store.workspace === "hosts" && store.hostsTab === "workbench") ? (
                  <div
                    className="ssh-keepalive-layer workspace-container"
                    data-hidden={!(store.workspace === "hosts" && store.hostsTab === "workbench") ? "true" : undefined}
                  >
                    <SSHWorkbenchView />
                  </div>
                ) : null}
              </main>

              <WorkspaceOverviewCard
                overview={overviewCard}
                reclaimableBytes={reclaimableBytes}
                installedPluginsCount={installedPluginsCount}
                themeMode={themeMode}
                onCycleTheme={() =>
                  setThemeMode((cur) => (cur === "system" ? "light" : cur === "light" ? "dark" : "system"))
                }
              />
            </div>

            <WorkspaceRightWorkbench
              workbench={workbench}
              defaultTarget={defaultTargetForContext}
              paneWidthPx={effectiveRightPaneWidth}
              minPaneWidthPx={RIGHT_PANE_MIN_W}
              maxPaneWidthPx={maxRightPaneWidth}
              syncPhase={activeSyncPhase}
              accordionClosed={lastWasAccordionCloseRef.current}
              onResizePaneWidth={handleResizeRightPaneWidth}
              onResetPaneWidth={handleResetRightPaneWidth}
              onClosePane={handleCloseRightPane}
            />
          </div>
        </div>
      </div>

      <OverlayDialog
        open={paletteOpen}
        label={t("settings.palette.dialogLabel")}
        dialogClassName="command-palette-dialog"
        onCancel={() => setPaletteOpen(false)}
      >
        <div
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setPaletteIndex((prev) => (spotlightItems.length > 0 ? (prev + 1) % spotlightItems.length : 0));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setPaletteIndex((prev) =>
                spotlightItems.length > 0 ? (prev - 1 + spotlightItems.length) % spotlightItems.length : 0,
              );
            } else if (e.key === "Enter") {
              e.preventDefault();
              executeSpotlightItem(spotlightItems[clampedPaletteIndex]);
            }
          }}
        >
          <div className="command-palette-input-wrap">
            <MorphIcon name="search" />
            <TextField
              ref={paletteInputRef}
              type="text"
              className="command-palette-input"
              aria-label={t("settings.palette.inputAria")}
              placeholder={t("settings.palette.inputPlaceholder")}
              value={paletteQuery}
              onChange={(e) => setPaletteQuery(e.target.value)}
            />
            <kbd className="kbd-hint">Esc</kbd>
          </div>

          <div ref={paletteListRef} className="command-palette-list" role="listbox" aria-label={t("settings.palette.listAria")}>
            {spotlightItems.length === 0 ? (
              <EmptyState
                summary={t("settings.palette.empty", { query: paletteQuery })}
                actionLabel={paletteQuery ? t("settings.common.clearSearch") : undefined}
                onAction={paletteQuery ? () => setPaletteQuery("") : undefined}
              />
            ) : (
              spotlightItems.map((it, idx) => {
                const showGroup = idx === 0 || spotlightItems[idx - 1].group !== it.group;
                const isActive = idx === clampedPaletteIndex;
                return (
                  <div key={it.id}>
                    {showGroup ? <div className="command-palette-group">{getCommandGroupLabel(it.group)}</div> : null}
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-palette-index={idx}
                      data-active={isActive ? "true" : undefined}
                      className="command-palette-item"
                      onMouseEnter={() => setPaletteIndex(idx)}
                      onClick={() => executeSpotlightItem(it)}
                    >
                      <StatusBadge tone={it.tone} label={it.badge} />
                      <div className="command-palette-main">
                        <div className="command-palette-title">{it.title}</div>
                        <div className="command-palette-sub">{it.subtitle}</div>
                      </div>
                      <div className="command-palette-right">
                        {it.shortcut ? <kbd className="menu-kbd">{it.shortcut}</kbd> : null}
                        {isActive ? <span className="command-palette-action">↵ {it.actionHint ?? t("settings.palette.hintExec")}</span> : null}
                      </div>
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="command-palette-foot">
            <div className="command-palette-hints">
              <span className="command-palette-hint-item">
                <kbd className="menu-kbd">↑↓</kbd> {t("settings.palette.footSelect")}
              </span>
              <span className="command-palette-hint-item">
                <kbd className="menu-kbd">↵</kbd> {t("settings.palette.footRun")}
              </span>
              <span className="command-palette-hint-item">
                <kbd className="menu-kbd">{modPrefix}1–9</kbd> {t("settings.palette.footJump")}
              </span>
            </div>
            <span className="tabular-nums">{t("settings.palette.footCount", { count: spotlightItems.length })}</span>
          </div>
        </div>
      </OverlayDialog>

      <ConfirmDialog
        open={Boolean(store.pendingStartApproval)}
        title={t("settings.app.confirmStartTitle")}
        items={(store.pendingStartApproval?.services ?? []).map(
          (s) =>
            `${t("settings.app.startItem", { project: s.project_name, service: s.name, command: s.command })}${
              s.working_dir ? t("settings.app.startWorkingDir", { dir: s.working_dir }) : ""
            }${s.approval_scope ? t("settings.app.startApprovalScope", { scope: s.approval_scope }) : ""}`,
        )}
        consequence={t("settings.app.confirmStartConsequence")}
        confirmLabel={t("settings.app.confirmStartBtn")}
        onCancel={store.cancelStartApproval}
        onConfirm={() => {
          const name = store.pendingStartApproval?.services[0]?.project_name ?? "";
          void store.confirmStartApproval().then((ok) => {
            if (ok) store.showToast(t("settings.app.startedProject", { name }));
          });
        }}
      />

      <ToastPill message={store.toastMsg} tone={store.toastTone} />
    </div>
  );
}

function canPopoutTarget(target: RightWorkbenchTarget | null): boolean {
  if (!target) return false;
  return (
    target.kind === "project" ||
    target.kind === "host" ||
    target.kind === "host-vault-extras" ||
    target.kind === "ssh-backup-create" ||
    target.kind === "ssh-backup-snaps" ||
    target.kind === "ssh-migrate" ||
    target.kind === "space-placement" ||
    target.kind === "space-relocate" ||
    target.kind === "space-category"
  );
}

function WorkspaceRightWorkbench({
  workbench,
  defaultTarget,
  paneWidthPx,
  minPaneWidthPx,
  maxPaneWidthPx,
  syncPhase,
  accordionClosed,
  onResizePaneWidth,
  onResetPaneWidth,
  onClosePane,
}: {
  workbench: ReturnType<typeof useRightWorkbenchController>;
  defaultTarget: RightWorkbenchTarget | null;
  paneWidthPx: number;
  minPaneWidthPx: number;
  maxPaneWidthPx: number;
  syncPhase: "idle" | "opening" | "closing";
  accordionClosed: boolean;
  onResizePaneWidth: (width: number) => void;
  onResetPaneWidth: () => void;
  onClosePane: () => void;
}) {
  const store = useBerthStore();
  const onErr = useCallback((err: unknown) => store.setError(classifyError(err as Error)), [store]);
  const target = workbench.target;

  const handlePopout = useCallback(
    (cur: RightWorkbenchTarget) => {
      const done = () => {
        onClosePane();
      };
      if (cur.kind === "project" && cur.entityId) {
        void berthApi.openProjectWindow(cur.entityId, cur.title, cur.tab ?? "services").then(done).catch(onErr);
        return;
      }
      if (cur.kind === "host" && cur.entityId) {
        const subTab = cur.tab && cur.tab !== "edit" ? cur.tab : "overview";
        void berthApi.openSSHHostWindow(cur.entityId, cur.title, subTab).then(done).catch(onErr);
        return;
      }
      if (cur.kind === "host-vault-extras") {
        void berthApi.openSSHNetworkWindow(store.activeSSHHostId ?? "").then(done).catch(onErr);
        return;
      }
      if (
        cur.kind === "ssh-backup-create" ||
        cur.kind === "ssh-backup-snaps" ||
        cur.kind === "ssh-migrate"
      ) {
        void berthApi.openSSHBackupWindow(store.activeSSHHostId ?? "").then(done).catch(onErr);
        return;
      }
      if (
        cur.kind === "space-placement" ||
        cur.kind === "space-relocate" ||
        cur.kind === "space-category"
      ) {
        void berthApi.openSpaceWindow(store.spaceTab).then(done).catch(onErr);
      }
    },
    [onClosePane, onErr, store.activeSSHHostId, store.spaceTab],
  );

  const renderContent = (cur: RightWorkbenchTarget) => {
    if (cur.kind === "project") {
      return (
        <div className="wb-pane-pad">
          <ProjectWindowApp
            projectId={cur.entityId}
            initialTab={cur.tab ?? "services"}
            initialTitle={cur.title}
            embedded
            onTabChange={(nextTab: ProjectWindowTab) => workbench.updateTarget({ tab: nextTab })}
          />
        </div>
      );
    }

    if (cur.kind === "project-import") {
      const rawMode = cur.extra?.mode;
      const initialMode = rawMode === "clone" || rawMode === "roots" ? rawMode : "scan";
      return (
        <div className="wb-pane-pad">
          <ProjectImportPane
            initialMode={initialMode}
            initialCloneUrl={cur.extra?.cloneUrl ?? ""}
            onDone={(openedProjectId) => {
              if (openedProjectId) {
                store.focusRightDock({
                  entityType: "project",
                  entityId: openedProjectId,
                  workspace: "projects",
                  forceOpen: true,
                });
              }
            }}
          />
        </div>
      );
    }

    if (cur.kind === "host") {
      return (
        <div className="wb-pane-pad">
          <HostsWorkspace
            standaloneHostId={cur.entityId}
            standaloneTab={cur.tab || "overview"}
            initialHostSubTab={cur.tab || "overview"}
            embeddedInPane
            onStandaloneTabChange={(nextTab) => workbench.updateTarget({ tab: nextTab })}
          />
        </div>
      );
    }

    if (cur.kind === "host-create") {
      return (
        <div className="wb-pane-pad">
          <HostCreatePane
            onSaved={(savedId) =>
              store.focusRightDock({
                entityType: "host",
                entityId: savedId,
                workspace: "hosts",
                forceOpen: true,
              })
            }
            onCancel={onClosePane}
          />
        </div>
      );
    }

    if (cur.kind === "host-import-config") {
      return (
        <div className="wb-pane-pad">
          <HostImportConfigPane onImported={onClosePane} />
        </div>
      );
    }

    if (cur.kind === "host-vault-extras") {
      return (
        <div className="wb-pane-pad workspace-stack">
          <SSHVaultKeychainPanel hosts={store.sshHosts ?? undefined} />
          <SSHVaultTunnelsPanel hosts={store.sshHosts ?? undefined} />
        </div>
      );
    }

    if (cur.kind === "host-batch") {
      return (
        <div className="wb-pane-pad">
          <HostBatchRecipePane />
        </div>
      );
    }

    if (cur.kind === "ssh-backup-create" || cur.kind === "ssh-backup-snaps" || cur.kind === "ssh-migrate") {
      const mode =
        cur.kind === "ssh-migrate" ? "migrate" : cur.kind === "ssh-backup-snaps" ? "snaps" : "create";
      return (
        <div className="wb-pane-pad">
          <SSHBackupRightPane
            hosts={store.sshHosts ?? undefined}
            mode={mode}
            policyId={cur.kind === "ssh-backup-snaps" ? cur.entityId : undefined}
            onSelectPolicy={(id) =>
              store.focusRightDock({
                entityType: "ssh-backup-snaps",
                entityId: id,
                workspace: "hosts",
                forceOpen: true,
              })
            }
          />
        </div>
      );
    }

    if (cur.kind === "space-placement" || cur.kind === "space-relocate" || cur.kind === "space-category") {
      const mode =
        cur.kind === "space-placement"
          ? "placement"
          : cur.kind === "space-relocate"
            ? "relocate"
            : "category";
      return (
        <div className="wb-pane-pad">
          <SpaceRightPane mode={mode} targetId={cur.entityId} mountFilter={cur.extra?.mount} />
        </div>
      );
    }

    return null;
  };

  return (
    <RightWorkbenchPane
      mode={workbench.mode}
      target={target}
      fullscreen={workbench.fullscreen}
      widthPx={paneWidthPx}
      minWidthPx={minPaneWidthPx}
      maxWidthPx={maxPaneWidthPx}
      syncPhase={syncPhase}
      accordionClosed={accordionClosed}
      onPopout={canPopoutTarget(target) ? handlePopout : undefined}
      onToggleFullscreen={() => workbench.toggleFullscreen(defaultTarget)}
      onClosePane={onClosePane}
      onResizeWidth={onResizePaneWidth}
      onResetWidth={onResetPaneWidth}
    >
      {target ? renderContent(target) : null}
    </RightWorkbenchPane>
  );
}

function formatStepDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}:${String(rem).padStart(2, "0")}`;
}

function WorkspaceOverviewCard({
  overview,
  reclaimableBytes,
  installedPluginsCount,
  themeMode,
  onCycleTheme,
}: {
  overview: ReturnType<typeof useOverviewCardController>;
  reclaimableBytes: number;
  installedPluginsCount: number;
  themeMode: ThemeMode;
  onCycleTheme: () => void;
}) {
  const store = useBerthStore();
  const { locale, t } = useI18n();
  const onErr = useCallback((err: unknown) => store.setError(classifyError(err as Error)), [store]);

  const menuItems = useMemo(
    () => [{ label: t("settings.overview.resetAuto"), onSelect: () => overview.resetToAuto() }],
    [overview, locale, t],
  );

  const recycleGroupRows = useMemo(() => {
    const safeItems = buildUnifiedRecycleItems(store.storage).filter((i) => i.grade === "safe" && i.bytes > 0);
    const sums = new Map<RecycleGroupKey, number>();
    for (const item of safeItems) {
      sums.set(item.group, (sums.get(item.group) ?? 0) + item.bytes);
    }
    return [...sums.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([group, bytes]) => ({ group, label: getRecycleGroupLabel(group), bytes }));
  }, [store.storage, locale]);

  const projects = store.fleet?.projects ?? [];
  const activeProjects = projects.filter((p) => !p.archived);
  const dirtyChanges = activeProjects.reduce((acc, p) => acc + p.git.dirty_count + p.git.untracked_count, 0);
  const behindCommits = activeProjects.reduce((acc, p) => acc + p.git.behind_count, 0);
  const dirtyProjects = activeProjects.filter(
    (p) => p.git.dirty_count + p.git.untracked_count > 0 || p.git.unpushed_count > 0 || p.git.behind_count > 0,
  );
  const totalArtifactBytes = activeProjects.reduce((acc, p) => acc + (p.artifact_bytes || 0), 0);
  const firstProj = activeProjects[0] ?? null;
  const firstDirtyProj = dirtyProjects[0] ?? firstProj;

  const managedServices = store.serviceStates.length > 0 ? store.serviceStates : store.runtime?.managed_services ?? [];
  const runningServicesList = managedServices.filter(
    (s) => s.running || (["Running", "Launched", "Foreground"].includes(s.status) && s.pid > 0),
  );

  const hosts = store.sshHosts ?? [];
  const onlineHostsCount = hosts.filter((h) => store.sshProbes[h.id]?.reachable).length;
  const runningServicesCount = store.summary?.running_count ?? store.runtime?.running_count ?? 0;
  const unregCount = store.summary?.unreg_count ?? store.runtime?.unregistered.length ?? 0;
  const conflictCount = store.summary?.conflict_count ?? store.runtime?.conflict_ports.length ?? 0;

  const latestRun = store.runs[0] ?? null;
  const timelineSteps: TimelineStepView[] = (latestRun?.steps ?? []).slice(0, 6).map((step) => ({
    id: step.id,
    title: step.title,
    tone:
      step.status === "succeeded"
        ? "ok"
        : step.status === "failed"
          ? "danger"
          : step.status === "running"
            ? "info"
            : "neutral",
    durationLabel: formatStepDuration(step.duration_ms),
  }));

  const disks = Array.isArray(store.volumes) ? store.volumes : store.storage?.placement.disks ?? [];
  const allContainers = store.docker?.containers ?? [];
  const runningContainers = allContainers.filter((c) => c.running);
  const listeningPortsCount =
    store.runtime?.port_listeners?.length ??
    (store.runtime?.port_bands ?? []).reduce((sum, b) => sum + b.slots.length, 0) ??
    store.livePorts.length;

  const hostAlerts = hosts.filter((h) => {
    const p = store.sshProbes[h.id];
    if (p && !p.reachable) return true;
    if (p && p.disk_pct >= 85) return true;
    if (h.days_until_expiry !== undefined && h.days_until_expiry <= 14) return true;
    return false;
  });

  const placementProblems = (store.storage?.placement.items ?? []).filter(
    (it) => it.problem && it.decision !== "declined",
  );

  const toolchains = store.storage?.toolchains ?? [];
  const installedToolchainsCount = toolchains.filter((t) => t.installed).length;
  const configDiags = store.sync?.diagnostics ?? [];
  const explainedCount = store.sync?.explained.length ?? 0;
  const skillTargets = store.sync?.skills.targets ?? [];
  const uninjectedSkills = skillTargets.filter((t) => t.state !== "injected");
  const installedAgents = (store.detectedAgents ?? []).filter((a) => a.installed);

  const extList = store.extPlugins?.plugins ?? [];
  const openers = store.openersOverview?.openers ?? [];
  const readyOpenersCount = openers.filter((o) => o.ready).length;
  const openerDefaults = store.openersOverview?.preference.defaults ?? {};
  const openerKinds: { kind: string; label: string }[] = [
    { kind: "editor", label: t("settings.overview.openerEditor") },
    { kind: "terminal", label: t("settings.overview.openerTerminal") },
    { kind: "database", label: t("settings.overview.openerDatabase") },
    { kind: "ssh", label: t("settings.overview.openerSsh") },
  ];
  const openerSummaryRows = openerKinds.map(({ kind, label }) => {
    const preferredId = openerDefaults[kind];
    const match =
      openers.find((o) => o.id === preferredId && o.ready) ??
      openers.find((o) => o.kind === kind && o.ready) ??
      null;
    return { kind, label, activeLabel: match?.label ?? t("settings.overview.openerSystemDefault") };
  });

  const syncAhead = store.summary?.sync_ahead ?? store.sync?.sync.ahead ?? 0;
  const syncBehind = store.summary?.sync_behind ?? store.sync?.sync.behind ?? 0;
  const runningRuns = store.runs.filter((r) => r.status === "running");

  const focusProj =
    activeProjects.find((p) => p.id === store.activeProjectId) ?? firstDirtyProj ?? firstProj;
  const focusHost =
    hosts.find((h) => h.id === store.activeSSHHostId) ?? hosts[0] ?? null;
  const artifactProjects = activeProjects
    .filter((p) => (p.artifact_bytes ?? 0) > 0)
    .sort((a, b) => (b.artifact_bytes ?? 0) - (a.artifact_bytes ?? 0));
  const overriddenRules = (store.sync?.explained ?? []).filter((e) => e.winning_layer !== "builtin");
  const hddToolchains = toolchains.filter((t) => t.installed && t.media === "hdd");

  const openGitWindow = useCallback(
    (proj = focusProj) => {
      if (!proj) return;
      void berthApi
        .openGitWorkbenchWindow(proj.id, proj.local_path, proj.git.branch ?? "", proj.name)
        .catch(onErr);
    },
    [focusProj, onErr],
  );

  const openProjectPane = useCallback(
    (projectId: string, tab = "services") => {
      if (store.workspace !== "projects" || store.projectsTab !== "local") {
        store.navigate({ workspace: "projects", projectsTab: "local" });
      }
      store.focusRightDock({ entityType: "project", entityId: projectId, tab, workspace: "projects", forceOpen: true });
    },
    [store],
  );

  const openHostPane = useCallback(
    (hostId: string, tab = "overview") => {
      if (store.workspace !== "hosts" || (store.hostsTab !== "vault" && store.hostsTab !== "monitor")) {
        store.navigate({ workspace: "hosts", hostsTab: "vault" });
      }
      store.focusRightDock({ entityType: "host", entityId: hostId, tab, workspace: "hosts", forceOpen: true });
    },
    [store],
  );

  const openSpacePane = useCallback(
    (entityType: "space-placement" | "space-relocate" | "space-category", entityId: string, tab: "volumes" | "recycle", title?: string) => {
      if (store.workspace !== "space" || store.spaceTab !== tab) {
        store.navigate({ workspace: "space", spaceTab: tab });
      }
      store.focusRightDock({ entityType, entityId, title, workspace: "space", forceOpen: true });
    },
    [store],
  );

  const hotspotSectionNode = useMemo(() => {
    const candidates: { score: number; item: HotspotTipItem }[] = [];
    const boost = (wsList: string[]) => (wsList.includes(store.workspace) ? 45 : 0);

    if (conflictCount > 0) {
      candidates.push({
        score: 100 + boost(["machine", "projects", "overview"]),
        item: {
          id: "hot:port-conflict",
          tone: "danger",
          title: t("settings.overview.hotPortConflict", { count: conflictCount }),
          stat: t("settings.overview.hotPortConflictStat"),
          onAction: () => store.navigate({ workspace: "machine", machineTab: "ports" }),
        },
      });
    }

    if (store.approvals.length > 0) {
      candidates.push({
        score: 95 + boost(["activity", "machine", "hosts", "overview"]),
        item: {
          id: "hot:approvals",
          tone: "warn",
          title: t("settings.overview.hotApprovals", { count: store.approvals.length }),
          stat: t("settings.overview.hotApprovalsStat"),
          onAction: () => store.navigate({ workspace: "activity", activityTab: "agent" }),
        },
      });
    }

    if (latestRun?.status === "failed") {
      candidates.push({
        score: 92 + boost(["activity", "projects", "overview"]),
        item: {
          id: "hot:run-failed",
          tone: "danger",
          title: t("settings.overview.hotRunFailed", { title: latestRun.title }),
          stat: t("settings.overview.hotRunFailedStat"),
          onAction: () => store.navigate({ workspace: "activity", activityTab: "history" }),
        },
      });
    }

    if (hostAlerts.length > 0) {
      const h0 = hostAlerts[0];
      const p0 = store.sshProbes[h0.id];
      const reason =
        p0 && !p0.reachable
          ? t("settings.overview.hostOffline")
          : p0 && p0.disk_pct >= 85
            ? t("settings.overview.hostDisk", { pct: Math.round(p0.disk_pct) })
            : t("settings.overview.hostExpiry", { days: h0.days_until_expiry ?? 0 });
      candidates.push({
        score: (p0 && !p0.reachable ? 90 : 80) + boost(["hosts", "overview"]),
        item: {
          id: `hot:host:${h0.id}`,
          tone: p0 && !p0.reachable ? "danger" : "warn",
          title:
            hostAlerts.length > 1
              ? t("settings.overview.hotHostMulti", { name: h0.name, count: hostAlerts.length, reason })
              : t("settings.overview.hotHostSingle", { name: h0.name, reason }),
          stat: t("settings.overview.hotHostStat"),
          onAction: () => openHostPane(h0.id),
        },
      });
    }

    if (placementProblems.length > 0 || hddToolchains.length > 0) {
      const count = placementProblems.length + hddToolchains.length;
      const prob0 = placementProblems[0];
      candidates.push({
        score: 78 + boost(["space", "env", "projects"]),
        item: {
          id: "hot:hdd",
          tone: "warn",
          title: t("settings.overview.hotHdd", { count }),
          stat: t("settings.overview.hotHddStat"),
          onAction: () => {
            if (prob0) {
              openSpacePane("space-placement", prob0.id, "volumes", prob0.label || prob0.id);
            } else {
              openSpacePane("space-relocate", "custom", "volumes", t("settings.dock.spaceRelocateTitle"));
            }
          },
        },
      });
    }

    if (configDiags.length > 0) {
      candidates.push({
        score: 86 + boost(["env", "settings"]),
        item: {
          id: "hot:toml-diag",
          tone: "danger",
          title: t("settings.overview.hotTomlDiag", { count: configDiags.length }),
          stat: `${configDiags[0].layer}:${configDiags[0].line}`,
          onAction: () => store.navigate({ workspace: "env", envTab: "rules" }),
        },
      });
    }

    if (dirtyProjects.length > 0) {
      const target = firstDirtyProj!;
      const targetDirty = target.git.dirty_count + target.git.untracked_count;
      candidates.push({
        score: 68 + boost(["projects", "overview"]),
        item: {
          id: "hot:git-dirty",
          tone: "accent",
          title:
            dirtyProjects.length === 1
              ? t("settings.overview.hotGitSingle", { name: target.name })
              : t("settings.overview.hotGitMulti", { name: target.name, count: dirtyProjects.length }),
          stat: targetDirty > 0 ? `+${targetDirty}` : `↓${target.git.behind_count}`,
          onAction: () => openGitWindow(target),
        },
      });
    }

    if (unregCount > 0) {
      candidates.push({
        score: 64 + boost(["machine", "overview"]),
        item: {
          id: "hot:unreg",
          tone: "info",
          title: t("settings.overview.hotUnreg", { count: unregCount }),
          stat: t("settings.overview.hotUnregStat"),
          onAction: () => store.navigate({ workspace: "machine", machineTab: "gate" }),
        },
      });
    }

    if (reclaimableBytes >= 256 * 1024 * 1024) {
      candidates.push({
        score: 60 + boost(["space", "projects"]),
        item: {
          id: "hot:reclaim",
          tone: "info",
          title: t("settings.overview.hotReclaim", { size: formatBytes(reclaimableBytes) }),
          stat: t("settings.overview.hotReclaimStat"),
          onAction: () => openSpacePane("space-category", "safe", "recycle", getSpaceCategoryLabel("safe")),
        },
      });
    }

    if (syncAhead + syncBehind > 0) {
      candidates.push({
        score: 58 + boost(["settings", "env"]),
        item: {
          id: "hot:sync",
          tone: "info",
          title: t("settings.overview.hotSync"),
          stat: `↑${syncAhead} ↓${syncBehind}`,
          onAction: () => store.navigate({ workspace: "settings", settingsTab: "sync" }),
        },
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    const topTips = candidates.slice(0, 2).map((c) => c.item);

    if (topTips.length === 0) {
      if (store.workspace === "hosts" && hosts.length > 0) {
        topTips.push({
          id: "calm:hosts",
          tone: "ok",
          title: t("settings.overview.calmHosts"),
        });
      } else if (store.workspace === "projects" && activeProjects.length > 0) {
        topTips.push({
          id: "calm:projects",
          tone: "ok",
          title: t("settings.overview.calmProjects", { count: activeProjects.length }),
        });
      } else if (store.workspace === "space") {
        topTips.push({
          id: "calm:space",
          tone: "ok",
          title: t("settings.overview.calmSpace"),
        });
      } else {
        topTips.push({
          id: "calm:all",
          tone: "ok",
          title: t("settings.overview.calmDefault"),
        });
      }
    }

    const realGauges: { weight: number; spec: MeterCapsuleSpec }[] = [];
    const cpuPct = store.monitor ? store.monitor.cpu_pct : null;
    const memPct = store.monitor ? store.monitor.mem_pct : store.memory ? store.memory.used_pct : null;
    if (typeof cpuPct === "number" && Number.isFinite(cpuPct)) {
      realGauges.push({
        weight: cpuPct + (store.workspace === "machine" ? 25 : 0),
        spec: { tag: "CPU", pct: cpuPct },
      });
    }
    if (typeof memPct === "number" && Number.isFinite(memPct)) {
      realGauges.push({
        weight: memPct + (store.workspace === "machine" ? 25 : 0),
        spec: { tag: t("settings.overview.tagMem"), pct: memPct },
      });
    }
    for (const d of disks.slice(0, 2)) {
      if (typeof d.used_pct === "number" && Number.isFinite(d.used_pct)) {
        realGauges.push({
          weight: d.used_pct + (store.workspace === "space" ? 30 : 0),
          spec: { tag: d.mount, pct: d.used_pct },
        });
      }
    }
    if (store.workspace === "hosts") {
      for (const h of hosts) {
        const p = store.sshProbes[h.id];
        if (p?.reachable) {
          const peak = Math.max(p.cpu_pct ?? 0, p.mem_pct ?? 0, p.disk_pct ?? 0);
          realGauges.push({
            weight: peak + 35,
            spec: { tag: h.name, pct: peak },
          });
        }
      }
    }
    if (runningRuns[0] && typeof runningRuns[0].progress_pct === "number") {
      realGauges.push({
        weight: 90,
        spec: { tag: t("settings.overview.tagTask"), pct: runningRuns[0].progress_pct },
      });
    }

    realGauges.sort((a, b) => b.weight - a.weight);
    const hottestCapsules = realGauges.slice(0, 2).map((g) => g.spec);
    const meters =
      hottestCapsules.length > 0
        ? [
            {
              label: hottestCapsules.some((c) => (c.pct ?? 0) >= 85)
                ? t("settings.overview.meterHigh")
                : t("settings.overview.meterLoad"),
              capsules: hottestCapsules,
            },
          ]
        : [];

    return (
      <OverviewHotspotSection
        title={candidates.length > 0 ? t("settings.overview.hotspotsTitle") : t("settings.overview.tipsTitle")}
        tips={topTips}
        meters={meters}
        storageKey="dock.hotspots"
      />
    );
  }, [
    store,
    conflictCount,
    latestRun,
    hostAlerts,
    placementProblems,
    hddToolchains.length,
    configDiags,
    dirtyProjects.length,
    firstDirtyProj,
    unregCount,
    reclaimableBytes,
    syncAhead,
    syncBehind,
    hosts,
    activeProjects.length,
    disks,
    runningRuns,
    openGitWindow,
    openHostPane,
    openSpacePane,
    locale,
    t,
  ]);

  const renderWorkspaceOverviewBody = () => {
    if (store.workspace === "projects") {
      if (store.projectsTab === "remote" || store.projectsTab === "starred") {
        const listCount =
          store.projectsTab === "starred" ? store.starredRepos.length : store.githubRepos.length;
        const unpushedProjects = activeProjects.filter((p) => p.git.unpushed_count > 0 || p.git.behind_count > 0);
        return (
          <>
            <div className="right-ops-action-list">
              <OverviewActionRow
                icon="globe"
                label={store.projectsTab === "starred" ? t("settings.overview.starredCatalog") : t("settings.overview.remoteCatalog")}
                statText={t("settings.overview.catalogStat", { remote: listCount, local: activeProjects.length })}
                trailingChevron
                onClick={() => store.setProjectsTab("local")}
              />
              {focusProj ? (
                <OverviewActionRow
                  icon="code"
                  label={t("settings.overview.reviewProject", { name: focusProj.name })}
                  diffAdded={
                    focusProj.git.dirty_count + focusProj.git.untracked_count > 0
                      ? focusProj.git.dirty_count + focusProj.git.untracked_count
                      : undefined
                  }
                  diffRemoved={focusProj.git.behind_count > 0 ? focusProj.git.behind_count : undefined}
                  onClick={() => openGitWindow(focusProj)}
                  onPopout={() => openGitWindow(focusProj)}
                  popoutLabel={t("settings.overview.popoutGit")}
                />
              ) : null}
            </div>

            <OverviewFoldSection
              title={t("settings.overview.unpushedProjects")}
              count={unpushedProjects.length}
              storageKey="dock.proj.remoteDrift"
              defaultOpen
              hideWhenEmpty
            >
              {unpushedProjects.slice(0, 5).map((p) => (
                <OverviewActionRow
                  key={p.id}
                  icon="folder"
                  label={p.name}
                  statText={`↑${p.git.unpushed_count} ↓${p.git.behind_count}`}
                  onClick={() => openProjectPane(p.id, "git")}
                />
              ))}
            </OverviewFoldSection>

            {hotspotSectionNode}
          </>
        );
      }

      return (
        <>
          <div className="right-ops-action-list">
            {focusProj ? (
              <OverviewActionRow
                icon="code"
                label={t("settings.overview.reviewProject", { name: focusProj.name })}
                diffAdded={
                  focusProj.git.dirty_count + focusProj.git.untracked_count > 0
                    ? focusProj.git.dirty_count + focusProj.git.untracked_count
                    : undefined
                }
                diffRemoved={focusProj.git.behind_count > 0 ? focusProj.git.behind_count : undefined}
                onClick={() => openGitWindow(focusProj)}
                onPopout={() => openGitWindow(focusProj)}
                popoutLabel={t("settings.overview.popoutGit")}
              />
            ) : null}
            {focusProj ? (
              <OverviewActionRow
                icon="database"
                label={t("settings.overview.projectDb", { name: focusProj.name })}
                statText={t("settings.overview.projectDbStat")}
                onClick={() =>
                  void berthApi
                    .openProjectDBWindow(focusProj.id, focusProj.local_path, focusProj.name)
                    .catch(onErr)
                }
              />
            ) : null}
            <OverviewActionRow
              icon="folder"
              label={t("settings.dock.projectImportTitle")}
              statText={t("settings.overview.importCloneStat")}
              onClick={() =>
                store.focusRightDock({
                  entityType: "project-import",
                  entityId: "import",
                  workspace: "projects",
                  extra: { mode: "scan" },
                  forceOpen: true,
                })
              }
            />
          </div>

          <OverviewFoldSection
            title={t("settings.overview.dirtySection")}
            count={dirtyProjects.length}
            storageKey="dock.proj.dirty"
            defaultOpen
          >
            {dirtyProjects.length > 0 ? (
              dirtyProjects.slice(0, 5).map((p) => {
                const changes = p.git.dirty_count + p.git.untracked_count;
                return (
                  <OverviewActionRow
                    key={p.id}
                    icon="fleet"
                    label={p.name}
                    diffAdded={changes > 0 ? changes : undefined}
                    diffRemoved={p.git.behind_count > 0 ? p.git.behind_count : undefined}
                    statText={changes === 0 && p.git.unpushed_count > 0 ? `↑${p.git.unpushed_count}` : undefined}
                    onClick={() => openProjectPane(p.id, "git")}
                  />
                );
              })
            ) : (
              <OverviewActionRow
                icon="check"
                label={t("settings.overview.allReposClean")}
                statText={t("settings.overview.repoCount", { count: activeProjects.length })}
                onClick={() => focusProj && openProjectPane(focusProj.id, "services")}
              />
            )}
          </OverviewFoldSection>

          <OverviewFoldSection
            title={t("settings.overview.artifactsSection")}
            count={artifactProjects.length}
            storageKey="dock.proj.artifacts"
            defaultOpen={false}
            hideWhenEmpty
          >
            {artifactProjects.slice(0, 4).map((p) => (
              <OverviewActionRow
                key={p.id}
                icon="trash"
                label={p.name}
                statText={formatBytes(p.artifact_bytes || 0)}
                onClick={() => openProjectPane(p.id, "release")}
              />
            ))}
          </OverviewFoldSection>

          {hotspotSectionNode}
        </>
      );
    }

    if (store.workspace === "machine") {
      return (
        <>
          <div className="right-ops-action-list">
            <OverviewActionRow
              icon="runtime"
              label={t("common.win.taskManager")}
              statText={t("settings.overview.taskMgrStat")}
              onClick={() =>
                void berthApi
                  .openToolWindow("task-manager", "/?view=task-manager", t("common.win.taskManager"), 761, 561, true)
                  .catch(onErr)
              }
            />
            <OverviewActionRow
              icon="layers"
              label={t("common.win.ports")}
              statText={
                conflictCount > 0
                  ? t("settings.overview.portsStatConflict", { count: listeningPortsCount, conflicts: conflictCount })
                  : t("settings.overview.portsStat", { count: listeningPortsCount })
              }
              trailingChevron
              onClick={() => store.navigate({ workspace: "machine", machineTab: "ports" })}
              onPopout={() => void berthApi.openPortsWindow().catch(onErr)}
              popoutLabel={t("settings.overview.popoutPorts")}
            />
            <OverviewActionRow
              icon="container"
              label={t("settings.overview.dockerEngine")}
              statText={t("settings.overview.dockerStat", { running: runningContainers.length, total: allContainers.length })}
              trailingChevron
              onClick={() => store.navigate({ workspace: "machine", machineTab: "docker" })}
              onPopout={() => void berthApi.openDockerWindow().catch(onErr)}
              popoutLabel={t("settings.overview.popoutDocker")}
            />
          </div>

          <OverviewFoldSection
            title={t("settings.overview.unregAndRunning")}
            count={unregCount + runningServicesList.length}
            storageKey="dock.machine.services"
            defaultOpen
          >
            {unregCount > 0 ? (
              <OverviewActionRow
                icon="shield"
                label={t("settings.overview.pendingUnreg")}
                statText={t("settings.overview.itemCount", { count: unregCount })}
                trailingChevron
                onClick={() => store.navigate({ workspace: "machine", machineTab: "gate" })}
              />
            ) : null}
            {runningServicesList.slice(0, 4).map((svc) => (
              <OverviewActionRow
                key={`${svc.project_id}:${svc.name}`}
                icon="play"
                label={`${svc.project_name} · ${svc.name}`}
                statText={svc.port ? `:${svc.port}` : t("settings.overview.svcRunning")}
                onClick={() => openProjectPane(svc.project_id, "services")}
              />
            ))}
          </OverviewFoldSection>

          {hotspotSectionNode}
        </>
      );
    }

    if (store.workspace === "hosts") {
      return (
        <>
          <div className="right-ops-action-list">
            <OverviewActionRow
              icon="plus"
              label={t("settings.dock.hostCreateTitle")}
              statText={t("settings.overview.hostSshStat")}
              onClick={() => {
                if (store.hostsTab !== "vault" && store.hostsTab !== "monitor") {
                  store.setHostsTab("vault");
                }
                store.focusRightDock({ entityType: "host-create", entityId: "new", workspace: "hosts", forceOpen: true });
              }}
            />
            <OverviewActionRow
              icon="key"
              label={t("settings.dock.hostVaultExtrasTitle")}
              onClick={() => {
                if (store.hostsTab !== "vault" && store.hostsTab !== "monitor") {
                  store.setHostsTab("vault");
                }
                store.focusRightDock({
                  entityType: "host-vault-extras",
                  entityId: "vault-extras",
                  workspace: "hosts",
                  forceOpen: true,
                });
              }}
              onPopout={() => void berthApi.openSSHNetworkWindow(focusHost?.id ?? "").catch(onErr)}
              popoutLabel={t("settings.overview.popoutNetwork")}
            />
            <OverviewActionRow
              icon="transfer"
              label={t("settings.overview.backupMigrate")}
              trailingChevron
              onClick={() => store.setHostsTab("backup")}
              onPopout={() => void berthApi.openSSHBackupWindow(focusHost?.id ?? "").catch(onErr)}
              popoutLabel={t("settings.overview.popoutBackup")}
            />
          </div>

          <OverviewFoldSection
            title={t("settings.overview.hostsQuick")}
            count={hosts.length}
            storageKey="dock.hosts.quick"
            defaultOpen
          >
            {hosts.slice(0, 6).map((h) => {
              const p = store.sshProbes[h.id];
              const stat = p ? (p.reachable ? `${p.latency_ms}ms` : t("settings.overview.hostOfflineStat")) : h.host;
              return (
                <OverviewActionRow
                  key={h.id}
                  icon="server"
                  label={h.name}
                  statText={stat}
                  onClick={() => openHostPane(h.id)}
                  onPopout={() => void berthApi.openSSHHostWindow(h.id, h.name, "overview").catch(onErr)}
                  popoutLabel={t("settings.overview.popoutHost", { name: h.name })}
                />
              );
            })}
            {hosts.length > 0 && store.hostsTab !== "sftp" ? (
              <OverviewActionRow
                icon="folder"
                label={t("settings.overview.openSftp")}
                trailingChevron
                onClick={() => store.setHostsTab("sftp")}
                onPopout={() =>
                  focusHost && void berthApi.openSSHSFTPWindow(focusHost.id).catch(onErr)
                }
              />
            ) : null}
          </OverviewFoldSection>

          {hotspotSectionNode}
        </>
      );
    }

    if (store.workspace === "space") {
      return (
        <>
          <div className="right-ops-action-list">
            <OverviewActionRow
              icon="folder"
              label={t("settings.dock.spaceRelocateTitle")}
              statText={t("settings.overview.relocateStat")}
              onClick={() => openSpacePane("space-relocate", "custom", "volumes", t("settings.dock.spaceRelocateTitle"))}
            />
            <OverviewActionRow
              icon="trash"
              label={t("settings.overview.safeRecycleExplore")}
              statText={reclaimableBytes > 0 ? formatBytes(reclaimableBytes) : t("settings.overview.scannedStat")}
              onClick={() => openSpacePane("space-category", "safe", "recycle", getSpaceCategoryLabel("safe"))}
              onPopout={() => void berthApi.openSpaceWindow("recycle").catch(onErr)}
              popoutLabel={t("settings.overview.popoutSpace")}
            />
          </div>

          <OverviewFoldSection
            title={t("settings.overview.safeRecycleGroups")}
            count={recycleGroupRows.length}
            storageKey="dock.space.recycle"
            defaultOpen
          >
            {recycleGroupRows.map((row) => (
              <OverviewActionRow
                key={row.group}
                icon="trash"
                label={row.label}
                statText={formatBytes(row.bytes)}
                onClick={() => openSpacePane("space-category", row.group, "recycle", row.label)}
              />
            ))}
          </OverviewFoldSection>

          {hotspotSectionNode}
        </>
      );
    }

    if (store.workspace === "env") {
      return (
        <>
          <div className="right-ops-action-list">
            <OverviewActionRow
              icon="runtime"
              label={t("settings.overview.toolchainsRuntime")}
              statText={t("settings.overview.toolchainsStat", { ready: installedToolchainsCount, total: toolchains.length })}
              trailingChevron
              onClick={() => store.setEnvTab("toolchains")}
            />
            <OverviewActionRow
              icon="layers"
              label={t("settings.overview.tomlRules")}
              statText={t("settings.overview.tomlRulesStat", { count: explainedCount, overridden: overriddenRules.length })}
              trailingChevron
              onClick={() => store.setEnvTab("rules")}
            />
            <OverviewActionRow
              icon="terminal"
              label={t("settings.overview.pathAndEnv")}
              trailingChevron
              onClick={() => store.setEnvTab("path")}
            />
            <OverviewActionRow
              icon="code"
              label={t("settings.overview.extAgentSkills")}
              statText={t("settings.overview.detectedStat", { count: installedAgents.length })}
              trailingChevron
              onClick={() => store.setEnvTab("agent")}
            />
          </div>

          <OverviewFoldSection
            title={t("settings.overview.configDiagsSection")}
            count={configDiags.length + uninjectedSkills.length}
            storageKey="dock.env.diags"
            defaultOpen
            hideWhenEmpty
          >
            {configDiags.slice(0, 3).map((d, idx) => (
              <OverviewActionRow
                key={`${d.file}:${d.line}:${idx}`}
                icon="shield"
                label={d.message}
                statText={`${d.layer}:${d.line}`}
                onClick={() => store.setEnvTab("rules")}
              />
            ))}
            {uninjectedSkills.slice(0, 3).map((sk) => (
              <OverviewActionRow
                key={sk.id}
                icon="puzzle"
                label={t("settings.overview.skillNotInjected", { label: sk.label })}
                statText={sk.state}
                onClick={() => store.setEnvTab("agent")}
              />
            ))}
          </OverviewFoldSection>

          {hotspotSectionNode}
        </>
      );
    }

    if (store.workspace === "plugins") {
      return (
        <>
          <div className="right-ops-action-list">
            <OverviewActionRow
              icon="search"
              label={t("settings.overview.discoverMarket")}
              statText={t("settings.overview.pluginModelsStat", { count: extList.length })}
              trailingChevron
              onClick={() => store.setPluginsTab("discover")}
            />
            <OverviewActionRow
              icon="puzzle"
              label={t("settings.overview.installedEnabled")}
              statText={t("settings.overview.enabledStat", { count: installedPluginsCount })}
              trailingChevron
              onClick={() => store.setPluginsTab("installed")}
            />
            <OverviewActionRow
              icon="external"
              label={t("settings.overview.openersQuick")}
              statText={t("settings.overview.readyStat", { count: readyOpenersCount })}
              trailingChevron
              onClick={() => store.setPluginsTab("openers")}
            />
          </div>

          <OverviewFoldSection
            title={t("settings.overview.currentOpeners")}
            count={openerSummaryRows.length}
            storageKey="dock.plugins.openers"
            defaultOpen
          >
            {openerSummaryRows.map((row) => (
              <OverviewActionRow
                key={row.kind}
                icon="external"
                label={row.label}
                statText={row.activeLabel}
                onClick={() => store.setPluginsTab("openers")}
              />
            ))}
          </OverviewFoldSection>

          {hotspotSectionNode}
        </>
      );
    }

    if (store.workspace === "settings") {
      return (
        <>
          <div className="right-ops-action-list">
            <OverviewActionRow
              icon={themeMode === "dark" ? "moon" : themeMode === "light" ? "sun" : "system"}
              label={t("settings.overview.toggleTheme")}
              statText={
                themeMode === "dark"
                  ? t("common.theme.dark")
                  : themeMode === "light"
                    ? t("common.theme.light")
                    : t("common.theme.system")
              }
              onClick={onCycleTheme}
            />
            <OverviewActionRow
              icon="activity"
              label={t("settings.overview.monitorStripConfig")}
              trailingChevron
              onClick={() => store.setSettingsTab("statusbar")}
            />
            <OverviewActionRow
              icon="refresh"
              label={t("settings.overview.syncRestore")}
              statText={syncAhead + syncBehind > 0 ? `↑${syncAhead} ↓${syncBehind}` : t("settings.overview.syncedStat")}
              trailingChevron
              onClick={() => store.setSettingsTab("sync")}
            />
            <OverviewActionRow
              icon="layers"
              label={t("settings.overview.activityWinPolicy")}
              trailingChevron
              onClick={() => store.setSettingsTab("activity_win")}
            />
          </div>

          {hotspotSectionNode}
        </>
      );
    }

    if (store.workspace === "activity") {
      return (
        <>
          <OverviewFoldSection
            title={t("settings.overview.latestTimeline")}
            count={timelineSteps.length || undefined}
            storageKey="dock.act.timeline"
            defaultOpen
          >
            {latestRun ? (
              <OverviewRunTimeline
                headline={latestRun.title}
                tone={
                  latestRun.status === "failed"
                    ? "danger"
                    : latestRun.status === "running"
                      ? "info"
                      : "ok"
                }
                steps={timelineSteps}
                footerLeft={
                  latestRun.status === "running"
                    ? t("settings.overview.runRunning")
                    : latestRun.status === "failed"
                      ? t("settings.overview.runFailed")
                      : t("settings.overview.runDone")
                }
                footerRight={formatStepDuration(latestRun.duration_ms)}
                onSelectRun={() => store.setActivityTab(latestRun.status === "running" ? "running" : "history")}
              />
            ) : (
              <OverviewActionRow
                icon="activity"
                label={t("settings.overview.noRunsYet")}
                statText={t("settings.overview.viewHistory")}
                onClick={() => store.setActivityTab("history")}
              />
            )}
          </OverviewFoldSection>

          <div className="right-ops-action-list">
            <OverviewActionRow
              icon="play"
              label={t("settings.overview.runningTasks")}
              statText={t("settings.overview.itemCount", { count: runningRuns.length })}
              trailingChevron
              onClick={() => store.setActivityTab("running")}
            />
            <OverviewActionRow
              icon="logs"
              label={t("settings.overview.historyRollback")}
              trailingChevron
              onClick={() => store.setActivityTab("history")}
            />
            <OverviewActionRow
              icon="shield"
              label={t("settings.overview.approvalQueue")}
              statText={t("settings.overview.pendingApprovalStat", { count: store.approvals.length })}
              trailingChevron
              onClick={() => store.setActivityTab("agent")}
            />
          </div>

          {hotspotSectionNode}
        </>
      );
    }

    return (
      <>
        <div className="right-ops-action-list">
          <OverviewActionRow
            icon="code"
            label={t("settings.overview.reviewChanges")}
            diffAdded={dirtyChanges > 0 ? dirtyChanges : undefined}
            diffRemoved={behindCommits > 0 ? behindCommits : undefined}
            statText={
              dirtyChanges === 0 && behindCommits === 0
                ? t("settings.overview.cleanReposStat", { count: activeProjects.length })
                : undefined
            }
            onClick={() => {
              if (firstDirtyProj) {
                openGitWindow(firstDirtyProj);
              } else {
                store.navigate({ workspace: "projects", projectsTab: "local" });
              }
            }}
            onPopout={firstDirtyProj ? () => openGitWindow(firstDirtyProj) : undefined}
            popoutLabel={t("settings.overview.popoutGit")}
          />
          <OverviewActionRow
            icon="runtime"
            label={t("settings.overview.runningServicesPorts")}
            statText={t("settings.overview.runningServicesPortsStat", {
              services: runningServicesCount,
              ports: listeningPortsCount,
            })}
            trailingChevron
            onClick={() => store.navigate({ workspace: "machine", machineTab: "resources" })}
            onPopout={() => void berthApi.openPortsWindow().catch(onErr)}
            popoutLabel={t("settings.overview.popoutPorts")}
          />
          <OverviewActionRow
            icon="server"
            label={t("settings.overview.remoteHostsProbes")}
            statText={
              hosts.length > 0
                ? t("settings.overview.hostsOnlineStat", { online: onlineHostsCount, total: hosts.length })
                : t("settings.overview.notConfigured")
            }
            trailingChevron
            onClick={() => store.navigate({ workspace: "hosts", hostsTab: "vault" })}
            onPopout={
              focusHost
                ? () => void berthApi.openSSHHostWindow(focusHost.id, focusHost.name, "overview").catch(onErr)
                : undefined
            }
          />
          <OverviewActionRow
            icon="storage"
            label={t("settings.overview.safeReclaimSpace")}
            statText={
              reclaimableBytes > 0
                ? formatBytes(reclaimableBytes)
                : totalArtifactBytes > 0
                  ? formatBytes(totalArtifactBytes)
                  : t("settings.overview.healthyStat")
            }
            trailingChevron
            onClick={() => store.navigate({ workspace: "space", spaceTab: "recycle" })}
            onPopout={() => void berthApi.openSpaceWindow("recycle").catch(onErr)}
            popoutLabel={t("settings.overview.popoutSpaceShort")}
          />
        </div>

        {latestRun ? (
          <OverviewFoldSection
            title={t("settings.overview.latestTimeline")}
            count={timelineSteps.length || undefined}
            storageKey="dock.overview.timeline"
            defaultOpen
          >
            <OverviewRunTimeline
              headline={latestRun.title}
              tone={
                latestRun.status === "failed"
                  ? "danger"
                  : latestRun.status === "running"
                    ? "info"
                    : "ok"
              }
              steps={timelineSteps}
              footerLeft={
                latestRun.status === "running"
                  ? t("settings.overview.runRunning")
                  : latestRun.status === "failed"
                    ? t("settings.overview.runFailed")
                    : t("settings.overview.runDone")
              }
              footerRight={formatStepDuration(latestRun.duration_ms)}
              onSelectRun={() =>
                store.navigate({
                  workspace: "activity",
                  activityTab: latestRun.status === "running" ? "running" : "history",
                })
              }
            />
          </OverviewFoldSection>
        ) : null}

        {hotspotSectionNode}
      </>
    );
  };

  return (
    <OverviewCard
      mode={overview.mode}
      title={t("settings.nav.overview")}
      pinned={overview.pinned}
      onTogglePin={overview.togglePin}
      onClose={overview.closeCard}
      menuItems={menuItems}
    >
      {renderWorkspaceOverviewBody()}
    </OverviewCard>
  );
}
