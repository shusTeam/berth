import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { detectClientPlatform } from "../api/client";
import { useI18n } from "../i18n";
import type { HostsSubTab, ProjectsSubTab, RightPaneEntityType } from "../state/BerthStore";
import { IconTile } from "./controls";
import { MOTION_MS } from "./designTokens";
import { type IconName } from "./MorphIcon";
import { IconButton, ViewStage, type BadgeTone, type WorkspaceKey } from "./primitives";
import { prefersReducedMotion, usePresence } from "./usePresence";

export const RIGHT_PANE_STORAGE_KEY = "berth.rightPane.width";
export const RIGHT_PANE_MIN_W = 381;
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

export type RightPaneContextKey = "projects:local" | "hosts:host" | "hosts:backup" | "space";

export function getRightPaneContextKey(view: {
  workspace: WorkspaceKey;
  projectsTab: ProjectsSubTab;
  hostsTab: HostsSubTab;
}): RightPaneContextKey | null {
  if (view.workspace === "projects" && view.projectsTab === "local") return "projects:local";
  if (view.workspace === "hosts") {
    if (view.hostsTab === "vault" || view.hostsTab === "monitor") return "hosts:host";
    if (view.hostsTab === "backup") return "hosts:backup";
    return null;
  }
  if (view.workspace === "space") return "space";
  return null;
}

