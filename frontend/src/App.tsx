import { TextField } from "./ui/controls";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  berthApi,
  classifyError,
  detectClientPlatform,
  onDesktopEvent,
  type StructuredUIError,
} from "./api/client";
import type { AppUpdate, Appearance } from "./api/types";
import {
  buildUnifiedRecycleItems,
  formatBytes,
  RECYCLE_GROUP_LABELS,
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

type CommandGroup = "快捷动作" | "服务与端口" | "项目" | "远程主机" | "插件" | "页面导航";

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

const SPACE_CATEGORY_LABELS: Record<string, string> = {
  ...RECYCLE_GROUP_LABELS,
  all: "全部可回收项",
  safe: "安全可回收项",
  "project-data": "项目数据与构建目录",
  applications: "应用与工具链",
  personal: "个人与用户数据",
  system: "系统目录",
  trash: "回收站",
};

export function App() {
  const store = useBerthStore();
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
  });
  const [appUpdate, setAppUpdate] = useState<AppUpdate | null>(null);
  const [confirmUpdate, setConfirmUpdate] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void berthApi.checkAppUpdate().then(setAppUpdate).catch(() => undefined);
    }, 1500);
    return () => window.clearTimeout(timer);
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
        err.message = `外观设置未保存 · ${err.message}`;
        setAppearanceError(err);
      });
  }, []);

  const changeWallpaper = async (file: File | null) => {
    try {
      if (file && file.size > 16 * 1024 * 1024) throw new Error("背景图片不能超过 16 MiB");
      const encoded = file
        ? await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
            reader.onerror = () => reject(new Error("无法读取背景图片"));
            reader.readAsDataURL(file);
          })
        : "";
      const wallpaper = await berthApi.setWallpaper(encoded);
      changeAppearance({ wallpaper }, false);
      setAppearanceError(null);
      store.showToast(wallpaper ? "已更换背景" : "已移除背景");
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
        title: "导入或克隆项目",
        subtitle: "扫描本机目录 / 克隆远端仓库 / 扫描根目录",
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
        title: "添加远程主机",
        subtitle: "支持一键解析 ssh 命令或导入密钥",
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
        title: "新建定时备份策略",
        subtitle: "异机硬链快照或本机增量归档",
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
        title: SPACE_CATEGORY_LABELS.cache ?? "缓存",
        subtitle: "勾选清理至系统回收站",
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
          title: mode === "clone" ? "克隆远端仓库" : mode === "roots" ? "管理扫描根目录" : "导入或克隆项目",
          subtitle: "扫描本机目录 / 克隆远端仓库 / 扫描根目录",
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
          title: req.title || "添加远程主机",
          subtitle: "支持一键解析 ssh 命令或导入密钥",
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
          title: req.title || "导入 SSH Config 主机",
          subtitle: "从 ~/.ssh/config 勾选并批量收编",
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
          title: req.title || "SSH 密钥与端口隧道",
          subtitle: "受管私钥生成、公钥分发与常驻转发隧道",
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
          title: req.title || "多机批量运维配方",
          subtitle: "跨多台远程主机执行声明式运维配方",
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
          ? "零停机跨机热迁移"
          : req.entityType === "ssh-backup-snaps"
            ? "快照列表与流式恢复"
            : "新建定时备份策略");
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
              ? "五步预检、增量同步与切流验证"
              : "异机拉取式硬链快照与恢复向导",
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
          title: req.title || "自定义目录无损迁移",
          subtitle: "复制校验、原路径建立联接并登记 Journal",
          icon: "folder",
          extra: req.extra,
        },
        opts,
      );
      return;
    }

    if (req.entityType === "space-category") {
      const catKey = req.entityId || "cache";
      const catTitle =
        req.title ||
        SPACE_CATEGORY_LABELS[catKey] ||
        RECYCLE_GROUP_LABELS[catKey as RecycleGroupKey] ||
        catKey;
      workbench.openTarget(
        {
          id: `space-category:${catKey}`,
          contextKey: "space",
          workspace: "space",
          kind: "space-category",
          entityId: catKey,
          title: catTitle,
          subtitle: req.extra?.mount ? `卷 ${req.extra.mount} · 安全移入回收站` : "安全勾选并移入系统回收站",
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
          ["local", "本地项目", store.fleet?.projects.filter((p) => !p.archived).length],
          ["remote", "远端仓库", store.githubRepos.length || undefined],
          ["starred", "星标", store.starredRepos.length || undefined],
        ],
        store.projectsTab,
        store.setProjectsTab,
      ),
      machine: mk<MachineSubTab>(
        "machine",
        [
          ["resources", "资源"],
          ["gate", "进程与门禁", (store.runtime?.unregistered.length ?? 0) || undefined],
          ["ports", "端口"],
          ["docker", "Docker 引擎"],
        ],
        store.machineTab,
        store.setMachineTab,
      ),
      hosts: mk<HostsSubTab>(
        "hosts",
        [
          ["vault", "主机库", store.sshHosts?.length || undefined],
          [
            "workbench",
            "终端工作台",
            store.terminalUnreadCount > 0
              ? `● ${store.workbenchHostIds.length || 1}`
              : store.workbenchHostIds.length || undefined,
          ],
          ["monitor", "监控墙"],
          ["sftp", "双栏 SFTP"],
          ["backup", "备份与迁移"],
        ],
        store.hostsTab,
        store.setHostsTab,
      ),
      space: mk<SpaceSubTab>(
        "space",
        [
          ["volumes", "卷"],
          ["recycle", "回收", reclaimableBytes > 0 ? formatBytes(reclaimableBytes) : undefined],
        ],
        store.spaceTab,
        store.setSpaceTab,
      ),
      env: mk<EnvSubTab>(
        "env",
        [
          ["toolchains", "工具链"],
          ["rules", "环境规则", (store.sync?.diagnostics.length ?? 0) || undefined],
          ["path", "PATH 与变量"],
          ["agent", "Agent"],
        ],
        store.envTab,
        store.setEnvTab,
      ),
      plugins: mk<PluginsSubTab>(
        "plugins",
        [
          ["discover", "发现"],
          ["installed", "已安装"],
          ["openers", "打开方式"],
        ],
        store.pluginsTab,
        store.setPluginsTab,
      ),
      settings: mk<SettingsSubTab>(
        "settings",
        [
          ["appearance", "外观"],
          ["statusbar", "设备监视条"],
          ["activity_win", "活动与窗口"],
          ["sync", "同步与恢复", (store.summary?.sync_behind ?? 0) || undefined],
          ["accounts", "账号"],
          ["startup", "启动"],
        ],
        store.settingsTab,
        store.setSettingsTab,
      ),
      activity: mk<ActivitySubTab>(
        "activity",
        [
          ["running", "运行中", store.runs.filter((r) => r.status === "running").length || undefined],
          ["history", "历史与回滚"],
          ["agent", "Agent 活动"],
        ],
        store.activityTab,
        store.setActivityTab,
      ),
    };
  }, [store, reclaimableBytes]);

  const activeSubItems = subItemsByWorkspace[store.workspace] ?? [];

  const breadcrumb = useMemo<TitleBreadcrumb>(() => {
    const hints: Record<typeof store.workspace, string> = {
      overview: "待处理汇总与运行中项目",
      projects: "服务、Git、动作、发版、归档与远端仓库",
      machine: "本机实时资源、进程门禁、端口与容器",
      hosts: "免装面板远程监控、常驻 SSH 连接池与运维配方",
      space: "磁盘归类分布、目录放置无损迁移与空间回收",
      env: "运行时工具链、5 层 TOML 规则、PATH 与外部 Agent 接入",
      plugins: "第一方内嵌组件、外部工具与默认打开方式",
      settings: "界面外观、设备监视条拖拽编排、窗口策略与账号授权",
      activity: "长任务实时进度、待确认审批与 Journal 逆序回滚",
    };
    const titles: Record<typeof store.workspace, string> = {
      overview: "概览",
      projects: "项目",
      machine: "本机",
      hosts: "远程主机",
      space: "空间",
      env: "开发环境",
      plugins: "插件",
      settings: "设置",
      activity: "活动",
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
  }, [store.workspace, activeSubItems]);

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
        group: "快捷动作",
        badge: themeMode === "dark" ? "当前" : "外观",
        tone: themeMode === "dark" ? "ok" : "neutral",
        title: "切换深色主题",
        subtitle: "立即应用深色桌面材质并同步原生标题栏",
        keywords: "dark dk shense theme appearance 外观 暗色",
        actionHint: "执行",
        action: () => {
          setThemeMode("dark");
          store.showToast("已切换深色主题");
        },
      },
      {
        id: "act:theme:light",
        group: "快捷动作",
        badge: themeMode === "light" ? "当前" : "外观",
        tone: themeMode === "light" ? "ok" : "neutral",
        title: "切换浅色主题",
        subtitle: "立即应用浅色三层材质并同步原生标题栏",
        keywords: "light lt qianse theme appearance 外观 明亮",
        actionHint: "执行",
        action: () => {
          setThemeMode("light");
          store.showToast("已切换浅色主题");
        },
      },
      {
        id: "act:theme:system",
        group: "快捷动作",
        badge: themeMode === "system" ? "当前" : "外观",
        tone: themeMode === "system" ? "ok" : "neutral",
        title: "外观跟随系统主题",
        subtitle: "随操作系统明暗模式自动切换",
        keywords: "system auto theme appearance 跟随系统",
        actionHint: "执行",
        action: () => {
          setThemeMode("system");
          store.showToast("主题已设为跟随系统");
        },
      },
      {
        id: "act:compact-rows",
        group: "快捷动作",
        badge: appearance.compact_rows ? "已开启" : "排版",
        tone: appearance.compact_rows ? "ok" : "neutral",
        title: appearance.compact_rows ? "关闭紧凑表格行距" : "开启紧凑表格行距",
        subtitle: appearance.compact_rows ? "恢复标准 29px 行高" : "切换至 25px 高密度列表行高",
        keywords: "compact rows density table 紧凑 行距 表格",
        actionHint: "切换",
        action: () => {
          const next = !appearanceRef.current.compact_rows;
          changeAppearance({ compact_rows: next });
          store.showToast(next ? "已开启紧凑表格行距" : "已恢复标准表格行距");
        },
      },
      {
        id: "act:toggle-rail",
        group: "快捷动作",
        badge: "布局",
        tone: "neutral",
        title: effectiveRailCollapsed ? "展开左侧导航栏" : "折叠左侧导航栏",
        subtitle: "切换工作区侧边栏展开与窄栏模式",
        keywords: "sidebar rail collapse expand nav 折叠 展开 侧边栏",
        shortcut: `${modPrefix}B`,
        actionHint: "切换",
        action: () => handleToggleSidebar(),
      },
    ];

    if (rightPaneAllowed) {
      items.push({
        id: "act:toggle-right-dock",
        group: "快捷动作",
        badge: workbench.isOpen ? "已打开" : "操作区",
        tone: workbench.isOpen ? "ok" : "info",
        title: workbench.isOpen ? "关闭右侧操作面板" : "打开右侧操作面板",
        subtitle: "切换当前主视图关联的右侧上下文具体操作区",
        keywords: "right workbench pane inspector 右侧 操作面板 具体操作区",
        shortcut: `${modPrefix}\\`,
        actionHint: "切换",
        action: () => handleToggleRightPane(),
      });
    }

    items.push(
      {
        id: "act:toggle-overview-card",
        group: "快捷动作",
        badge: overviewCard.isOpen ? "已展开" : "概览",
        tone: overviewCard.isOpen ? "ok" : "neutral",
        title: overviewCard.isOpen ? "收起概览卡片" : "展开概览卡片",
        subtitle: "切换主内容区右上角第 3 列圆角概览窄卡",
        keywords: "overview card dock toggle 概览 卡片 展开 收起",
        shortcut: `${modPrefix}⇧\\`,
        actionHint: "切换",
        action: () => overviewCard.toggleCard(),
      },
      {
        id: "act:task-manager",
        group: "快捷动作",
        badge: "窗口",
        tone: "info",
        title: "打开独立小窗任务管理器",
        subtitle: "独立工具窗口查看实时进程、CPU 与内存占用",
        keywords: "task manager process monitor window 任务管理器 进程 小窗",
        actionHint: "打开",
        action: () => {
          void berthApi
            .openToolWindow("task-manager", "/?view=task-manager", "迷你任务管理器", 761, 561, true)
            .catch((e) => store.setError(classifyError(e)));
        },
      },
      {
        id: "act:win:space",
        group: "快捷动作",
        badge: "窗口",
        tone: "info",
        title: "打开空间与回收独立窗",
        subtitle: "独立窗口分析磁盘归类、无损迁移与缓存回收",
        keywords: "space storage recycle standalone window 空间 独立窗口",
        actionHint: "打开",
        action: () => void berthApi.openSpaceWindow(store.spaceTab).catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:win:ssh-backup",
        group: "快捷动作",
        badge: "窗口",
        tone: "info",
        title: "打开远程备份与迁移独立窗",
        subtitle: "独立窗口管理异机硬链快照与零停机热迁移",
        keywords: "ssh backup migrate standalone window 备份 迁移 独立窗口",
        actionHint: "打开",
        action: () => void berthApi.openSSHBackupWindow().catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:win:ssh-network",
        group: "快捷动作",
        badge: "窗口",
        tone: "info",
        title: "打开密钥与端口隧道独立窗",
        subtitle: "独立窗口管理 SSH 密钥库与常驻端口转发隧道",
        keywords: "ssh keychain tunnel standalone window 密钥 隧道 独立窗口",
        actionHint: "打开",
        action: () => void berthApi.openSSHNetworkWindow().catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:win:ports",
        group: "快捷动作",
        badge: "窗口",
        tone: "info",
        title: "打开本机监听端口独立窗",
        subtitle: "独立窗口盯盘本机活跃端口、归属与冲突",
        keywords: "ports listen standalone window 端口 独立窗口",
        actionHint: "打开",
        action: () => void berthApi.openPortsWindow().catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:win:docker",
        group: "快捷动作",
        badge: "窗口",
        tone: "info",
        title: "打开本机 Docker 独立窗",
        subtitle: "独立窗口管理本机容器启停与实时日志",
        keywords: "docker container standalone window 容器 独立窗口",
        actionHint: "打开",
        action: () => void berthApi.openDockerWindow().catch((e) => store.setError(classifyError(e))),
      },
      {
        id: "act:refresh-runtime",
        group: "快捷动作",
        badge: "采样",
        tone: "info",
        title: "刷新本机进程与运行时快照",
        subtitle: "强制重新采集受管服务、未登记进程与监听端口",
        keywords: "refresh reload runtime process port snapshot 刷新 运行时",
        actionHint: "执行",
        action: () => {
          void Promise.all([store.refreshRuntime(true), store.refreshHeader()])
            .then(() => store.showToast("已刷新本机运行时快照"))
            .catch((e) => store.setError(classifyError(e)));
        },
      },
      {
        id: "act:scan-recycle",
        group: "快捷动作",
        badge: reclaimableBytes > 0 ? formatBytes(reclaimableBytes) : "空间",
        tone: "info",
        title: "扫描并前往可安全回收缓存",
        subtitle:
          reclaimableBytes > 0
            ? `当前可安全回收 ${formatBytes(reclaimableBytes)} · 立即刷新空间分析并前往回收页`
            : "扫描包管理器缓存、陈旧构建产物与悬空 Docker 资源",
        keywords: "recycle clean cache storage space 回收 清理 缓存 扫描",
        actionHint: "执行",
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
          group: "服务与端口",
          badge: `:${svc.port}`,
          tone: "ok",
          title: `打开本地端口 :${svc.port} · ${svc.project_name} · ${svc.name}`,
          subtitle: `http://localhost:${svc.port} · PID ${svc.pid}`,
          keywords: `port localhost open url :${svc.port} ${svc.port} ${svc.project_name} ${svc.name}`,
          actionHint: "打开",
          action: () => void berthApi.openLocalURL(svc.port!).catch((e) => store.setError(classifyError(e))),
        });
      }
      items.push({
        id: `svc-stop:${svc.project_id}:${svc.name}`,
        group: "服务与端口",
        badge: "停止",
        tone: "danger",
        title: `停止服务 ${svc.project_name} · ${svc.name}`,
        subtitle: svc.port ? `监听 :${svc.port} · ${svc.command}` : svc.command,
        keywords: `stop kill service ${svc.project_name} ${svc.name} ${svc.port ?? ""}`,
        actionHint: "停止",
        action: () => {
          void store.controlServices("stop", svc.project_id, svc.name).then((ok) => {
            if (ok) store.showToast(`已停止 ${svc.project_name} · ${svc.name}`);
          });
        },
      });
    }

    for (const u of (store.runtime?.unregistered ?? []).filter((item) => item.ports.length > 0).slice(0, 6)) {
      const port = u.ports[0];
      items.push({
        id: `unreg-port:${u.identity.pid}:${port}`,
        group: "服务与端口",
        badge: `:${port}`,
        tone: "warn",
        title: `打开未登记端口 :${port} · ${u.short_label}`,
        subtitle: `${u.project_name ? `${u.project_name} · ` : ""}PID ${u.identity.pid}`,
        keywords: `port unregistered wild :${port} ${port} ${u.short_label} ${u.project_name ?? ""}`,
        actionHint: "打开",
        action: () => void berthApi.openLocalURL(port).catch((e) => store.setError(classifyError(e))),
      });
    }

    for (const p of store.fleet?.projects ?? []) {
      items.push({
        id: `proj:${p.id}`,
        group: "项目",
        badge: p.running_count > 0 ? `${p.running_count} 运行中` : p.git.branch || p.kind,
        tone: p.running_count > 0 ? "ok" : "neutral",
        title: p.name,
        subtitle: p.local_path,
        keywords: `project ${p.name} ${p.git.branch} ${p.kind} ${p.local_path}`,
        actionHint: "前往",
        action: () => store.navigate({ workspace: "projects", projectsTab: "local", openProjectId: p.id }),
      });
      items.push({
        id: `proj-dir:${p.id}`,
        group: "项目",
        badge: "目录",
        tone: "neutral",
        title: `打开项目目录 · ${p.name}`,
        subtitle: p.local_path,
        keywords: `open folder dir explorer finder ${p.name} ${p.local_path}`,
        actionHint: "打开",
        action: () => void berthApi.openDirectory(p.local_path).catch((e) => store.setError(classifyError(e))),
      });
      items.push({
        id: `proj-svc:${p.id}`,
        group: "项目",
        badge: p.running_count > 0 ? "停止" : "启动",
        tone: p.running_count > 0 ? "neutral" : "ok",
        title: p.running_count > 0 ? `停止项目服务 · ${p.name}` : `启动项目服务 · ${p.name}`,
        subtitle: p.running_count > 0 ? `当前 ${p.running_count} 个受管服务运行中` : `启动 ${p.name} 配置的默认服务`,
        keywords: `${p.running_count > 0 ? "stop" : "start"} project service ${p.name}`,
        actionHint: p.running_count > 0 ? "停止" : "启动",
        action: () => {
          const intent = p.running_count > 0 ? "stop" : "start";
          void store.controlServices(intent, p.id).then((ok) => {
            if (ok) store.showToast(intent === "stop" ? `已停止 ${p.name}` : `已启动 ${p.name}`);
          });
        },
      });
    }

    for (const h of store.sshHosts ?? []) {
      items.push({
        id: `host-term:${h.id}`,
        group: "远程主机",
        badge: "SSH 终端",
        tone: h.env_tag === "prod" ? "info" : "ok",
        title: `打开 SSH 终端：${h.name}`,
        subtitle: `${h.user}@${h.host}:${h.port}${h.note ? ` · ${h.note}` : ""}`,
        keywords: `ssh terminal connect host ${h.name} ${h.host} ${h.user} ${h.port} ${h.env_tag ?? ""}`,
        actionHint: "终端",
        action: () => void berthApi.openSSHHostTerminal(h.id).catch((e) => store.setError(classifyError(e))),
      });
      items.push({
        id: `host-test:${h.id}`,
        group: "远程主机",
        badge: `${h.host}`,
        tone: "info",
        title: `前往远程主机并测连 · ${h.name}`,
        subtitle: `检测 ${h.user}@${h.host}:${h.port} 连通性与延迟`,
        keywords: `ssh test ping probe host ${h.name} ${h.host} ${h.user}`,
        actionHint: "测连",
        action: () => {
          store.navigate({ workspace: "hosts", openHostId: h.id });
          void berthApi
            .testSSHHost(h.id)
            .then((res) => {
              if (res.reachable) {
                store.showToast(`${h.name} 连通（${res.latency_ms} ms）`);
              } else {
                store.setError({ kind: "network", message: `${h.name} 连接失败${res.detail ? `：${res.detail}` : ""}` });
              }
            })
            .catch((e) => store.setError(classifyError(e)));
        },
      });
    }

    for (const bp of store.builtinPlugins ?? []) {
      items.push({
        id: `plugin:${bp.id}`,
        group: "插件",
        badge: bp.enabled ? "已启用" : "内置",
        tone: bp.enabled ? "ok" : "neutral",
        title: bp.name,
        subtitle: bp.description,
        keywords: `plugin builtin ${bp.id} ${bp.name}`,
        actionHint: "前往",
        action: () => store.navigate({ workspace: "plugins", pluginsTab: "installed", pluginId: bp.id }),
      });
    }

    for (const ep of store.extPlugins?.plugins ?? []) {
      items.push({
        id: `plugin:${ep.id}`,
        group: "插件",
        badge: ep.installed ? (ep.enabled ? "已启用" : "已安装") : "可安装",
        tone: ep.installed && ep.enabled ? "ok" : "neutral",
        title: ep.name,
        subtitle: ep.summary,
        keywords: `plugin ${ep.id} ${ep.name} ${ep.category} ${ep.publisher}`,
        actionHint: "前往",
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
        badge: "概览",
        title: "概览 · 待处理与运行摘要",
        subtitle: "合并待处理卡片与运行项目",
        keywords: "overview home gailan",
        shortcut: `${modPrefix}1`,
        action: () => store.navigate({ workspace: "overview" }),
      },
      {
        id: "ws:projects",
        badge: "工作",
        title: "项目 · 服务、Git、发版与远端仓库",
        subtitle: "本地项目、GitHub 仓库与星标",
        keywords: "projects fleet git xiangmu",
        shortcut: `${modPrefix}2`,
        action: () => store.navigate({ workspace: "projects", projectsTab: "local" }),
      },
      {
        id: "ws:machine",
        badge: "设备",
        title: "本机 · 资源、门禁、端口与 Docker",
        subtitle: "实时资源与开发进程诊断",
        keywords: "machine runtime cpu mem benji",
        shortcut: `${modPrefix}3`,
        action: () => store.navigate({ workspace: "machine", machineTab: "resources" }),
      },
      {
        id: "ws:hosts",
        badge: "设备",
        title: "远程主机 · 免装面板与常驻连接池",
        subtitle: "SSH 主机监控与运维配方",
        keywords: "hosts ssh remote server yuancheng",
        shortcut: `${modPrefix}4`,
        action: () => store.navigate({ workspace: "hosts" }),
      },
      {
        id: "sub:hosts:backup",
        badge: "主机",
        title: "远程主机 · 定时增量备份与零停机迁移",
        subtitle: "异机拉取式硬链快照、本机增量归档与五合一站点热迁移",
        keywords: "backup migrate snapshot rsync sftp 备份 迁移 快照 换机",
        action: () => store.navigate({ workspace: "hosts", hostsTab: "backup" }),
      },
      {
        id: "ws:space",
        badge: "维护",
        title: "空间 · 卷容量归类与五合一回收",
        subtitle: "磁盘归类、目录迁移与空间回收",
        keywords: "space storage disk volume kongjian",
        shortcut: `${modPrefix}5`,
        action: () => store.navigate({ workspace: "space", spaceTab: "volumes" }),
      },
      {
        id: "ws:env",
        badge: "维护",
        title: "开发环境 · 工具链、5 层规则与 Agent",
        subtitle: "mise 工具链、TOML 规则与技能注入",
        keywords: "env toolchain mise rules path agent kaifa",
        shortcut: `${modPrefix}6`,
        action: () => store.navigate({ workspace: "env", envTab: "toolchains" }),
      },
      {
        id: "ws:plugins",
        badge: "扩展",
        title: "插件 · 发现、已安装与打开方式",
        subtitle: "内置组件、扩展工具与默认打开方式",
        keywords: "plugins openers chajian",
        shortcut: `${modPrefix}7`,
        action: () => store.navigate({ workspace: "plugins", pluginsTab: "discover" }),
      },
      {
        id: "ws:settings",
        badge: "设置",
        title: "设置 · 外观、设备监视条与账号",
        subtitle: "主题、监视条编排、窗口策略与启动项",
        keywords: "settings preferences shezhi",
        shortcut: `${modPrefix}8`,
        action: () => store.navigate({ workspace: "settings", settingsTab: "appearance" }),
      },
      {
        id: "ws:activity",
        badge: "活动",
        title: "活动 · 长任务进度、审批与回滚",
        subtitle: "运行中任务、Agent 审批与 Journal 历史",
        keywords: "activity runs journal rollback huodong",
        shortcut: `${modPrefix}9`,
        action: () => store.navigate({ workspace: "activity", activityTab: "running" }),
      },
      {
        id: "sub:machine:gate",
        badge: "本机",
        title: "本机 · 进程与门禁",
        subtitle: "收编未登记进程与处理门禁拦截",
        keywords: "gate process wild menjin jincheng",
        action: () => store.navigate({ workspace: "machine", machineTab: "gate" }),
      },
      {
        id: "sub:machine:ports",
        badge: "本机",
        title: "本机 · 监听端口",
        subtitle: "查看全部监听端口、冲突与归属",
        keywords: "ports listen duankou",
        action: () => store.navigate({ workspace: "machine", machineTab: "ports" }),
      },
      {
        id: "sub:machine:docker",
        badge: "本机",
        title: "本机 · Docker 引擎",
        subtitle: "管理运行中容器与实时日志",
        keywords: "docker container rongqi",
        action: () => store.navigate({ workspace: "machine", machineTab: "docker" }),
      },
      {
        id: "sub:settings:statusbar",
        badge: "设置",
        title: "设置 · 设备监视条拖拽编排",
        subtitle: "编排 12 项任务栏与桌面悬浮指标",
        keywords: "statusbar monitor strip tray jianshi",
        action: () => store.navigate({ workspace: "settings", settingsTab: "statusbar" }),
      },
      {
        id: "sub:activity:history",
        badge: "活动",
        title: "活动 · 历史与逆序回滚",
        subtitle: "查看操作 Journal 并一键逆序回滚",
        keywords: "history rollback journal undo lishi huigun",
        action: () => store.navigate({ workspace: "activity", activityTab: "history" }),
      },
    ];

    for (const nav of navEntries) {
      items.push({
        id: nav.id,
        group: "页面导航",
        badge: nav.badge,
        tone: "info",
        title: nav.title,
        subtitle: nav.subtitle,
        keywords: nav.keywords,
        shortcut: nav.shortcut,
        actionHint: "前往",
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
  ]);

  const spotlightItems = useMemo<SpotlightItem[]>(() => {
    const q = paletteQuery.trim();
    if (!q) {
      const quick = allSpotlightItems.filter((it) => it.group === "快捷动作").slice(0, 6);
      const svcs = allSpotlightItems.filter((it) => it.group === "服务与端口").slice(0, 4);
      const hosts = allSpotlightItems.filter((it) => it.group === "远程主机" && it.id.startsWith("host-term:")).slice(0, 3);
      const projs = allSpotlightItems.filter((it) => it.group === "项目" && it.id.startsWith("proj:")).slice(0, 3);
      const navs = allSpotlightItems.filter((it) => it.group === "页面导航" && it.shortcut).slice(0, 9);
      return [...quick, ...svcs, ...hosts, ...projs, ...navs];
    }
    return allSpotlightItems
      .map((item) => ({
        item,
        score: scoreFuzzyItem(q, `${item.title} ${item.badge}`, `${item.subtitle} ${item.keywords ?? ""} ${item.group}`),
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
          extraActions={
            appUpdate?.available && appUpdate.latest_version ? (
              <ActionButton size="sm" variant="primary" onClick={() => setConfirmUpdate(true)}>
                更新 v{appUpdate.latest_version}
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
        label="命令面板"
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
              aria-label="搜索命令、动作、端口、项目或远程主机"
              placeholder="输入动作、页面、端口号（如 :5173）、项目或主机…"
              value={paletteQuery}
              onChange={(e) => setPaletteQuery(e.target.value)}
            />
            <kbd className="kbd-hint">Esc</kbd>
          </div>

          <div ref={paletteListRef} className="command-palette-list" role="listbox" aria-label="匹配命令">
            {spotlightItems.length === 0 ? (
              <EmptyState
                summary={`未找到与「${paletteQuery}」匹配的命令或资源`}
                actionLabel={paletteQuery ? "清空搜索" : undefined}
                onAction={paletteQuery ? () => setPaletteQuery("") : undefined}
              />
            ) : (
              spotlightItems.map((it, idx) => {
                const showGroup = idx === 0 || spotlightItems[idx - 1].group !== it.group;
                const isActive = idx === clampedPaletteIndex;
                return (
                  <div key={it.id}>
                    {showGroup ? <div className="command-palette-group">{it.group}</div> : null}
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
                        {isActive ? <span className="command-palette-action">↵ {it.actionHint ?? "执行"}</span> : null}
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
                <kbd className="menu-kbd">↑↓</kbd> 选择
              </span>
              <span className="command-palette-hint-item">
                <kbd className="menu-kbd">↵</kbd> 执行
              </span>
              <span className="command-palette-hint-item">
                <kbd className="menu-kbd">{modPrefix}1–9</kbd> 直达工作区
              </span>
            </div>
            <span className="tabular-nums">{spotlightItems.length} 项</span>
          </div>
        </div>
      </OverlayDialog>

      <ConfirmDialog
        open={confirmUpdate}
        title={`升级到 Berth v${appUpdate?.latest_version ?? ""}`}
        items={appUpdate?.latest_version ? [`当前版本 ${appUpdate.current_version} → 新版本 ${appUpdate.latest_version}`] : []}
        consequence="安装期间将重启 Berth 桌面界面，后台配置不会丢失。"
        confirmLabel="立即下载更新"
        onConfirm={() => {
          setConfirmUpdate(false);
          if (appUpdate?.latest_version) {
            void berthApi.installAppUpdate(appUpdate.latest_version).catch((e) => store.setError(classifyError(e)));
          }
        }}
        onCancel={() => setConfirmUpdate(false)}
      />

      <ConfirmDialog
        open={Boolean(store.pendingStartApproval)}
        title="确认启动命令"
        items={(store.pendingStartApproval?.services ?? []).map(
          (s) =>
            `${s.project_name} · ${s.name}：${s.command}${s.working_dir ? `（目录 ${s.working_dir}）` : ""}${s.approval_scope ? ` · 来源 ${s.approval_scope}` : ""}`,
        )}
        consequence="这些命令首次在本机执行，确认后按命令内容记住，之后不再询问；命令或目录变化后需重新确认。"
        confirmLabel="确认并启动"
        onCancel={store.cancelStartApproval}
        onConfirm={() => {
          const name = store.pendingStartApproval?.services[0]?.project_name ?? "";
          void store.confirmStartApproval().then((ok) => {
            if (ok) store.showToast(`已启动 ${name}`);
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
  const onErr = useCallback((err: unknown) => store.setError(classifyError(err as Error)), [store]);

  const menuItems = useMemo(
    () => [{ label: "恢复随窗口宽度自动收展", onSelect: () => overview.resetToAuto() }],
    [overview],
  );

  const recycleGroupRows = useMemo(() => {
    const safeItems = buildUnifiedRecycleItems(store.storage).filter((i) => i.grade === "safe" && i.bytes > 0);
    const sums = new Map<RecycleGroupKey, number>();
    for (const item of safeItems) {
      sums.set(item.group, (sums.get(item.group) ?? 0) + item.bytes);
    }
    return [...sums.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([group, bytes]) => ({ group, label: RECYCLE_GROUP_LABELS[group], bytes }));
  }, [store.storage]);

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
    { kind: "editor", label: "代码编辑器" },
    { kind: "terminal", label: "系统终端" },
    { kind: "database", label: "数据库客户端" },
    { kind: "ssh", label: "SSH 客户端" },
  ];
  const openerSummaryRows = openerKinds.map(({ kind, label }) => {
    const preferredId = openerDefaults[kind];
    const match =
      openers.find((o) => o.id === preferredId && o.ready) ??
      openers.find((o) => o.kind === kind && o.ready) ??
      null;
    return { kind, label, activeLabel: match?.label ?? "系统默认" };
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
          title: `${conflictCount} 处监听端口发生抢占冲突`,
          stat: "排查",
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
          title: `${store.approvals.length} 项高风险操作等待确认`,
          stat: "待批",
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
          title: `任务失败：${latestRun.title}`,
          stat: "回滚/日志",
          onAction: () => store.navigate({ workspace: "activity", activityTab: "history" }),
        },
      });
    }

    if (hostAlerts.length > 0) {
      const h0 = hostAlerts[0];
      const p0 = store.sshProbes[h0.id];
      const reason =
        p0 && !p0.reachable
          ? "探针离线"
          : p0 && p0.disk_pct >= 85
            ? `磁盘 ${Math.round(p0.disk_pct)}%`
            : `${h0.days_until_expiry} 天到期`;
      candidates.push({
        score: (p0 && !p0.reachable ? 90 : 80) + boost(["hosts", "overview"]),
        item: {
          id: `hot:host:${h0.id}`,
          tone: p0 && !p0.reachable ? "danger" : "warn",
          title: `${h0.name}${hostAlerts.length > 1 ? ` 等 ${hostAlerts.length} 台` : ""} · ${reason}`,
          stat: "诊断",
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
          title: `${count} 项高频缓存或工具链落在机械盘`,
          stat: "迁移",
          onAction: () => {
            if (prob0) {
              openSpacePane("space-placement", prob0.id, "volumes", prob0.label || prob0.id);
            } else {
              openSpacePane("space-relocate", "custom", "volumes", "自定义目录无损迁移");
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
          title: `TOML 配置存在 ${configDiags.length} 处校验异常`,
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
              ? `${target.name} 有未提交或落后远端改动`
              : `${target.name} 等 ${dirtyProjects.length} 仓待提交或拉取`,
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
          title: `${unregCount} 个本机监听进程尚未收编归属`,
          stat: "收编",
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
          title: `可安全清理 ${formatBytes(reclaimableBytes)} 冗余缓存`,
          stat: "回收站",
          onAction: () => openSpacePane("space-category", "safe", "recycle", "安全可回收项"),
        },
      });
    }

    if (syncAhead + syncBehind > 0) {
      candidates.push({
        score: 58 + boost(["settings", "env"]),
        item: {
          id: "hot:sync",
          tone: "info",
          title: "跨设备配置仓库存在待同步变更",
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
          title: "中键点击任意主机可直接弹出独立运维窗",
        });
      } else if (store.workspace === "projects" && activeProjects.length > 0) {
        topTips.push({
          id: "calm:projects",
          tone: "ok",
          title: `${activeProjects.length} 个本地受管仓库工作区均干净`,
        });
      } else if (store.workspace === "space") {
        topTips.push({
          id: "calm:space",
          tone: "ok",
          title: "高频读写均在高速盘，删除一律进回收站",
        });
      } else {
        topTips.push({
          id: "calm:all",
          tone: "ok",
          title: "当前视图无阻塞告警，各项门禁合规",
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
        spec: { tag: "内存", pct: memPct },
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
        spec: { tag: "任务", pct: runningRuns[0].progress_pct },
      });
    }

    realGauges.sort((a, b) => b.weight - a.weight);
    const hottestCapsules = realGauges.slice(0, 2).map((g) => g.spec);
    const meters =
      hottestCapsules.length > 0
        ? [{ label: hottestCapsules.some((c) => (c.pct ?? 0) >= 85) ? "高压" : "负载", capsules: hottestCapsules }]
        : [];

    return (
      <OverviewHotspotSection
        title={candidates.length > 0 ? "当前热点" : "动态提示"}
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
                label={store.projectsTab === "starred" ? "GitHub 星标目录" : "远端仓库目录"}
                statText={`${listCount} 仓 · 本地 ${activeProjects.length}`}
                trailingChevron
                onClick={() => store.setProjectsTab("local")}
              />
              {focusProj ? (
                <OverviewActionRow
                  icon="code"
                  label={`审查 · ${focusProj.name}`}
                  diffAdded={
                    focusProj.git.dirty_count + focusProj.git.untracked_count > 0
                      ? focusProj.git.dirty_count + focusProj.git.untracked_count
                      : undefined
                  }
                  diffRemoved={focusProj.git.behind_count > 0 ? focusProj.git.behind_count : undefined}
                  onClick={() => openGitWindow(focusProj)}
                  onPopout={() => openGitWindow(focusProj)}
                  popoutLabel="在新窗口打开 Git 工作台"
                />
              ) : null}
            </div>

            <OverviewFoldSection
              title="待推送或落后本地仓"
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
                label={`审查 · ${focusProj.name}`}
                diffAdded={
                  focusProj.git.dirty_count + focusProj.git.untracked_count > 0
                    ? focusProj.git.dirty_count + focusProj.git.untracked_count
                    : undefined
                }
                diffRemoved={focusProj.git.behind_count > 0 ? focusProj.git.behind_count : undefined}
                onClick={() => openGitWindow(focusProj)}
                onPopout={() => openGitWindow(focusProj)}
                popoutLabel="在新窗口打开 Git 工作台"
              />
            ) : null}
            {focusProj ? (
              <OverviewActionRow
                icon="database"
                label={`数据库 · ${focusProj.name}`}
                statText="结构与样本"
                onClick={() =>
                  void berthApi
                    .openProjectDBWindow(focusProj.id, focusProj.local_path, focusProj.name)
                    .catch(onErr)
                }
              />
            ) : null}
            <OverviewActionRow
              icon="folder"
              label="导入或克隆项目"
              statText="扫描/Git"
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
            title="待提交与未推送"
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
                label="全部仓库工作区干净"
                statText={`${activeProjects.length} 仓`}
                onClick={() => focusProj && openProjectPane(focusProj.id, "services")}
              />
            )}
          </OverviewFoldSection>

          <OverviewFoldSection
            title="可清理构建产物"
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
              label="迷你任务管理器"
              statText="实时进程"
              onClick={() =>
                void berthApi
                  .openToolWindow("task-manager", "/?view=task-manager", "迷你任务管理器", 761, 561, true)
                  .catch(onErr)
              }
            />
            <OverviewActionRow
              icon="layers"
              label="本机监听端口"
              statText={`${listeningPortsCount} 个${conflictCount > 0 ? ` · ${conflictCount} 冲突` : ""}`}
              trailingChevron
              onClick={() => store.navigate({ workspace: "machine", machineTab: "ports" })}
              onPopout={() => void berthApi.openPortsWindow().catch(onErr)}
              popoutLabel="在新窗口打开本机监听端口"
            />
            <OverviewActionRow
              icon="container"
              label="Docker 容器引擎"
              statText={`${runningContainers.length}/${allContainers.length} 运行`}
              trailingChevron
              onClick={() => store.navigate({ workspace: "machine", machineTab: "docker" })}
              onPopout={() => void berthApi.openDockerWindow().catch(onErr)}
              popoutLabel="在新窗口打开 Docker 容器引擎"
            />
          </div>

          <OverviewFoldSection
            title="未收编与运行中服务"
            count={unregCount + runningServicesList.length}
            storageKey="dock.machine.services"
            defaultOpen
          >
            {unregCount > 0 ? (
              <OverviewActionRow
                icon="shield"
                label="待收编未登记进程"
                statText={`${unregCount} 项`}
                trailingChevron
                onClick={() => store.navigate({ workspace: "machine", machineTab: "gate" })}
              />
            ) : null}
            {runningServicesList.slice(0, 4).map((svc) => (
              <OverviewActionRow
                key={`${svc.project_id}:${svc.name}`}
                icon="play"
                label={`${svc.project_name} · ${svc.name}`}
                statText={svc.port ? `:${svc.port}` : "运行中"}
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
              label="添加远程主机"
              statText="SSH/密钥"
              onClick={() => {
                if (store.hostsTab !== "vault" && store.hostsTab !== "monitor") {
                  store.setHostsTab("vault");
                }
                store.focusRightDock({ entityType: "host-create", entityId: "new", workspace: "hosts", forceOpen: true });
              }}
            />
            <OverviewActionRow
              icon="key"
              label="SSH 密钥与端口隧道"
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
              popoutLabel="在新窗口打开密钥与端口隧道"
            />
            <OverviewActionRow
              icon="transfer"
              label="备份与零停机迁移"
              trailingChevron
              onClick={() => store.setHostsTab("backup")}
              onPopout={() => void berthApi.openSSHBackupWindow(focusHost?.id ?? "").catch(onErr)}
              popoutLabel="在新窗口打开备份与迁移"
            />
          </div>

          <OverviewFoldSection
            title="主机快速打开"
            count={hosts.length}
            storageKey="dock.hosts.quick"
            defaultOpen
          >
            {hosts.slice(0, 6).map((h) => {
              const p = store.sshProbes[h.id];
              const stat = p ? (p.reachable ? `${p.latency_ms}ms` : "离线") : h.host;
              return (
                <OverviewActionRow
                  key={h.id}
                  icon="server"
                  label={h.name}
                  statText={stat}
                  onClick={() => openHostPane(h.id)}
                  onPopout={() => void berthApi.openSSHHostWindow(h.id, h.name, "overview").catch(onErr)}
                  popoutLabel={`在新窗口打开 ${h.name}`}
                />
              );
            })}
            {hosts.length > 0 && store.hostsTab !== "sftp" ? (
              <OverviewActionRow
                icon="folder"
                label="打开双栏 SFTP"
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
              label="自定义目录无损迁移"
              statText="联接迁移"
              onClick={() => openSpacePane("space-relocate", "custom", "volumes", "自定义目录无损迁移")}
            />
            <OverviewActionRow
              icon="trash"
              label="安全回收探索"
              statText={reclaimableBytes > 0 ? formatBytes(reclaimableBytes) : "已扫描"}
              onClick={() => openSpacePane("space-category", "safe", "recycle", "安全可回收项")}
              onPopout={() => void berthApi.openSpaceWindow("recycle").catch(onErr)}
              popoutLabel="在新窗口打开空间与回收探索"
            />
          </div>

          <OverviewFoldSection
            title="可安全回收分类"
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
              label="工具链运行时"
              statText={`${installedToolchainsCount}/${toolchains.length} 就绪`}
              trailingChevron
              onClick={() => store.setEnvTab("toolchains")}
            />
            <OverviewActionRow
              icon="layers"
              label="5 层 TOML 规则"
              statText={`${explainedCount} 条 · ${overriddenRules.length} 覆盖`}
              trailingChevron
              onClick={() => store.setEnvTab("rules")}
            />
            <OverviewActionRow
              icon="terminal"
              label="PATH 与环境变量"
              trailingChevron
              onClick={() => store.setEnvTab("path")}
            />
            <OverviewActionRow
              icon="code"
              label="外部 Agent 与技能"
              statText={`${installedAgents.length} 已检测`}
              trailingChevron
              onClick={() => store.setEnvTab("agent")}
            />
          </div>

          <OverviewFoldSection
            title="配置诊断与未注入技能"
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
            {uninjectedSkills.slice(0, 3).map((t) => (
              <OverviewActionRow
                key={t.id}
                icon="puzzle"
                label={`${t.label} 技能未注入`}
                statText={t.state}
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
              label="发现与插件市场"
              statText={`${extList.length} 款`}
              trailingChevron
              onClick={() => store.setPluginsTab("discover")}
            />
            <OverviewActionRow
              icon="puzzle"
              label="已安装与启用"
              statText={`${installedPluginsCount} 启用`}
              trailingChevron
              onClick={() => store.setPluginsTab("installed")}
            />
            <OverviewActionRow
              icon="external"
              label="默认打开方式速览"
              statText={`${readyOpenersCount} 就绪`}
              trailingChevron
              onClick={() => store.setPluginsTab("openers")}
            />
          </div>

          <OverviewFoldSection
            title="当前默认打开方式"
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
              label="切换界面明暗主题"
              statText={themeMode === "dark" ? "深色" : themeMode === "light" ? "浅色" : "跟随系统"}
              onClick={onCycleTheme}
            />
            <OverviewActionRow
              icon="activity"
              label="设备监视条编排"
              trailingChevron
              onClick={() => store.setSettingsTab("statusbar")}
            />
            <OverviewActionRow
              icon="refresh"
              label="跨设备同步与恢复"
              statText={syncAhead + syncBehind > 0 ? `↑${syncAhead} ↓${syncBehind}` : "已同步"}
              trailingChevron
              onClick={() => store.setSettingsTab("sync")}
            />
            <OverviewActionRow
              icon="layers"
              label="活动与窗口策略"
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
            title="最新任务步骤"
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
                    ? "执行中"
                    : latestRun.status === "failed"
                      ? "执行失败"
                      : "已完成"
                }
                footerRight={formatStepDuration(latestRun.duration_ms)}
                onSelectRun={() => store.setActivityTab(latestRun.status === "running" ? "running" : "history")}
              />
            ) : (
              <OverviewActionRow
                icon="activity"
                label="暂无后台任务记录"
                statText="查看历史"
                onClick={() => store.setActivityTab("history")}
              />
            )}
          </OverviewFoldSection>

          <div className="right-ops-action-list">
            <OverviewActionRow
              icon="play"
              label="运行中任务"
              statText={`${runningRuns.length} 项`}
              trailingChevron
              onClick={() => store.setActivityTab("running")}
            />
            <OverviewActionRow
              icon="logs"
              label="历史与 Journal 回滚"
              trailingChevron
              onClick={() => store.setActivityTab("history")}
            />
            <OverviewActionRow
              icon="shield"
              label="Agent 审批队列"
              statText={`${store.approvals.length} 待批`}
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
            label="审查与变更"
            diffAdded={dirtyChanges > 0 ? dirtyChanges : undefined}
            diffRemoved={behindCommits > 0 ? behindCommits : undefined}
            statText={dirtyChanges === 0 && behindCommits === 0 ? `${activeProjects.length} 仓干净` : undefined}
            onClick={() => {
              if (firstDirtyProj) {
                openGitWindow(firstDirtyProj);
              } else {
                store.navigate({ workspace: "projects", projectsTab: "local" });
              }
            }}
            onPopout={firstDirtyProj ? () => openGitWindow(firstDirtyProj) : undefined}
            popoutLabel="在新窗口打开 Git 工作台"
          />
          <OverviewActionRow
            icon="runtime"
            label="运行中服务与端口"
            statText={`${runningServicesCount} 服务 · ${listeningPortsCount} 端口`}
            trailingChevron
            onClick={() => store.navigate({ workspace: "machine", machineTab: "resources" })}
            onPopout={() => void berthApi.openPortsWindow().catch(onErr)}
            popoutLabel="在新窗口打开本机监听端口"
          />
          <OverviewActionRow
            icon="server"
            label="远程主机与探针"
            statText={hosts.length > 0 ? `${onlineHostsCount}/${hosts.length} 在线` : "未配置"}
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
            label="安全回收空间"
            statText={
              reclaimableBytes > 0
                ? formatBytes(reclaimableBytes)
                : totalArtifactBytes > 0
                  ? formatBytes(totalArtifactBytes)
                  : "健康"
            }
            trailingChevron
            onClick={() => store.navigate({ workspace: "space", spaceTab: "recycle" })}
            onPopout={() => void berthApi.openSpaceWindow("recycle").catch(onErr)}
            popoutLabel="在新窗口打开空间与回收"
          />
        </div>

        {latestRun ? (
          <OverviewFoldSection
            title="最新任务步骤"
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
                  ? "执行中"
                  : latestRun.status === "failed"
                    ? "执行失败"
                    : "已完成"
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
      title="概览"
      pinned={overview.pinned}
      onTogglePin={overview.togglePin}
      onClose={overview.closeCard}
      menuItems={menuItems}
    >
      {renderWorkspaceOverviewBody()}
    </OverviewCard>
  );
}
