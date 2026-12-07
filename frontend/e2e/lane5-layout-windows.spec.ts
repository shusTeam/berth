import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { assertViewportGeometry, startSandboxSession } from "./sandboxHarness";
import { readSettledShellGeometry } from "./sandboxUiHelpers";

test("Lane 5 · 手风琴双向开合、3 阶让位与 641px 保护链、右侧拖拽重置与独立窗单实例复用", async () => {
  const session = await startSandboxSession("lane5");
  try {
    const { page } = session;

    // 1. __sandbox-show-window 不得留下持久 WS_EX_NOACTIVATE，且记录基础窗高宽
    session.assertNoPersistentNoActivate();
    const baseNativeRect = session.getMainWindowRect();
    expect(baseNativeRect.visible).toBe(true);
    expect(baseNativeRect.width).toBeGreaterThanOrEqual(690);

    // 2. 真实原生尺寸宽窗（1481x861，右侧面板未开）：左侧导览栏展开 + 主内容区 >= 641px + 状态栏可见
    await session.resizeNativeWindow(1481, 861);
    await page.locator('button[data-nav-key="projects"]').click();

    const navRail = page.locator(".nav-rail");
    const appShell = page.locator(".app-shell");
    const detailPane = page.locator(".detail-pane");
    await expect.poll(async () => (await navRail.boundingBox())?.width ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(165);
    await expect.poll(async () => (await detailPane.boundingBox())?.width ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(640);
    await assertViewportGeometry(page, "1481x861 projects wide");

    // 3. 缩窄至最小基础窗宽 699x761（右栏未开）：自动折叠左侧导览栏并保持零溢出
    await session.resizeNativeWindow(699, 761);
    await expect(appShell).toHaveAttribute("data-rail-collapsed", "true", { timeout: 5_000 });
    await expect.poll(async () => (await navRail.boundingBox())?.width ?? 999, { timeout: 5_000 }).toBeLessThanOrEqual(65);
    await assertViewportGeometry(page, "699x761 projects compact");

    // 4. 扩回中宽 1221x861（右栏未开）：左侧栏恢复展开且主区 >= 641px
    await session.resizeNativeWindow(1221, 861);
    await expect
      .poll(async () => await appShell.getAttribute("data-rail-collapsed"), { timeout: 5_000 })
      .toBeNull();
    await expect.poll(async () => (await navRail.boundingBox())?.width ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(165);
    await expect.poll(async () => (await detailPane.boundingBox())?.width ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(640);
    await assertViewportGeometry(page, "1221x861 projects medium");

    // 5. 开启「项目 · 本地项目」右侧操作面板，验证手风琴展开与对称收回基础宽度
    const rightPane = page.locator(".right-workbench-pane");
    const preExpandRect = session.getMainWindowRect();
    const toggleRightOpen = page.locator('button[aria-label="打开右侧操作面板"]');
    await expect(toggleRightOpen).toBeVisible({ timeout: 5_000 });
    await expect(toggleRightOpen).toBeEnabled({ timeout: 5_000 });
    await toggleRightOpen.click();

    await expect(rightPane).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(async () => await rightPane.getAttribute("data-sync-phase"), { timeout: 5_000 })
      .toBeNull();
    await expect
      .poll(() => session.getMainWindowRect().width, { timeout: 5_000 })
      .toBeGreaterThan(preExpandRect.width + 300);

    const openNativeRect = session.getMainWindowRect();
    await expect.poll(async () => (await detailPane.boundingBox())?.width ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(640);
    await assertViewportGeometry(page, "projects with docked right pane");

    // 切到扁平无右栏模块（环境）确认右栏对称退场、保留禁用占位按钮，且原生窗收回基础宽度
    await page.locator('button[data-nav-key="env"]').click();
    await expect(rightPane).toBeHidden({ timeout: 5_000 });
    await expect(page.locator('button[aria-label="当前页面无右侧操作面板"]')).toBeDisabled({ timeout: 5_000 });
    await expect
      .poll(() => Math.abs(session.getMainWindowRect().width - preExpandRect.width), { timeout: 5_000 })
      .toBeLessThanOrEqual(8);

    // 6. 切回「项目」确保右栏打开，缩窄窗口至最小保护边 1079x761：
    // 自动收起左侧栏到 <=65px，弹性压缩右栏 >= 380px 并保护主区 >= 640px
    await page.locator('button[data-nav-key="projects"]').click();
    if (await toggleRightOpen.isVisible().catch(() => false)) {
      await toggleRightOpen.click();
    }
    await expect(rightPane).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(async () => await rightPane.getAttribute("data-sync-phase"), { timeout: 5_000 })
      .toBeNull();

    await session.resizeNativeWindow(1079, 761);
    await expect(appShell).toHaveAttribute("data-rail-collapsed", "true", { timeout: 5_000 });
    await expect.poll(async () => (await navRail.boundingBox())?.width ?? 999, { timeout: 5_000 }).toBeLessThanOrEqual(65);
    await expect.poll(async () => (await rightPane.boundingBox())?.width ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(380);
    await expect.poll(async () => (await detailPane.boundingBox())?.width ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(640);
    await assertViewportGeometry(page, "1079x761 right pane open");

    // 7. 恢复高分宽窗 1599x861，验证右栏分隔条拖拽 + 双击精确重置，再切无右栏页验证窗宽收窄
    await session.resizeNativeWindow(1599, 861);
    await expect
      .poll(async () => await rightPane.getAttribute("data-sync-phase"), { timeout: 5_000 })
      .toBeNull();
    await assertViewportGeometry(page, "1599x861 right pane open");

    const initialPaneW = (await rightPane.boundingBox())!.width;
    const resizer = page.locator('[aria-label="调整右侧操作面板宽度"]');
    await expect(resizer).toBeVisible({ timeout: 5_000 });
    const rBox = (await resizer.boundingBox())!;
    expect(rBox).toBeTruthy();

    await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + 40);
    await page.mouse.down();
    await page.mouse.move(rBox.x - 80, rBox.y + 40, { steps: 4 });
    await page.mouse.up();
    await expect
      .poll(async () => (await rightPane.boundingBox())?.width ?? 0, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(initialPaneW + 40);

    const movedRBox = (await resizer.boundingBox())!;
    expect(movedRBox).toBeTruthy();
    await page.mouse.dblclick(movedRBox.x + movedRBox.width / 2, movedRBox.y + 40);
    await expect
      .poll(async () => Math.abs(((await rightPane.boundingBox())?.width ?? 0) - initialPaneW), { timeout: 5_000 })
      .toBeLessThanOrEqual(6);

    const preEnvCloseRect = session.getMainWindowRect();
    await page.locator('button[data-nav-key="env"]').click();
    await expect(rightPane).toBeHidden({ timeout: 5_000 });
    await expect
      .poll(() => session.getMainWindowRect().width, { timeout: 5_000 })
      .toBeLessThan(preEnvCloseRect.width - 250);

    // 8. 验证「远程主机」独立窗弹出与单实例复用
    await page.locator('button[data-nav-key="hosts"]').click();
    await expect(page.locator("body")).toContainText("沙箱生产节点 (prod)", { timeout: 10_000 });
    const prodRow = page.locator(".ui-rack-unit, [role='row']").filter({ hasText: "沙箱生产节点 (prod)" }).first();
    await prodRow.click();
    await expect(rightPane).toBeVisible({ timeout: 10_000 });

    const popoutBtn = page.locator('button[aria-label*="在独立窗口打开"]').first();
    await expect(popoutBtn).toBeVisible({ timeout: 5_000 });
    await popoutBtn.click();
    const toolPage = await session.findToolPage((u) => u.includes("view=host"), 10_000);
    await expect(toolPage.locator("body")).toContainText("沙箱生产节点 (prod)", { timeout: 10_000 });

    // 重新打开右栏并再次点击独立窗按钮，验证单实例窗口复用（不产生第二个 view=host 页面）
    await prodRow.click();
    await expect(rightPane).toBeVisible({ timeout: 8_000 });
    await expect(popoutBtn).toBeVisible({ timeout: 5_000 });
    await popoutBtn.click();
    await expect(rightPane).toBeHidden({ timeout: 5_000 });
    const hostPages = session.browser.contexts().flatMap((c) => c.pages()).filter((p) => p.url().includes("view=host"));
    expect(hostPages.length).toBe(1);

    // 在已复用的主机独立窗切换「容器与编排」页签并关闭工具窗
    await toolPage.locator('[role="tab"], button').filter({ hasText: "容器与编排" }).first().click().catch(() => undefined);
    const closeToolBtn = toolPage.locator('button[aria-label="关闭窗口"]').first();
    await expect(closeToolBtn).toBeVisible({ timeout: 5_000 });
    await closeToolBtn.click();
    await expect.poll(() => toolPage.isClosed(), { timeout: 5_000 }).toBe(true);

    // 核对 state/window-main.json 已真实落盘且只持久化基础宽度而非右栏展开后的总宽
    const winGeoPath = path.join(session.dataDir, "state", "window-main.json");
    await expect.poll(() => fs.existsSync(winGeoPath), { timeout: 5_000 }).toBe(true);
    const savedGeo = JSON.parse(fs.readFileSync(winGeoPath, "utf8")) as {
      Width?: number;
      Height?: number;
      width_expanded?: unknown;
    };
    const dpr = await page.evaluate(() => window.devicePixelRatio || 1);
    expect(savedGeo.width_expanded).toBeUndefined();
    expect(savedGeo.Width ?? 0).toBeGreaterThanOrEqual(690);
    expect(openNativeRect.width / dpr - (savedGeo.Width ?? 0)).toBeGreaterThanOrEqual(250);
  } finally {
    await session.close();
  }
});

test("Lane 5 · 壳层锚点：两侧展开窗口向外长、贴边只平移最小距离、最大化窗内压缩、拖宽右栏向右长", async () => {
  const session = await startSandboxSession("lane5-anchor");
  try {
    const { page } = session;
    const railToggle = page.locator(".titlebar-left button").first();
    const openPane = page.locator('header.titlebar button[aria-label="打开右侧操作面板"]');
    const closePane = page.locator('header.titlebar button[aria-label="关闭右侧操作面板"]');
    const expectSame = (a: number, b: number, label: string) => expect(Math.abs(a - b), label).toBeLessThanOrEqual(1);

    await page.locator('button[data-nav-key="projects"]').click();
    const probe = await readSettledShellGeometry(page);
    // 按实测工作区布置：左缘留 20，右侧为右栏（≤641）与拖宽 120 留足余量，保证 1~3 步都不触发贴边平移。
    const midX = probe.availLeft + 20;
    const baseW = Math.min(1221, probe.availRight - midX - 641 - 160);
    expect(baseW, "工作区宽度需容纳展开侧栏 + 主区 641 + 右栏与拖宽余量").toBeGreaterThanOrEqual(817);

    // 1. 有空间：收起、展开侧栏时窗口左缘移动 118，主区屏幕位置与宽度不变
    await session.resizeNativeWindow(baseW, 861, { x: midX, y: 40 });
    const g0 = await readSettledShellGeometry(page);
    expect(g0.railW).toBeGreaterThanOrEqual(170);
    await railToggle.click();
    const g1 = await readSettledShellGeometry(page);
    expect(g1.railW).toBeLessThanOrEqual(60);
    expectSame(g1.mainX, g0.mainX, "收起侧栏主区 x");
    expectSame(g1.mainW, g0.mainW, "收起侧栏主区宽");
    expectSame(g1.winX - g0.winX, 118, "收起侧栏窗口左缘右移 118");
    await railToggle.click();
    const g2 = await readSettledShellGeometry(page);
    expectSame(g2.mainX, g0.mainX, "展开侧栏主区 x");
    expectSame(g2.winX, g0.winX, "展开侧栏窗口回到原位");

    // 2. 打开右栏窗口向右长，关闭原路缩回
    await openPane.click();
    const g3 = await readSettledShellGeometry(page);
    expect(g3.paneW).toBeGreaterThanOrEqual(380);
    expectSame(g3.mainX, g0.mainX, "打开右栏主区 x");
    expectSame(g3.mainW, g0.mainW, "打开右栏主区宽");

    // 3. 拖宽右栏：窗口左缘不动、向右长，主区不变窄也不挪位
    const resizer = page.locator('[aria-label="调整右侧操作面板宽度"]');
    const rBox = (await resizer.boundingBox())!;
    await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + 40);
    await page.mouse.down();
    await page.mouse.move(rBox.x - 120, rBox.y + 40, { steps: 6 });
    await page.mouse.up();
    const g4 = await readSettledShellGeometry(page);
    expectSame(g4.winX, g3.winX, "拖宽右栏窗口左缘");
    expectSame(g4.mainX, g0.mainX, "拖宽右栏主区 x");
    expectSame(g4.mainW, g0.mainW, "拖宽右栏主区宽");
    expect(g4.paneW - g3.paneW).toBeGreaterThanOrEqual(100);
    await resizer.dblclick();
    const g5 = await readSettledShellGeometry(page);
    expectSame(g5.paneW, g3.paneW, "双击复位右栏宽");
    expectSame(g5.mainX, g0.mainX, "复位后主区 x");

    await closePane.click();
    const g6 = await readSettledShellGeometry(page);
    expect(g6.paneW).toBe(0);
    expectSame(g6.mainX, g0.mainX, "关闭右栏主区 x");
    expectSame(g6.winX, g0.winX, "关闭右栏窗口左缘");
    expectSame(g6.winW, g0.winW, "关闭右栏窗口宽");

    // 4. 贴左缘（左边只剩 50）：展开侧栏向左长 50、向右长 68；收起后主区回到原位
    await session.resizeNativeWindow(699, 861, { x: probe.availLeft + 50, y: 40 });
    const e0 = await readSettledShellGeometry(page);
    expect(e0.railW).toBeLessThanOrEqual(60);
    await railToggle.click();
    const e1 = await readSettledShellGeometry(page);
    expect(e1.railW).toBeGreaterThanOrEqual(170);
    expectSame(e1.winX, probe.availLeft, "贴左缘窗口左缘贴到工作区");
    expectSame(e1.mainX - e0.mainX, 68, "贴左缘主区只右移 68");
    expectSame(e1.mainW, e0.mainW, "贴左缘主区宽");
    await railToggle.click();
    const e2 = await readSettledShellGeometry(page);
    expectSame(e2.mainX, e0.mainX, "贴左缘收起后主区回原位");
    expectSame(e2.winX, e0.winX, "贴左缘收起后窗口回原位");

    // 5. 贴右缘：打开右栏只左推到刚好放下，关闭后原路回位
    await session.resizeNativeWindow(699, 861, { x: probe.availRight - 699, y: 40 });
    const r0 = await readSettledShellGeometry(page);
    await openPane.click();
    const r1 = await readSettledShellGeometry(page);
    expectSame(r1.winX + r1.winW, probe.availRight, "贴右缘窗口右缘贴到工作区");
    expectSame(r1.mainW, r0.mainW, "贴右缘主区宽");
    expectSame(r0.mainX - r1.mainX, r1.paneW, "贴右缘主区只左移右栏宽");
    await closePane.click();
    const r2 = await readSettledShellGeometry(page);
    expectSame(r2.mainX, r0.mainX, "贴右缘关闭后主区回原位");

    // 6. 最大化：外框不动，侧栏与右栏在窗内压缩，主区不低于 641
    await session.resizeNativeWindow(baseW, 861, { x: midX, y: 40 });
    await readSettledShellGeometry(page);
    await page.locator("button.win-btn-max").click();
    // 最大化状态只认原生事件：等标题栏按钮文案切到「还原」，确认前端已收到 main-window:maximised（R1-02）。
    await expect(page.locator("button.win-btn-max")).toHaveAttribute("aria-label", /还原|Restore/, { timeout: 5_000 });
    // 等窗口真正铺满工作区：只比 baseW 大会被 DPI 取整（如 1221 → 1222）误满足。
    await expect
      .poll(() => page.evaluate(() => window.innerWidth >= window.screen.availWidth - 20), { timeout: 5_000 })
      .toBe(true);
    const m0 = await readSettledShellGeometry(page);
    await openPane.click();
    const m1 = await readSettledShellGeometry(page);
    expectSame(m1.winX, m0.winX, "最大化打开右栏窗口不动");
    expectSame(m1.winW, m0.winW, "最大化打开右栏窗宽不变");
    expect(m1.mainW).toBeGreaterThanOrEqual(640);
    expect(m1.paneW).toBeGreaterThan(0);
    // 最大化下开右栏，侧栏按三步压缩被收窄，不得宽于打开前；说明前端确实按最大化态计算（R1-02）。
    expect(m1.railW).toBeLessThanOrEqual(m0.railW);
    await railToggle.click();
    const m2 = await readSettledShellGeometry(page);
    expectSame(m2.winW, m0.winW, "最大化收展侧栏窗宽不变");
    expect(m2.mainW).toBeGreaterThanOrEqual(640);
    // 点击侧栏开关后宽度必须真的变化，否则前端没有响应最大化态的收展。
    expect(m2.railW).not.toBe(m1.railW);
    await assertViewportGeometry(page, "maximised shell anchor");
  } finally {
    await session.close();
  }
});