export function contextKeyForEntityType(kind: RightPaneEntityType): RightPaneContextKey | null {
  switch (kind) {
    case "project":
    case "project-import":
      return "projects:local";
    case "host":
    case "host-create":
    case "host-import-config":
    case "host-vault-extras":
    case "host-batch":
      return "hosts:host";
    case "ssh-backup-create":
    case "ssh-backup-snaps":
    case "ssh-migrate":
      return "hosts:backup";
    case "space-placement":
    case "space-relocate":
    case "space-category":
      return "space";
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
function RightWorkbenchSkeleton() {
  return (
    <div className="wb-pane-skeleton" aria-hidden="true">
      <div className="wb-pane-skel-pills">
        <span className="skel-pill skeleton-shimmer" />
        <span className="skel-pill skeleton-shimmer" />
        <span className="skel-pill skeleton-shimmer" />
      </div>
      <div className="wb-pane-skel-card">
        <div className="skel-row">
          <div className="skel-row-stack">
            <span className="skel-bar skel-bar-title skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
          </div>
          <span className="skel-pill skeleton-shimmer" />
        </div>
        <div className="skel-row">
          <div className="skel-row-stack">
            <span className="skel-bar skel-bar-title skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
          </div>
          <span className="skel-pill skeleton-shimmer" />
        </div>
      </div>
      <div className="wb-pane-skel-card">
        <div className="skel-table">
          <div className="skel-table-row">
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-pill skeleton-shimmer" />
          </div>
          <div className="skel-table-row">
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-pill skeleton-shimmer" />
          </div>
          <div className="skel-table-row">
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-pill skeleton-shimmer" />
          </div>
        </div>
      </div>
    </div>
  );
}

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
  onResetWidth?: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const isOpen = mode !== "closed" && Boolean(target);
  const { mounted, stage } = usePresence(isOpen, MOTION_MS.normal);
  const [expanded, setExpanded] = useState(false);
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startW: number } | null>(null);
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

  const resizeCallbackRef = useRef({
    onResizeWidth,
    effectiveMin,
    effectiveMax,
  });
  resizeCallbackRef.current = {
    onResizeWidth,
    effectiveMin,
    effectiveMax,
  };

  const cleanupDragRef = useRef<(() => void) | null>(null);

  const stopResizing = useCallback(() => {
    cleanupDragRef.current?.();
    cleanupDragRef.current = null;
    dragRef.current = null;
    setResizing(false);
    if (typeof document !== "undefined") {
      delete document.body.dataset.paneResizing;
    }
  }, []);

  useEffect(() => {
    if (!isOpen || mode !== "docked") {
      stopResizing();
    }
  }, [isOpen, mode, stopResizing]);

  useEffect(() => () => stopResizing(), [stopResizing]);

  const handleResizerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !resizeCallbackRef.current.onResizeWidth) return;
      event.preventDefault();
      stopResizing();
      const pointerId = typeof event.pointerId === "number" ? event.pointerId : -1;
      dragRef.current = { pointerId, startX: event.clientX, startW: effectiveNow };
      setResizing(true);
      if (typeof document !== "undefined") {
        document.body.dataset.paneResizing = "true";
      }

      const handleMove = (moveEvent: PointerEvent) => {
        const drag = dragRef.current;
        const { onResizeWidth: notifyResize, effectiveMin: minW, effectiveMax: maxW } = resizeCallbackRef.current;
        if (!drag || !notifyResize) return;
        if (drag.pointerId !== -1 && typeof moveEvent.pointerId === "number" && moveEvent.pointerId !== drag.pointerId) {
          return;
        }
        const next = snapOddPaneWidth(drag.startW + (drag.startX - moveEvent.clientX), minW, maxW);
        notifyResize(next);
      };
      const handleStop = (stopEvent: PointerEvent) => {
        const drag = dragRef.current;
        if (!drag) return;
        if (drag.pointerId !== -1 && typeof stopEvent.pointerId === "number" && stopEvent.pointerId !== drag.pointerId) {
          return;
        }
        stopResizing();
      };

      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", handleStop);
      window.addEventListener("pointercancel", handleStop);
      cleanupDragRef.current = () => {
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handleStop);
        window.removeEventListener("pointercancel", handleStop);
      };

      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // jsdom 等环境不支持 pointer capture 时依赖 window 全局监听
      }
    },
    [effectiveNow, stopResizing],
  );

  const handleResizerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!onResizeWidth) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onResizeWidth(snapOddPaneWidth(effectiveNow + RIGHT_PANE_KEYBOARD_STEP, effectiveMin, effectiveMax));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onResizeWidth(snapOddPaneWidth(effectiveNow - RIGHT_PANE_KEYBOARD_STEP, effectiveMin, effectiveMax));
      } else if (event.key === "Home") {
        event.preventDefault();
        onResizeWidth(effectiveMin);
      } else if (event.key === "End") {
        event.preventDefault();
        onResizeWidth(effectiveMax);
      } else if (event.key === "Enter" && onResetWidth) {
        event.preventDefault();
        onResetWidth();
      }
    },
    [effectiveMax, effectiveMin, effectiveNow, onResetWidth, onResizeWidth],
  );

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
        <header className="wb-pane-tabbar">
          <div className="wb-pane-head-lead">
            <IconTile icon={shown.target.icon} iconSrc={shown.target.iconSrc} dotTone={shown.target.dotTone} />
            <div className="wb-pane-head-titles">
              <strong className="wb-pane-head-title" title={shown.target.title}>
                {shown.target.title}
              </strong>
              {shown.target.subtitle ? (
                <span className="wb-pane-head-sub tabular-nums" title={shown.target.subtitle}>
                  {shown.target.subtitle}
                </span>
              ) : null}
            </div>
          </div>

          <div className="wb-pane-controls">
            {shown.headerActions}
            {shown.onPopout ? (
              <IconButton
                icon="external"
                label={t("common.pane.popoutLabel", { title: shown.target.title })}
                shortcut={t("common.pane.popoutShortcut")}
                tooltipPlacement="bottom"
                onClick={() => shown.onPopout?.(shown.target)}
              />
            ) : null}
            <IconButton
              icon={shown.fullscreen ? "pane-restore" : "pane-expand"}
              label={shown.fullscreen ? t("common.pane.restoreSplit") : t("common.pane.maximizeSplit")}
              shortcut={modShiftM}
              tooltipPlacement="bottom"
              onClick={onToggleFullscreen}
            />
            <IconButton
              icon="close"
              label={t("common.pane.close")}
              shortcut={modBackslash}
              tooltipPlacement="bottom"
              onClick={onClosePane}
            />
          </div>
        </header>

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
