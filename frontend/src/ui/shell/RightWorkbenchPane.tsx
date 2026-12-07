import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { detectClientPlatform } from "../../api/client";
import type {
  ActivitySubTab,
  EnvSubTab,
  HostsSubTab,
  MachineSubTab,
  PluginsSubTab,
  ProjectsSubTab,
  RightPaneEntityType,
  SpaceSubTab,
} from "../../state/types";
import { MOTION_MS } from "../tokens";
import { type IconName } from "../buttons";
import { ViewStage, type WorkspaceKey } from "./";
import { type BadgeTone } from "../readouts";
import { prefersReducedMotion, usePresence } from "../overlays";
import { RightWorkbenchHeader } from "./RightWorkbenchHeader";
import { RightWorkbenchSkeleton } from "./RightWorkbenchSkeleton";
import { useRightWorkbenchResize } from "./useRightWorkbenchResize";
import { useI18n } from "../../i18n";

export const RIGHT_PANE_STORAGE_KEY = "berth.rightPane.width";
export const RIGHT_PANE_INSPECTOR_STORAGE_KEY = "berth.rightPane.inspectorWidth";
export const RIGHT_PANE_MIN_W = 381;
export const RIGHT_PANE_INSPECTOR_W = 421;
export const RIGHT_PANE_DEFAULT_W = 521;
export const RIGHT_PANE_XL_DEFAULT_W = 641;
export const RIGHT_PANE_KEYBOARD_STEP = 20;

/** 将目标右栏宽度夹紧在 [minW, maxW] 并对齐为边界内的奇数像素刻度。 */
export function snapOddPaneWidth(raw: number, minW = RIGHT_PANE_MIN_W, maxW = raw): number {
  const lower = minW % 2 === 0 ? minW + 1 : minW;
  const upper = Math.max(lower, maxW % 2 === 0 ? maxW - 1 : maxW);
  const rounded = Math.round(Number.isFinite(raw) ? raw : lower);
  const clamped = Math.max(lower, Math.min(upper, rounded));
  if (clamped % 2 === 1) return clamped;
  return clamped + 1 <= upper ? clamped + 1 : Math.max(lower, clamped - 1);
}

export type RightWorkbenchMode = "closed" | "docked" | "fullscreen";

export type RightPaneContextKey =
  | "projects:local"
  | "projects:remote"
  | "projects:starred"
  | "machine:gate"
  | "machine:ports"
  | "machine:docker"
  | "hosts:host"
  | "hosts:backup"
  | "space:volumes"
  | "space:reclaim"
  | "activity:running"
  | "activity:history"
  | "activity:agent"
  | "plugins:discover"
  | "plugins:installed"
  | "env:rules";

export function isInspectorContextKey(key: RightPaneContextKey | null): boolean {
  return (
    key === "projects:remote" ||
    key === "projects:starred" ||
    key === "machine:gate" ||
    key === "machine:ports" ||
    key === "machine:docker" ||
    key === "activity:running" ||
    key === "activity:history" ||
    key === "activity:agent" ||
    key === "plugins:discover" ||
    key === "plugins:installed" ||
    key === "env:rules"
  );
}

export function getRightPaneContextKey(view: {
  workspace: WorkspaceKey;
  projectsTab: ProjectsSubTab;
  machineTab?: MachineSubTab;
  hostsTab: HostsSubTab;
  spaceTab?: SpaceSubTab;
  envTab?: EnvSubTab;
  pluginsTab?: PluginsSubTab;
  activityTab?: ActivitySubTab;
}): RightPaneContextKey | null {
  if (view.workspace === "projects") {
    if (view.projectsTab === "local") return "projects:local";
    return view.projectsTab === "starred" ? "projects:starred" : "projects:remote";
  }
  if (view.workspace === "machine") {
    if (view.machineTab === "gate") return "machine:gate";
    if (view.machineTab === "ports") return "machine:ports";
    if (view.machineTab === "docker") return "machine:docker";
    return null;
  }
  if (view.workspace === "hosts") {
    if (view.hostsTab === "library" || view.hostsTab === "live") return "hosts:host";
    if (view.hostsTab === "backup") return "hosts:backup";
    return null;
  }
  if (view.workspace === "space") {
    return view.spaceTab === "recycle" ? "space:reclaim" : "space:volumes";
  }
  if (view.workspace === "activity") {
    if (view.activityTab === "history") return "activity:history";
    if (view.activityTab === "agent") return "activity:agent";
    return "activity:running";
  }
  if (view.workspace === "plugins") {
    if (view.pluginsTab === "discover") return "plugins:discover";
    if (view.pluginsTab === "installed") return "plugins:installed";
    return null;
  }
  if (view.workspace === "env") {
    return view.envTab === "rules" ? "env:rules" : null;
  }
  return null;
}

