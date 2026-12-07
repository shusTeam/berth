import { expect, type Page } from "@playwright/test";

/**
 * 在顶部 Unified Titlebar 切换当前工作区的二级子视图。
 * 自动忽略 OverflowSegmentedPicker 隐藏测量副本，若选项被收进「更多」菜单则自动展开点选。
 */
export async function selectSubTab(page: Page, label: string): Promise<void> {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}(?:\\s|$)`);
  const mid = page.locator("header.titlebar .titlebar-mid");
  const visibleTab = mid
    .locator(".ui-overflow-segmented > .ui-segmented-control [role='tab']")
    .filter({ hasText: pattern })
    .first();

  if (await visibleTab.isVisible().catch(() => false)) {
    await visibleTab.click();
    return;
  }

  const moreBtn = mid.locator("button.ui-overflow-segmented-more:visible").first();
  if (await moreBtn.isVisible().catch(() => false)) {
    await moreBtn.click();
    const menuItem = page.locator("[role='menu'] [role='menuitem']").filter({ hasText: pattern }).first();
    await expect(menuItem).toBeVisible({ timeout: 5_000 });
    await menuItem.click();
    return;
  }

  await expect(visibleTab).toBeVisible({ timeout: 5_000 });
  await visibleTab.click();
}

/**
 * 断言桌面三段式壳层在当前视口下保持零横向溢出、正包络边界及 ADR 0045/0046 宽度保护。
 */
export async function assertViewportGeometry(page: Page, label: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const right = document.querySelector<HTMLElement>(".right-workbench-pane");
          return right?.getAttribute("data-sync-phase") ?? null;
        }),
      { timeout: 5_000 },
    )
    .toBeNull();

  const geo = await page.evaluate(() => {
    const rail = document.querySelector<HTMLElement>(".nav-rail");
    const main = document.querySelector<HTMLElement>(".detail-pane");
    const right = document.querySelector<HTMLElement>(".right-workbench-pane");
    const toBox = (el: HTMLElement | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height, left: r.left, right: r.right };
    };
    const rightVisible = Boolean(
      right &&
        right.getAttribute("data-accordion-closed") !== "true" &&
        !right.hasAttribute("inert") &&
        right.getBoundingClientRect().width > 10,
    );
    const titlebarEl = document.querySelector<HTMLElement>("header.titlebar");
    const statusEl = document.querySelector<HTMLElement>(".status-bar");
    const containerEl =
      document.querySelector<HTMLElement>(".hs-keepalive-layer.workspace-container:not([data-hidden='true'])") ??
      document.querySelector<HTMLElement>('.workspace-container[data-view-stage="active"]') ??
      document.querySelector<HTMLElement>(".workspace-container");
    const titleRect = titlebarEl ? titlebarEl.getBoundingClientRect() : null;
    const titleOverflowItems: string[] = [];
    if (titlebarEl && titleRect) {
      const items = titlebarEl.querySelectorAll<HTMLElement>("button, [role='tab']");
      for (const item of items) {
        if (item.closest('[aria-hidden="true"], [inert]')) continue;
        const cs = getComputedStyle(item);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        const ir = item.getBoundingClientRect();
        if (ir.width <= 0 || ir.height <= 0) continue;
        if (ir.right > titleRect.right + 2 || ir.left < titleRect.left - 2) {
          titleOverflowItems.push(item.getAttribute("aria-label") || item.textContent?.trim() || item.tagName);
        }
      }
    }
    return {
      innerW: window.innerWidth,
      scrollW: document.documentElement.scrollWidth,
      rail: toBox(rail),
      main: toBox(main),
      right: rightVisible ? toBox(right) : null,
      rightMode: right?.getAttribute("data-mode") ?? null,
      titlebar: toBox(titlebarEl),
      titleOverflowItems,
      statusBar: statusEl && getComputedStyle(statusEl).display !== "none" ? toBox(statusEl) : null,
      workspaceContainer: toBox(containerEl),
    };
  });

  expect(geo.scrollW, `${label}: 横向溢出 scrollWidth=${geo.scrollW} innerWidth=${geo.innerW}`).toBeLessThanOrEqual(
    geo.innerW + 1,
  );
  expect(geo.titlebar, `${label}: header.titlebar 缺失`).toBeTruthy();
  expect(geo.titlebar!.height, `${label}: header.titlebar 高度异常`).toBeGreaterThan(0);
  expect(geo.titleOverflowItems, `${label}: titlebar 控件越界: ${geo.titleOverflowItems.join(", ")}`).toEqual([]);
  if (geo.statusBar) {
    expect(geo.statusBar.right, `${label}: .status-bar 右侧越界`).toBeLessThanOrEqual(geo.innerW + 2);
  }
  if (geo.workspaceContainer) {
    expect(geo.workspaceContainer.height, `${label}: .workspace-container 高度塌陷`).toBeGreaterThan(100);
  }
  expect(geo.rail, `${label}: .nav-rail 缺失`).toBeTruthy();
  expect(geo.rail!.width, `${label}: .nav-rail 宽度过小`).toBeGreaterThan(0);
  expect(geo.rail!.right, `${label}: .nav-rail 右侧越界`).toBeLessThanOrEqual(geo.innerW + 2);
  expect(geo.main, `${label}: .detail-pane 缺失`).toBeTruthy();
  expect(geo.main!.width, `${label}: .detail-pane 宽度过小`).toBeGreaterThan(0);
  expect(geo.main!.right, `${label}: .detail-pane 右侧越界`).toBeLessThanOrEqual(geo.innerW + 2);

  if (geo.right && geo.rightMode === "docked") {
    expect(geo.right.width, `${label}: docked 右栏宽度小于 380px`).toBeGreaterThanOrEqual(380);
    expect(geo.right.right, `${label}: docked 右栏右侧越界`).toBeLessThanOrEqual(geo.innerW + 2);
    expect(geo.main!.width, `${label}: 右栏展开时主内容区小于 640px 保护宽`).toBeGreaterThanOrEqual(640);
  }
}

/** 壳层几何读数（全部为 DIP）：窗口左缘、窗口内宽、主区屏幕 x 与宽、侧栏宽、右栏宽、所在屏工作区。 */
export interface ShellGeometry {
  winX: number;
  winW: number;
  mainX: number;
  mainW: number;
  railW: number;
  paneW: number;
  availLeft: number;
  availRight: number;
}

/** 等壳层同步动画落定（ADR 0051）后读取几何。 */
export async function readSettledShellGeometry(page: Page): Promise<ShellGeometry> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          if (
            document.querySelector(".app-root")?.hasAttribute("data-shell-sync") ||
            document.querySelector(".shell-stage-split")?.hasAttribute("data-wb-sync")
          ) {
            return false;
          }
          const isAnimating = (selector: string) =>
            document
              .querySelector(selector)
              ?.getAnimations()
              .some((a) => a.playState === "running") ?? false;
          return !isAnimating(".right-workbench-pane[data-mode='docked']") && !isAnimating(".app-shell");
        }),
      { timeout: 5_000 },
    )
    .toBe(true);
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  return page.evaluate(() => {
    const center = document.querySelector(".center-stage-row")!.getBoundingClientRect();
    const rail = document.querySelector(".nav-rail")!.getBoundingClientRect();
    const pane = document.querySelector(".right-workbench-pane[data-mode='docked']");
    const scr = window.screen as Screen & { availLeft?: number };
    const availLeft = typeof scr.availLeft === "number" ? scr.availLeft : 0;
    return {
      winX: window.screenX,
      winW: window.innerWidth,
      mainX: window.screenX + Math.round(center.left),
      mainW: Math.round(center.width),
      railW: Math.round(rail.width),
      paneW: pane ? Math.round(pane.getBoundingClientRect().width) : 0,
      availLeft,
      availRight: availLeft + window.screen.availWidth,
    };
  });
}
