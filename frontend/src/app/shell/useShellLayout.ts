import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { berthApi, onDesktopEvent, type WindowSizeTier } from "../../api/client";
import type { ShellLayout, ShellSyncRequest } from "../../api/types";
import {
  isInspectorContextKey,
  RIGHT_PANE_DEFAULT_W,
  RIGHT_PANE_INSPECTOR_STORAGE_KEY,
  RIGHT_PANE_INSPECTOR_W,
  RIGHT_PANE_MIN_W,
  RIGHT_PANE_STORAGE_KEY,
  RIGHT_PANE_XL_DEFAULT_W,
  snapOddPaneWidth,
  useRightWorkbenchController,
  type RightPaneContextKey,
} from "../../ui/shell";
import {
  maxShellPaneWidth,
  normalizeShellPane,
  resolveShellSides,
  SHELL_MIN_DUAL_PANE_W,
  SHELL_MIN_WINDOW_W,
  SHELL_RAIL_COLLAPSED_W,
  SHELL_RAIL_EXPANDED_W,
  type ShellSides,
} from "./shellLayout";

export function computeWindowSizeTier(width: number): WindowSizeTier {
  if (width < 921) return "compact";
  if (width < 1361) return "normal";
  if (width < 1841) return "large";
  return "xlarge";
}

/** 壳层同步阶段：rail = 侧栏收展；opening/closing/retarget = 右栏开、关、换宽；drag = 拖拽右栏分隔条。 */
export type ShellSyncKind = "rail" | "opening" | "closing" | "retarget" | "drag";

type ShellPhase =
  | { kind: "idle" }
  | { kind: "rail"; frozen: ShellSides; stageLockW: number; stageStartW: number }
  | { kind: Exclude<ShellSyncKind, "rail">; frozen: ShellSides; centerLockW: number; paneTarget: number };

const IDLE: ShellPhase = { kind: "idle" };

function readPaneWidth(key: string): number | null {
  if (typeof localStorage === "undefined") return null;
  const raw = Number(localStorage.getItem(key));
  return Number.isFinite(raw) && raw >= RIGHT_PANE_MIN_W ? snapOddPaneWidth(raw, RIGHT_PANE_MIN_W, 4095) : null;
}

function innerWidthOr(fallback: number): number {
  return typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : fallback;
}

/** 当前窗口左缘到所在屏幕工作区右缘的宽度；读不到屏幕信息时返回 0。 */
function availRightFromWindow(): number {
  if (typeof window === "undefined" || !(window.screen?.availWidth > 0)) return 0;
  const screenWithLeft = window.screen as Screen & { availLeft?: number };
  const availLeft = typeof screenWithLeft.availLeft === "number" ? screenWithLeft.availLeft : 0;
  return availLeft + window.screen.availWidth - window.screenX;
}

function sidesFromLayout(layout: ShellLayout): ShellSides {
  return { railW: layout.rail_w, paneW: layout.pane_w, mainW: layout.main_w };
}

/**
 * 三段式壳层布局（ADR 0051）：主内容区在屏幕上的位置是锚点。
 * 侧栏收展、右栏开关与换宽、拖拽分隔条都经 `SyncMainWindowShell` 让窗口向外长；
 * 最大化或屏宽占满时在窗内按「主区 641 → 右栏 381 → 侧栏窄轨」压缩。
 *
 * 「已同步」记录（appliedRail / appliedPane）只描述原生窗口外框已确认的状态：
 * 最大化期间只做窗内布局，不改这份记录，还原后由同一个调度器补齐原生同步。
 * 所有同步经单一 drain() 串行排空：拖拽、侧栏、右栏三类任务一次只有一个在途，完成后继续排空。
 */