export function contextKeyForEntityType(
  kind: RightPaneEntityType,
  hint?: { projectsTab?: ProjectsSubTab; pluginsTab?: PluginsSubTab; activityTab?: ActivitySubTab; source?: string },
): RightPaneContextKey | null {
  switch (kind) {
    case "project":
    case "project-import":
      return "projects:local";
    case "remote-repo":
      return hint?.source === "starred" || hint?.projectsTab === "starred" ? "projects:starred" : "projects:remote";
    case "machine-unreg":
      return "machine:gate";
    case "machine-port":
      return "machine:ports";
    case "machine-container":
      return "machine:docker";
    case "host":
    case "host-vault-extras":
    case "host-batch":
      return "hosts:host";
    case "ssh-backup-create":
    case "ssh-backup-snaps":
    case "ssh-migrate":
      return "hosts:backup";
    case "space-placement":
    case "space-relocate":
      return "space:volumes";
    case "space-category":
      return "space:reclaim";
    case "activity-run":
      return hint?.activityTab === "agent" ? "activity:agent" : "activity:running";
    case "activity-journal":
      return "activity:history";
    case "activity-approval":
      return "activity:running";
    case "plugin-ext":
    case "plugin-builtin":
      return hint?.pluginsTab === "installed" ? "plugins:installed" : "plugins:discover";
    case "env-rule":
      return "env:rules";
    default:
      return null;
  }
}

export interface RightWorkbenchTarget {
  id: string;
  contextKey: RightPaneContextKey;
  workspace: WorkspaceKey;
  kind: Exclude<RightPaneEntityType, "">;
  entityId: string;
  title: string;
  subtitle?: string;
  icon: IconName;
  iconSrc?: string;
  dotTone?: BadgeTone;
  tab?: string;
  extra?: Record<string, string>;
}

interface SlotState {
  target: RightWorkbenchTarget | null;
  visible: boolean;
  fullscreen: boolean;
}

const EMPTY_SLOT: SlotState = { target: null, visible: false, fullscreen: false };

export function useRightWorkbenchController(compactTier = false, activeContextKey: RightPaneContextKey | null = null) {
  const [slots, setSlots] = useState<Partial<Record<RightPaneContextKey, SlotState>>>({});

  const openTarget = useCallback((next: RightWorkbenchTarget, opts?: { fullscreen?: boolean }) => {
    setSlots((prev) => {
      const cur = prev[next.contextKey] ?? EMPTY_SLOT;
      const merged: RightWorkbenchTarget =
        cur.target && cur.target.id === next.id
          ? {
              ...cur.target,
              ...next,
              tab: next.tab ?? cur.target.tab,
              extra: next.extra ?? cur.target.extra,
            }
          : next;
      return {
        ...prev,
        [next.contextKey]: {
          target: merged,
          visible: true,
          fullscreen: opts?.fullscreen ? true : cur.fullscreen,
        },
      };
    });
  }, []);

  const updateTarget = useCallback(
    (patch: Partial<RightWorkbenchTarget>) => {
      if (!activeContextKey) return;
      setSlots((prev) => {
        const cur = prev[activeContextKey];
        if (!cur?.target) return prev;
        return {
          ...prev,
          [activeContextKey]: {
            ...cur,
            target: { ...cur.target, ...patch },
          },
        };
      });
    },
    [activeContextKey],
  );

  const closePane = useCallback(() => {
    if (!activeContextKey) return;
    setSlots((prev) => {
      const cur = prev[activeContextKey];
      if (!cur) return prev;
      return {
        ...prev,
        [activeContextKey]: { ...cur, visible: false, fullscreen: false },
      };
    });
  }, [activeContextKey]);

  const togglePane = useCallback(
    (fallback?: RightWorkbenchTarget | null) => {
      if (!activeContextKey) return;
      setSlots((prev) => {
        const cur = prev[activeContextKey] ?? EMPTY_SLOT;
        if (cur.visible && cur.target) {
          return {
            ...prev,
            [activeContextKey]: { ...cur, visible: false, fullscreen: false },
          };
        }
        const chosen = cur.target ?? fallback ?? null;
        if (!chosen) return prev;
        return {
          ...prev,
          [chosen.contextKey]: {
            target: chosen,
            visible: true,
            fullscreen: false,
          },
        };
      });
    },
    [activeContextKey],
  );

  const toggleFullscreen = useCallback(
    (fallback?: RightWorkbenchTarget | null) => {
      if (!activeContextKey) return;
      setSlots((prev) => {
        const cur = prev[activeContextKey] ?? EMPTY_SLOT;
        const chosen = cur.target ?? fallback ?? null;
        if (!chosen) return prev;
        const nextFs = cur.visible ? !cur.fullscreen : true;
        return {
          ...prev,
          [chosen.contextKey]: {
            target: chosen,
            visible: true,
            fullscreen: nextFs,
          },
        };
      });
    },
    [activeContextKey],
  );

  const exitFullscreen = useCallback(() => {
    if (!activeContextKey) return;
    setSlots((prev) => {
      const cur = prev[activeContextKey];
      if (!cur || !cur.fullscreen) return prev;
      return {
        ...prev,
        [activeContextKey]: { ...cur, fullscreen: false },
      };
    });
  }, [activeContextKey]);

  const currentSlot = activeContextKey ? (slots[activeContextKey] ?? EMPTY_SLOT) : EMPTY_SLOT;
  const effectiveOpen = Boolean(activeContextKey && currentSlot.visible && currentSlot.target);

  const mode: RightWorkbenchMode = !effectiveOpen
    ? "closed"
    : currentSlot.fullscreen || compactTier
      ? "fullscreen"
      : "docked";

  return {
    activeContextKey,
    target: effectiveOpen ? currentSlot.target : null,
    storedTarget: currentSlot.target,
    isOpen: effectiveOpen,
    fullscreen: effectiveOpen ? currentSlot.fullscreen : false,
    mode,
    openTarget,
    updateTarget,
    closePane,
    togglePane,
    toggleFullscreen,
    exitFullscreen,
  };
}

