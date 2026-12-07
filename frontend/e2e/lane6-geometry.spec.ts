import { expect, test, type Page } from "@playwright/test";
import { assertViewportGeometry, selectSubTab, startSandboxSession, type SandboxSession } from "./sandboxHarness";

const ALL_WORKSPACES = [
  "overview",
  "projects",
  "machine",
  "hosts",
  "space",
  "env",
  "plugins",
  "activity",
  "settings",
] as const;

const RIGHT_PANE_WORKSPACES = ["projects", "hosts", "space"] as const;
const NARROW_WORKSPACES = ["overview", "projects", "machine", "hosts", "space", "settings"] as const;

async function flushAnimationFrames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

async function waitShellSettled(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          if (
            document.querySelector(".app-root")?.hasAttribute("data-shell-sync") ||
            document.querySelector(".shell-stage-split")?.hasAttribute("data-wb-sync") ||
            document.querySelector(".right-workbench-pane")?.getAttribute("data-sync-phase")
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
      { timeout: 6_000 },
    )
    .toBe(true);
}

async function ensureRightPaneClosed(page: Page): Promise<void> {
  const closeBtn = page.locator('header.titlebar button[aria-label="关闭右侧操作面板"]');
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
    await expect(page.locator(".right-workbench-pane")).toBeHidden({ timeout: 6_000 });
    await flushAnimationFrames(page);
    await waitShellSettled(page);
  }
}

async function ensureRightPaneOpen(page: Page): Promise<void> {
  const rightPane = page.locator(".right-workbench-pane");
  if (!(await rightPane.isVisible().catch(() => false))) {
    const openBtn = page.locator('header.titlebar button[aria-label="打开右侧操作面板"]');
    await expect(openBtn).toBeVisible({ timeout: 6_000 });
    await expect(openBtn).toBeEnabled({ timeout: 6_000 });
    await openBtn.click();
    await expect(rightPane).toBeVisible({ timeout: 10_000 });
  }
  await flushAnimationFrames(page);
  await waitShellSettled(page);
  await expect
    .poll(async () => (await rightPane.boundingBox())?.width ?? 0, { timeout: 6_000 })
    .toBeGreaterThanOrEqual(380);
}

async function navigateWorkspace(page: Page, key: (typeof ALL_WORKSPACES)[number]): Promise<void> {
  if (key === "activity") {
    await page.locator("header.titlebar button.titlebar-activity-btn").click();
    return;
  }
  await page.locator(`button[data-nav-key="${key}"]`).click();
}

async function switchTheme(page: Page, mode: "light" | "dark"): Promise<void> {
  await ensureRightPaneClosed(page);
  await page.locator('button[data-nav-key="settings"]').click();
  const activeStage = page.locator('main > .view-stage > [data-view-stage="active"]');
  const pattern = mode === "dark" ? /深色|Dark/ : /浅色|Light/;
  const tab = activeStage.locator('[role="tab"]').filter({ hasText: pattern }).first();
  await expect(tab).toBeVisible({ timeout: 8_000 });
  await tab.click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? ""), { timeout: 6_000 })
    .toBe(mode);
}

async function verifyThemeSweep(session: SandboxSession, theme: "light" | "dark"): Promise<void> {
  const { page } = session;
  const activeStage = page.locator('main > .view-stage > [data-view-stage="active"]');
  const navRail = page.locator(".nav-rail");
  const detailPane = page.locator(".detail-pane");
  const rightPane = page.locator(".right-workbench-pane");

  await switchTheme(page, theme);

  // 1. 1599×861 宽屏全工作区扫描 + 原生图表与零 ECharts 检查
  await session.resizeNativeWindow(1599, 861);
  for (const key of ALL_WORKSPACES) {
    await ensureRightPaneClosed(page);
    await navigateWorkspace(page, key);
    await waitShellSettled(page);
    await assertViewportGeometry(page, `${theme} 1599x861 ${key}`);

    if (key === "machine") {
      await expect(activeStage.locator(".ui-perf-graph svg").first()).toBeVisible({ timeout: 10_000 });
    }
    if (key === "space") {
      await selectSubTab(page, "回收");
      await expect(activeStage).toContainText(/可回收分类|Reclaimable Categories/, { timeout: 15_000 });
      await expect(page.locator("canvas[data-zr-dom-id]")).toHaveCount(0);
      await assertViewportGeometry(page, `${theme} 1599x861 space:reclaim`);
      await selectSubTab(page, "卷");
    }
  }

  // 2. 1079×761 中宽右栏展开保护链：窄轨 + >=640px 主区 + >=380px 右栏
  for (const key of RIGHT_PANE_WORKSPACES) {
    await ensureRightPaneClosed(page);
    await navigateWorkspace(page, key);
    await ensureRightPaneOpen(page);
    await session.resizeNativeWindow(1079, 761);
    await waitShellSettled(page);

    await expect.poll(async () => (await navRail.boundingBox())?.width ?? 999, { timeout: 6_000 }).toBeLessThanOrEqual(65);
    await expect.poll(async () => (await detailPane.boundingBox())?.width ?? 0, { timeout: 6_000 }).toBeGreaterThanOrEqual(640);
    await expect.poll(async () => (await rightPane.boundingBox())?.width ?? 0, { timeout: 6_000 }).toBeGreaterThanOrEqual(380);
    await assertViewportGeometry(page, `${theme} 1079x761 ${key} right-pane`);
  }

  // 3. 699×761 最小窗宽：先关右栏让窗口缩到 699，确认窄轨与核心页面零横向溢出
  await ensureRightPaneClosed(page);
  await session.resizeNativeWindow(699, 761);
  for (const key of NARROW_WORKSPACES) {
    await navigateWorkspace(page, key);
    await waitShellSettled(page);
    await expect.poll(async () => (await navRail.boundingBox())?.width ?? 999, { timeout: 6_000 }).toBeLessThanOrEqual(65);
    await assertViewportGeometry(page, `${theme} 699x761 ${key}`);
  }
}

test("Lane 6 · 全工作区 699/1079/1599 × light/dark 几何零溢出、三阶保护链与零 ECharts 残留", async () => {
  const session = await startSandboxSession("lane6");
  try {
    await verifyThemeSweep(session, "light");
    await verifyThemeSweep(session, "dark");
    await switchTheme(session.page, "light");
    await session.assertCleanRuntime();
  } finally {
    await session.close();
  }
});
