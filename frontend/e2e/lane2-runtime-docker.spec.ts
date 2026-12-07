import { expect, test } from "@playwright/test";
import { assertViewportGeometry, selectSubTab, startSandboxSession } from "./sandboxHarness";

test("Lane 2 · 野进程门禁击杀、沙箱进程隔离与 Docker 容器真实启停 + OTel 对账", async () => {
  const session = await startSandboxSession("lane2");
  try {
    const { page, fixtures } = session;
    expect(fixtures.wild_pid).toBeGreaterThan(0);
    expect(fixtures.wild_port).toBeGreaterThan(0);

    // 1. CLI 校验运行时与端口确实观测到沙箱野进程夹具
    const portsBefore = session.cli<{ slots?: Array<{ port: number; pid?: number }> }>(["ports"]);
    expect(JSON.stringify(portsBefore.data)).toContain(String(fixtures.wild_port));

    // 2. UI 进入「本机 · 进程与门禁」看到 wild_port 并执行 UI 停止确认
    await session.resizeNativeWindow(1441, 861);
    const activeStage = page.locator('main > .view-stage > [data-view-stage="active"]');
    await page.locator('button[data-nav-key="machine"]').click();
    await selectSubTab(page, "进程与门禁");
    await expect(activeStage).toContainText(String(fixtures.wild_port), { timeout: 15_000 });
    await assertViewportGeometry(page, "lane2 machine gate");

    const wildRow = activeStage
      .locator('[aria-label="未登记进程表"] .ui-table-row[role="row"]')
      .filter({ hasText: String(fixtures.wild_port) })
      .first();
    await expect(wildRow).toBeVisible({ timeout: 15_000 });
    await wildRow.hover();
    const stopBtn = wildRow.locator('button[aria-label^="结束 "]').first();
    await expect(stopBtn).toBeVisible({ timeout: 5_000 });
    await stopBtn.click();

    // ConfirmDialog 确认释放端口 / 结束进程
    const dialog = page.locator('[role="dialog"]:not([inert])');
    await expect(dialog).toBeVisible({ timeout: 5_000 });
    await dialog.locator("button").filter({ hasText: "结束进程" }).click();

    // 3. UI 与 CLI 双重核对：野进程已退出，端口不再占用
    await expect(
      activeStage
        .locator('[aria-label="未登记进程表"] .ui-table-row[role="row"]')
        .filter({ hasText: String(fixtures.wild_port) }),
    ).toHaveCount(0, { timeout: 10_000 });
    const portsAfter = session.cli(["ports"]);
    expect(JSON.stringify(portsAfter.data)).not.toContain(String(fixtures.wild_port));

    // 4. 切换本机「资源」子页签核对任务管理器仅呈现沙箱进程范围
    await selectSubTab(page, "资源");
    await assertViewportGeometry(page, "lane2 machine resources");
    const allScopeBtn = activeStage
      .locator("section.mc-task-section [role='tab']:visible")
      .filter({ hasText: /^全部(?:\s|\d|$)/ })
      .first();
    await expect(allScopeBtn).toBeVisible({ timeout: 10_000 });
    await allScopeBtn.click();
    const taskSection = activeStage.locator("section.mc-task-section");
    await expect(taskSection).toContainText("berth-sandbox", { timeout: 15_000 });
    await expect(taskSection).not.toContainText(/\bPID 4\b/);
    const procRows = await taskSection.locator(".ui-table-row[role='row']").count();
    expect(procRows).toBeGreaterThan(0);
    expect(procRows).toBeLessThan(25);

    // 5. 切换本机「Docker」子页签验证 Lazydocker PluginHint 与真实容器启停前后 UI/CLI 一致性
    await selectSubTab(page, "Docker");
    await assertViewportGeometry(page, "lane2 machine docker");
    const dockerStage = activeStage.locator('[data-view-stage="active"]');
    await expect(dockerStage).toContainText("Lazydocker 容器看板", { timeout: 10_000 });
    await expect(dockerStage).toContainText(/去安装|去启用/, { timeout: 5_000 });

    const webRow = dockerStage
      .locator('[aria-label="Docker 容器表"] .ui-table-row[role="row"]')
      .filter({ hasText: "sandbox-web" })
      .first();
    await expect(webRow).toBeVisible({ timeout: 10_000 });
    await expect(webRow).toContainText("运行中");

    await webRow.hover();
    await webRow.locator('button[aria-label="停止容器 sandbox-web"]').first().click();
    await expect(webRow).toContainText("已停止", { timeout: 10_000 });
    const dockerStoppedCli = session.cli<{ containers?: Array<{ name: string; running: boolean }> }>(["inspect", "docker"]);
    const stoppedWeb = (dockerStoppedCli.data?.containers ?? []).find((c) => c.name === "sandbox-web");
    expect(stoppedWeb?.running).toBe(false);

    await webRow.hover();
    await webRow.locator('button[aria-label="启动容器 sandbox-web"]').first().click();
    await expect(webRow).toContainText("运行中", { timeout: 10_000 });
    const dockerStartedCli = session.cli<{ containers?: Array<{ name: string; running: boolean }> }>(["inspect", "docker"]);
    const startedWeb = (dockerStartedCli.data?.containers ?? []).find((c) => c.name === "sandbox-web");
    expect(startedWeb?.running).toBe(true);

    // 6. OTel 调用链对账：核对具体操作 trace_id 落盘 span 文件
    session.expectCorrelatedTrace({
      operationPattern: /^停止服务$/,
      stagePattern: /^stop_unregistered$/,
    });
    session.expectCorrelatedTrace({
      operationPattern: /^更新预览实例$/,
      stagePattern: /^container_stop$/,
    });
  } finally {
    await session.close();
  }
});