/**
 * 右侧上下文具体操作面板（ADR 0040 / 0045）：
 * - 仅在三大模块（本地项目、远程主机的主机库/监控墙/备份迁移、空间）启用，单槽跟随当前选中对象或新建动作；
 * - 非最大化模式下由原生窗口执行手风琴平滑展开与对称收回：展开期间锁定左侧区域并渲染轻量骨架屏，待窗口落定后读取自身容器视口淡入真实内容；
 * - 左边界提供可拖拽分隔条（支持 Pointer 拖拽、双击重置、键盘微调），与整体窗口共享 641px 主内容保护；
 * - 右上角支持 `↗ 在独立窗口打开`、`⛶ 最大化/还原分栏`、`✕ 关闭面板`。
 */
export function RightWorkbenchPane({
  mode,
  target,
  fullscreen,
  widthPx,
  minWidthPx = RIGHT_PANE_MIN_W,
  maxWidthPx,
  syncPhase = "idle",
  accordionClosed = false,
  headerActions,
  onPopout,
  onToggleFullscreen,
  onClosePane,
  onResizeWidth,
  onResizeStart,
  onResizeEnd,
  onResetWidth,
  children,
}: {
  mode: RightWorkbenchMode;
  target: RightWorkbenchTarget | null;
  fullscreen: boolean;
  widthPx?: number;
  minWidthPx?: number;
  maxWidthPx?: number;
  syncPhase?: "idle" | "opening" | "closing";
  accordionClosed?: boolean;
  headerActions?: ReactNode;
  onPopout?: (target: RightWorkbenchTarget) => void;
  onToggleFullscreen: () => void;
  onClosePane: () => void;
  onResizeWidth?: (width: number) => void;
  /** 指针按下开始拖拽分隔条（壳层据此进入拖拽同步）。 */
  onResizeStart?: () => void;
  /** 拖拽结束（松开、取消或失去指针捕获）。 */
  onResizeEnd?: () => void;
  onResetWidth?: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const isOpen = mode !== "closed" && Boolean(target);
  const { mounted, stage } = usePresence(isOpen, MOTION_MS.normal);
  const [expanded, setExpanded] = useState(false);
  const sawOpeningSkeletonRef = useRef(false);
  if (!isOpen) {
    sawOpeningSkeletonRef.current = false;
  } else if (syncPhase === "opening" && mode === "docked") {
    sawOpeningSkeletonRef.current = true;
  }

  const cachedRef = useRef<{
    target: RightWorkbenchTarget;
    mode: "docked" | "fullscreen";
    fullscreen: boolean;
    widthPx?: number;
    headerActions?: ReactNode;
    onPopout?: (target: RightWorkbenchTarget) => void;
    children: ReactNode;
  } | null>(null);

  if (isOpen && target) {
    cachedRef.current = {
      target,
      mode: mode === "fullscreen" ? "fullscreen" : "docked",
      fullscreen,
      widthPx,
      headerActions,
      onPopout,
      children,
    };
  }

  useEffect(() => {
    if (!isOpen) {
      setExpanded(false);
      return undefined;
    }
    if (prefersReducedMotion()) {
      setExpanded(true);
      return undefined;
    }
    const raf = requestAnimationFrame(() => setExpanded(true));
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  const effectiveMin = minWidthPx % 2 === 0 ? minWidthPx + 1 : minWidthPx;
  const effectiveNow = widthPx ?? RIGHT_PANE_DEFAULT_W;
  const effectiveMax = snapOddPaneWidth(
    maxWidthPx ?? Math.max(effectiveNow, RIGHT_PANE_XL_DEFAULT_W),
    effectiveMin,
    maxWidthPx ?? Math.max(effectiveNow, RIGHT_PANE_XL_DEFAULT_W),
  );

  const { resizing, stopResizing, handleResizerPointerDown, handleResizerKeyDown } = useRightWorkbenchResize({
    isOpen,
    mode,
    effectiveNow,
    effectiveMin,
    effectiveMax,
    onResizeWidth,
    onResizeStart,
    onResizeEnd,
    onResetWidth,
  });

  const effectiveMounted = mounted || (syncPhase === "closing" && Boolean(cachedRef.current));
  if (!effectiveMounted) return null;
  const shown =
    isOpen && target
      ? {
          target,
          mode: (mode === "fullscreen" ? "fullscreen" : "docked") as "docked" | "fullscreen",
          fullscreen,
          headerActions,
          onPopout,
          children,
        }
      : cachedRef.current;
  if (!shown) return null;

  const isMac = detectClientPlatform() === "darwin";
  const modShiftM = isMac ? "⌘⇧M" : "Ctrl+Shift+M";
  const modBackslash = isMac ? "⌘\\" : "Ctrl+\\";
  const effectiveShownWidth =
    (isOpen ? widthPx : cachedRef.current?.widthPx) ?? RIGHT_PANE_DEFAULT_W;
  const paneStyle: CSSProperties | undefined =
    shown.mode === "docked"
      ? ({
          ["--wb-target-w" as string]: `${effectiveShownWidth}px`,
          ["--wb-inner-w" as string]: `${effectiveShownWidth}px`,
        } as CSSProperties)
      : undefined;

  const showSkeleton = shown.mode === "docked" && syncPhase === "opening";
  const shouldRevealStage = !showSkeleton && sawOpeningSkeletonRef.current && syncPhase === "idle";

  return (
    <aside
      className="right-workbench-pane"
      data-mode={shown.mode}
      data-stage={syncPhase === "closing" ? "active" : stage}
      data-expanded={expanded ? "true" : "false"}
      data-resizing={resizing ? "true" : undefined}
      data-sync-phase={syncPhase !== "idle" ? syncPhase : undefined}
      data-accordion-closed={!isOpen && accordionClosed && syncPhase === "idle" ? "true" : undefined}
      style={paneStyle}
      inert={!isOpen || undefined}
      aria-label={t("common.pane.aria", { title: shown.target.title })}
    >
      {shown.mode === "docked" && onResizeWidth && syncPhase === "idle" ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("common.pane.resizerAria")}
          aria-valuemin={effectiveMin}
          aria-valuemax={effectiveMax}
          aria-valuenow={effectiveNow}
          tabIndex={0}
          className="wb-pane-resizer"
          title={t("common.pane.resizerTitle")}
          onPointerDown={handleResizerPointerDown}
          onLostPointerCapture={stopResizing}
          onDoubleClick={() => onResetWidth?.()}
          onKeyDown={handleResizerKeyDown}
        />
      ) : null}
      <div className="right-workbench-inner">
        <RightWorkbenchHeader
          target={shown.target}
          headerActions={shown.headerActions}
          onPopout={shown.onPopout}
          fullscreen={shown.fullscreen}
          modShiftM={modShiftM}
          modBackslash={modBackslash}
          onToggleFullscreen={onToggleFullscreen}
          onClosePane={onClosePane}
        />

        <div className="wb-pane-body inner-scroll">
          {showSkeleton ? (
            <RightWorkbenchSkeleton />
          ) : (
            <ViewStage
              activeKey={shown.target.id}
              className={shouldRevealStage ? "wb-pane-stage wb-pane-stage-reveal" : "wb-pane-stage"}
            >
              {shown.children}
            </ViewStage>
          )}
        </div>
      </div>
    </aside>
  );
}
