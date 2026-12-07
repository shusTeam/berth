/**
 * 壳层三段宽度（ADR 0051）：左侧栏只有展开 175 / 窄轨 57 两档，右栏最小 381，主内容区最小 641。
 * 与 Go `internal/desktop/shell_accordion.go` 的 resolveShellSides 逐条对应，
 * 两端共用 `internal/desktop/testdata/shell_sides_cases.json` 断言零漂移。
 */
export const SHELL_RAIL_EXPANDED_W = 175;
export const SHELL_RAIL_COLLAPSED_W = 57;
export const SHELL_MAIN_PROTECT_W = 641;
export const SHELL_PANE_MIN_W = 381;
/** 未开右栏时的主窗最小宽：窄轨 + 主区保护宽 + 1。 */
export const SHELL_MIN_WINDOW_W = SHELL_RAIL_COLLAPSED_W + SHELL_MAIN_PROTECT_W + 1;
/** 右栏可停靠的最小屏宽：窄轨 + 主区保护宽 + 右栏最小宽。 */
export const SHELL_MIN_DUAL_PANE_W = SHELL_RAIL_COLLAPSED_W + SHELL_MAIN_PROTECT_W + SHELL_PANE_MIN_W;

export interface ShellSides {
  railW: number;
  paneW: number;
  mainW: number;
}

export function normalizeShellRail(w: number): number {
  return w > SHELL_RAIL_COLLAPSED_W ? SHELL_RAIL_EXPANDED_W : SHELL_RAIL_COLLAPSED_W;
}

export function normalizeShellPane(w: number): number {
  if (!(w > 0)) return 0;
  const clamped = Math.max(SHELL_PANE_MIN_W, Math.round(w));
  return clamped % 2 === 0 ? clamped - 1 : clamped;
}

/** 在总宽内按保护顺序分配：主区让到 641 → 右栏压到 381 → 侧栏收为窄轨。 */
export function resolveShellSides(total: number, railW: number, paneW: number): ShellSides {
  let rail = normalizeShellRail(railW);
  let pane = normalizeShellPane(paneW);
  if (!(total > 0)) return { railW: rail, paneW: pane, mainW: 0 };
  if (rail + SHELL_MAIN_PROTECT_W + pane > total) {
    if (pane > 0) {
      pane = normalizeShellPane(Math.max(SHELL_PANE_MIN_W, total - rail - SHELL_MAIN_PROTECT_W));
    }
    if (rail + SHELL_MAIN_PROTECT_W + pane > total) {
      rail = SHELL_RAIL_COLLAPSED_W;
    }
  }
  return { railW: rail, paneW: pane, mainW: Math.max(0, total - rail - pane) };
}

/** 右栏在给定总宽内能拖到的最大宽：主区停在 641，侧栏保持当前档位。 */
export function maxShellPaneWidth(total: number, railW: number): number {
  return normalizeShellPane(Math.max(SHELL_PANE_MIN_W, total - normalizeShellRail(railW) - SHELL_MAIN_PROTECT_W));
}