export function useShellLayout({
  activeContextKey,
  railPrefCollapsed,
  setRailPrefCollapsed,
  onRailBlocked,
}: {
  activeContextKey: RightPaneContextKey | null;
  railPrefCollapsed: boolean;
  setRailPrefCollapsed: (collapsed: boolean) => void;
  /** 屏宽连展开的侧栏都容不下时，切换入口（按钮、快捷键、命令面板）统一走这里给出可见反馈。 */
  onRailBlocked: () => void;
}) {
  const appRootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const centerStageRef = useRef<HTMLDivElement>(null);
  const [shellWidth, setShellWidth] = useState<number>(() => innerWidthOr(1541));
  const [maximised, setMaximised] = useState(false);
  const [phase, setPhaseState] = useState<ShellPhase>(IDLE);
  const phaseRef = useRef<ShellPhase>(IDLE);
  const setPhase = useCallback((next: ShellPhase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const prefRailW = railPrefCollapsed ? SHELL_RAIL_COLLAPSED_W : SHELL_RAIL_EXPANDED_W;
  const prefRailRef = useRef(prefRailW);
  prefRailRef.current = prefRailW;

  const [appliedRail, setAppliedRailState] = useState(prefRailW);
  const appliedRailRef = useRef(prefRailW);
  const setAppliedRail = useCallback((w: number) => {
    appliedRailRef.current = w;
    setAppliedRailState(w);
  }, []);
  const [appliedPane, setAppliedPaneState] = useState(0);
  const appliedPaneRef = useRef(0);
  const setAppliedPane = useCallback((w: number) => {
    appliedPaneRef.current = w;
    setAppliedPaneState(w);
  }, []);
  /** 最近一次同步返回的落定布局；窗口宽度被观测到更新后作废，改按 innerWidth 推算。 */
  const confirmedRef = useRef<ShellSides | null>(null);
  const lastWasAccordionCloseRef = useRef(false);

  const hasRealScreenW = typeof window !== "undefined" && window.screen?.availWidth > 0;
  const screenAvailW = hasRealScreenW ? window.screen.availWidth : shellWidth;
  const forcePaneFullscreen = maximised
    ? shellWidth < SHELL_MIN_DUAL_PANE_W
    : hasRealScreenW
      ? screenAvailW < SHELL_MIN_DUAL_PANE_W
      : shellWidth < SHELL_MIN_WINDOW_W;
  const workbench = useRightWorkbenchController(forcePaneFullscreen, activeContextKey);
  const isWorkbenchDocked = workbench.mode === "docked";

  const [heavyPaneWidth, setHeavyPaneWidth] = useState<number | null>(() => readPaneWidth(RIGHT_PANE_STORAGE_KEY));
  const [inspectorPaneWidth, setInspectorPaneWidth] = useState<number | null>(() =>
    readPaneWidth(RIGHT_PANE_INSPECTOR_STORAGE_KEY),
  );
  const isInspectorActive = isInspectorContextKey(activeContextKey);
  const userRightPaneWidth = isInspectorActive ? inspectorPaneWidth : heavyPaneWidth;

  // ===== 期望宽度：默认档位取右栏关闭时的基础窗宽，打开期间不随自身扩窗改档 =====
  const baseTier = computeWindowSizeTier(shellWidth);
  const renderedPaneInput = maximised ? (isWorkbenchDocked ? 1 : 0) : appliedPane;
  const closedTierRef = useRef<WindowSizeTier>(baseTier);
  if (renderedPaneInput === 0 && phase.kind === "idle") closedTierRef.current = baseTier;
  const defaultRightPaneWidth = isInspectorActive
    ? RIGHT_PANE_INSPECTOR_W
    : closedTierRef.current === "xlarge"
      ? RIGHT_PANE_XL_DEFAULT_W
      : RIGHT_PANE_DEFAULT_W;
  const desiredPaneW = normalizeShellPane(userRightPaneWidth ?? defaultRightPaneWidth);
  const wantPane = isWorkbenchDocked ? desiredPaneW : 0;
  const idle = maximised
    ? resolveShellSides(shellWidth, prefRailW, wantPane)
    : resolveShellSides(shellWidth, appliedRail, appliedPane);

  const wantPaneRef = useRef(wantPane);
  wantPaneRef.current = wantPane;
  const maximisedRef = useRef(maximised);
  maximisedRef.current = maximised;

  // ===== 同步调度 =====
  const busyRef = useRef(false);
  const pendingRailRef = useRef<number | null>(null);
  const dragTargetRef = useRef<number | null>(null);
  const draggingRef = useRef(false);

  const measure = (el: HTMLElement | null, fallback: number) => {
    const w = el?.getBoundingClientRect().width;
    return w && w > 0 ? Math.round(w) : fallback;
  };

  /** 当前原生窗口上实际渲染的三段宽度：优先用上一步确认的布局，避免等待下一次渲染。 */
  const currentSides = useCallback(
    (): ShellSides =>
      confirmedRef.current ?? resolveShellSides(innerWidthOr(0), appliedRailRef.current, appliedPaneRef.current),
    [],
  );

  const sync = useCallback(async (req: ShellSyncRequest): Promise<ShellLayout | null> => {
    try {
      return await berthApi.syncMainWindowShell(req);
    } catch {
      return null;
    }
  }, []);

  const settle = useCallback(() => {
    setShellWidth((prev) => innerWidthOr(prev));
    setPhase(IDLE);
  }, [setPhase]);

  /** 每一步返回原生外框是否落到了本次布局；只有落定才提交「已同步」记录。 */
  const railStep = useCallback(
    async (target: number): Promise<boolean> => {
      const cur = currentSides();
      if (cur.railW === target) {
        setAppliedRail(target);
        return true;
      }
      const stageW = measure(stageRef.current, innerWidthOr(0) - cur.railW);
      setPhase({ kind: "rail", frozen: cur, stageLockW: stageW, stageStartW: stageW });
      const layout = await sync({
        rail_w: target,
        pane_w: appliedPaneRef.current,
        cur_rail_w: cur.railW,
        cur_pane_w: cur.paneW,
        drag: false,
      });
      const applied = Boolean(layout?.applied);
      if (applied) setAppliedRail(target);
      confirmedRef.current = applied && layout ? sidesFromLayout(layout) : null;
      settle();
      return applied;
    },
    [currentSides, setAppliedRail, setPhase, settle, sync],
  );

  const paneStep = useCallback(
    async (want: number): Promise<boolean> => {
      const cur = currentSides();
      const kind = want === 0 ? "closing" : appliedPaneRef.current === 0 ? "opening" : "retarget";
      lastWasAccordionCloseRef.current = kind === "closing";
      setPhase({
        kind,
        frozen: cur,
        centerLockW: measure(centerStageRef.current, cur.mainW),
        paneTarget: kind === "closing" ? cur.paneW : normalizeShellPane(want),
      });
      const layout = await sync({ rail_w: cur.railW, pane_w: want, cur_rail_w: cur.railW, cur_pane_w: cur.paneW, drag: false });
      const applied = Boolean(layout?.applied);
      if (applied) setAppliedPane(want);
      confirmedRef.current = applied && layout ? sidesFromLayout(layout) : null;
      settle();
      return applied;
    },
    [currentSides, setAppliedPane, setPhase, settle, sync],
  );

  const dragStep = useCallback(
    async (target: number): Promise<boolean> => {
      const p = phaseRef.current;
      const inDrag = p.kind === "drag" ? p : null;
      const frozen = inDrag?.frozen ?? currentSides();
      const prevPane = inDrag ? inDrag.paneTarget : frozen.paneW;
      const centerLockW = inDrag ? inDrag.centerLockW : measure(centerStageRef.current, frozen.mainW);
      if (!inDrag) setPhase({ kind: "drag", frozen, centerLockW, paneTarget: frozen.paneW });
      const layout = await sync({
        rail_w: frozen.railW,
        pane_w: target,
        cur_rail_w: frozen.railW,
        cur_pane_w: prevPane,
        drag: true,
      });
      const applied = Boolean(layout?.applied);
      if (applied) setAppliedPane(target);
      confirmedRef.current = applied && layout ? sidesFromLayout(layout) : null;
      const now = phaseRef.current;
      if (applied && layout && now.kind === "drag") {
        setPhase({ ...now, centerLockW: layout.main_w, paneTarget: layout.pane_w });
      }
      return applied;
    },
    [currentSides, setAppliedPane, setPhase, sync],
  );

  /**
   * 串行排空全部待同步变化。每一步之后回到循环顶部重新检查拖拽、最大化与待办；
   * 某一步没有落到原生外框（最大化、隐藏、被取消或 RPC 失败）就停止排空，
   * 等最大化还原、主窗重新显示或下一次变化再从「已同步」记录补齐，避免对隐藏窗口反复发 RPC。
   */
  const drain = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      for (;;) {
        const dragTarget = dragTargetRef.current;
        if (dragTarget !== null) {
          dragTargetRef.current = null;
          if (!(await dragStep(dragTarget))) {
            dragTargetRef.current = null;
            break;
          }
          continue;
        }
        if (draggingRef.current) break;
        if (phaseRef.current.kind === "drag") {
          settle();
          continue;
        }
        if (maximisedRef.current) break;
        const railTarget =
          pendingRailRef.current ?? (prefRailRef.current !== appliedRailRef.current ? prefRailRef.current : null);
        if (railTarget !== null) {
          pendingRailRef.current = null;
          if (!(await railStep(railTarget))) break;
          continue;
        }
        const want = wantPaneRef.current;
        if (want === appliedPaneRef.current) break;
        if (want > 0 && appliedPaneRef.current === 0 && currentSides().railW !== prefRailRef.current) {
          // 窄窗里侧栏因主区保护收为窄轨：先按偏好展开侧栏；第二段回到循环顶部，以确认后的布局打开右栏。
          if (!(await railStep(prefRailRef.current))) break;
          continue;
        }
        if (!(await paneStep(want))) break;
      }
    } finally {
      busyRef.current = false;
    }
  }, [currentSides, dragStep, paneStep, railStep, settle]);

  // 期望变化（右栏开关、换宽、侧栏偏好、最大化还原）统一交给调度器排空；在途时由调度器循环自行接住。
  useEffect(() => {
    if (!maximised) void drain();
  }, [maximised, wantPane, prefRailW, drain]);

  // 主窗从托盘重新显示：隐藏期间未落定的同步在这里补齐。
  useEffect(
    () =>
      onDesktopEvent("main-window:shown", () => {
        confirmedRef.current = null;
        if (!maximisedRef.current) void drain();
      }),
    [drain],
  );

  // 后端开始动画前广播落点：外框放不下时主区会被压缩，锁宽随之改成落定值。
  useEffect(
    () =>
      onDesktopEvent<ShellLayout>("main-window:shell-plan", (plan) => {
        if (!plan || typeof plan.main_w !== "number") return;
        const cur = phaseRef.current;
        if (cur.kind === "rail") {
          const delta = plan.main_w - cur.frozen.mainW + (plan.pane_w - cur.frozen.paneW);
          setPhase({ ...cur, stageLockW: cur.stageStartW + delta });
        } else if (cur.kind === "opening" || cur.kind === "closing" || cur.kind === "retarget") {
          setPhase({ ...cur, centerLockW: plan.main_w, paneTarget: plan.pane_w || cur.paneTarget });
        }
      }),
    [setPhase],
  );

  // ===== 侧栏切换：按钮、快捷键与命令面板共用，放不下时给出可见反馈 =====
  const railCanExpandRef = useRef(true);
  const renderedRef = useRef(idle);
  const handleToggleRail = useCallback(() => {
    const expand = renderedRef.current.railW === SHELL_RAIL_COLLAPSED_W;
    if (expand && !railCanExpandRef.current) {
      onRailBlocked();
      return;
    }
    const target = expand ? SHELL_RAIL_EXPANDED_W : SHELL_RAIL_COLLAPSED_W;
    prefRailRef.current = target;
    setRailPrefCollapsed(!expand);
    if (maximisedRef.current) return;
    pendingRailRef.current = target;
    void drain();
  }, [drain, onRailBlocked, setRailPrefCollapsed]);

  // ===== 拖拽分隔条：窗口左缘固定向右长，右边到顶后主区让到 641 再停 =====
  const persistPaneWidth = useCallback(
    (snapped: number | null) => {
      const key = isInspectorActive ? RIGHT_PANE_INSPECTOR_STORAGE_KEY : RIGHT_PANE_STORAGE_KEY;
      (isInspectorActive ? setInspectorPaneWidth : setHeavyPaneWidth)(snapped);
      if (typeof localStorage === "undefined") return;
      if (snapped === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(snapped));
    },
    [isInspectorActive],
  );

  const handleResizeRightPaneWidth = useCallback(
    (nextWidth: number) => {
      const snapped = snapOddPaneWidth(nextWidth, RIGHT_PANE_MIN_W, 4095);
      persistPaneWidth(snapped);
      if (maximisedRef.current) return;
      dragTargetRef.current = snapped;
      void drain();
    },
    [drain, persistPaneWidth],
  );

  const handleResizeStart = useCallback(() => {
    draggingRef.current = true;
  }, []);

  const handleResizeEnd = useCallback(() => {
    draggingRef.current = false;
    void drain();
  }, [drain]);

  const handleResetRightPaneWidth = useCallback(() => persistPaneWidth(null), [persistPaneWidth]);

  // ===== 窗口宽度观测：同步阶段内忽略中间帧 =====
  useLayoutEffect(() => {
    const apply = (w: number) => {
      if (phaseRef.current.kind !== "idle") return;
      confirmedRef.current = null;
      setShellWidth(w);
    };
    const update = () => apply(innerWidthOr(0) || 1);
    window.addEventListener("resize", update);
    const el = appRootRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", update);
    }
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect?.width;
        if (w && w > 0) apply(Math.round(w));
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, []);

  useEffect(() => {
    const applyMax = (v: boolean) => {
      confirmedRef.current = null;
      setMaximised(v);
    };
    void berthApi
      .windowIsMaximised()
      .then((v) => applyMax(Boolean(v)))
      .catch(() => undefined);
    return onDesktopEvent<boolean | { maximised?: boolean }>("main-window:maximised", (payload) => {
      if (typeof payload === "boolean") applyMax(payload);
      else if (payload && typeof payload.maximised === "boolean") applyMax(payload.maximised);
    });
  }, []);

  // ===== 渲染输出 =====
  const rendered = phase.kind === "idle" ? idle : phase.frozen;
  if (phase.kind === "idle") renderedRef.current = idle;
  const railCollapsed = phase.kind === "rail" ? false : rendered.railW === SHELL_RAIL_COLLAPSED_W;
  const paneSyncPhase: "idle" | "opening" | "closing" =
    phase.kind === "opening" || phase.kind === "closing" ? phase.kind : "idle";
  const effectiveRightPaneWidth =
    phase.kind === "idle" || phase.kind === "rail"
      ? rendered.paneW > 0
        ? rendered.paneW
        : desiredPaneW
      : phase.paneTarget;
  const paneTotal = maximised ? shellWidth : availRightFromWindow() || shellWidth;
  const maxRightPaneWidth = maxShellPaneWidth(paneTotal, rendered.railW);
  const centerLockW = phase.kind !== "idle" && phase.kind !== "rail" ? phase.centerLockW : null;
  const stageLockW = phase.kind === "rail" ? phase.stageLockW : null;
  const railCanExpand =
    resolveShellSides(maximised ? shellWidth : screenAvailW, SHELL_RAIL_EXPANDED_W, rendered.paneW).railW ===
    SHELL_RAIL_EXPANDED_W;
  railCanExpandRef.current = railCanExpand;

  return {
    appRootRef,
    stageRef,
    centerStageRef,
    shellWidth,
    maximised,
    workbench,
    baseTier,
    railCollapsed,
    railToggleBlocked: railCollapsed && !railCanExpand,
    handleToggleRail,
    shellSync: phase.kind === "idle" ? undefined : phase.kind,
    paneSyncPhase,
    centerLockW,
    stageLockW,
    effectiveRightPaneWidth,
    maxRightPaneWidth,
    handleResizeRightPaneWidth,
    handleResizeStart,
    handleResizeEnd,
    handleResetRightPaneWidth,
    lastWasAccordionCloseRef,
  };
}
