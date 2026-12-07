import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { assertViewportGeometry, selectSubTab, startSandboxSession } from "./sandboxHarness";

test("Lane 3 · 空间扫描与沙箱回收站清理、FAIL_STEP 自动逆序回滚验证与 5 层规则页导航", async () => {
  // Part A: 正常空间浏览 + 5 层配置 + 插件页
  const session = await startSandboxSession("lane3-main");
  try {
    const { page } = session;
    await session.resizeNativeWindow(1441, 861);
    const activeStage = page.locator('main > .view-stage > [data-view-stage="active"]');

    await page.locator('button[data-nav-key="space"]').click();
    await expect(activeStage).toContainText(/卷|安全可回收|迁移|放置/, { timeout: 20_000 });
    await assertViewportGeometry(page, "lane3 space volumes");

    // 切换至「回收」子页签检查可回收分类总览并执行一键移入回收站
    await selectSubTab(page, "回收");
    await expect(activeStage).toContainText("可回收分类", { timeout: 20_000 });
    await assertViewportGeometry(page, "lane3 space recycle");

    const cleanSafeBtn = activeStage.locator("button:visible").filter({ hasText: "移入回收站" }).first();
    await expect(cleanSafeBtn).toBeVisible({ timeout: 10_000 });
    await expect(cleanSafeBtn).toBeEnabled({ timeout: 10_000 });
    await cleanSafeBtn.click();

    const confirmDlg = page.locator('[role="dialog"]:not([inert])');
    await expect(confirmDlg).toBeVisible({ timeout: 8_000 });
    await confirmDlg.locator("button").filter({ hasText: /移入回收站|确认/ }).first().click();

    await expect.poll(() => session.listJournals().length, { timeout: 15_000 }).toBeGreaterThan(0);
    const trashDir = path.join(session.dataDir, "sandbox-trash");
    await expect.poll(() => fs.existsSync(trashDir) && fs.readdirSync(trashDir).length > 0, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => fs.existsSync(path.join(session.dataDir, "sandbox-projects", "plain-app", "dist")), { timeout: 10_000 }).toBe(false);
    session.expectCorrelatedTrace({ journalStepKind: "trash_artifact" });

    // 初始化沙箱内裸仓库并通过「设置 → 同步与恢复」UI 真实触发本地同步绑定与 CLI 状态对账
    const bareRemoteDir = path.join(session.dataDir, "sandbox-sync-remote.git");
    const seedWorkDir = path.join(session.dataDir, "sandbox-sync-seed");
    const cleanGitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Berth Sandbox",
      GIT_AUTHOR_EMAIL: "sandbox@berth.local",
      GIT_COMMITTER_NAME: "Berth Sandbox",
      GIT_COMMITTER_EMAIL: "sandbox@berth.local",
    };
    delete cleanGitEnv.GIT_DIR;
    delete cleanGitEnv.GIT_WORK_TREE;
    delete cleanGitEnv.GIT_INDEX_FILE;
    expect(spawnSync("git", ["init", "--bare", "-b", "main", bareRemoteDir], { env: cleanGitEnv, windowsHide: true }).status).toBe(0);
    expect(spawnSync("git", ["clone", bareRemoteDir, seedWorkDir], { env: cleanGitEnv, windowsHide: true }).status).toBe(0);
    fs.writeFileSync(path.join(seedWorkDir, "sync-meta.toml"), "schema = 1\n", "utf8");
    expect(spawnSync("git", ["-C", seedWorkDir, "add", "sync-meta.toml"], { env: cleanGitEnv, windowsHide: true }).status).toBe(0);
    expect(spawnSync("git", ["-C", seedWorkDir, "commit", "-m", "seed"], { env: cleanGitEnv, windowsHide: true }).status).toBe(0);
    expect(spawnSync("git", ["-C", seedWorkDir, "push", "-u", "origin", "HEAD"], { env: cleanGitEnv, windowsHide: true }).status).toBe(0);

    // 进入「设置 → 同步与恢复」真实执行同步仓绑定与状态核对
    await page.locator('button[data-nav-key="settings"]').click();
    await selectSubTab(page, "同步与恢复");
    await expect(activeStage).toContainText(/同步|导出|快照|恢复/, { timeout: 10_000 });
    await assertViewportGeometry(page, "lane3 settings sync");

    const syncRemoteInput = activeStage.locator('input[aria-label="同步仓库名称"]');
    await expect(syncRemoteInput).toBeVisible({ timeout: 8_000 });
    await syncRemoteInput.fill(bareRemoteDir);
    await activeStage.locator("button:visible").filter({ hasText: "绑定仓库" }).first().click();
    await expect(activeStage).toContainText(/拉取预览|推送本机改动/, { timeout: 15_000 });
    const syncCli = session.cli<{ initialized?: boolean; sync_dir?: string }>(["sync", "status"]);
    expect(syncCli.data?.initialized).toBe(true);
    expect(fs.existsSync(path.join(session.dataDir, "sync", ".git"))).toBe(true);

    // 进入「开发环境 → 环境规则」核对 5 层 TOML 配置解释与工作流呈现
    await page.locator('button[data-nav-key="env"]').click();
    await selectSubTab(page, "环境规则");
    await expect(activeStage).toContainText("builtin", { timeout: 10_000 });
    await assertViewportGeometry(page, "lane3 env rules");

    // 进入「插件」核对内置与可选插件清单
    await page.locator('button[data-nav-key="plugins"]').click();
    await expect(activeStage).toContainText("插件", { timeout: 10_000 });
    await assertViewportGeometry(page, "lane3 plugins");

    const partATel = session.flushTelemetry();
    expect(partATel.auditRecords.length + partATel.traceFiles.length).toBeGreaterThan(0);
  } finally {
    await session.close();
  }

  // Part B: 独立子沙箱注入 BERTH_SANDBOX_FAIL_STEP 验证失败自动逆序回滚与文件系统完整性
  const rollbackSession = await startSandboxSession("lane3-failstep", {
    failStep: "relocate_create_junction",
  });
  try {
    const srcDir = path.join(rollbackSession.dataDir, "sandbox-hdd", "cache-src");
    const dstDir = path.join(rollbackSession.dataDir, "sandbox-runtime", "cache-dst");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, "payload.txt"), "precious-sandbox-cache-data", "utf8");

    // placement relocate 为同步事务入口，故障注入应失败并按预写 Journal 自动回滚
    const failRelocate = rollbackSession.cli(
      ["placement", "relocate", "--src", srcDir, "--dst", dstDir, "--confirmed"],
      { allowFailure: true },
    );
    expect(failRelocate.code).not.toBe(0);

    // 源目录与 payload 文件必须按 pre-write Journal 逆序恢复完整，目标目录不得残留
    expect(fs.existsSync(path.join(srcDir, "payload.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(srcDir, "payload.txt"), "utf8")).toBe("precious-sandbox-cache-data");
    expect(fs.existsSync(dstDir)).toBe(false);

    const journals = rollbackSession.listJournals();
    expect(journals.some((j) => j.status === "rolled_back")).toBe(true);

    rollbackSession.expectCorrelatedTrace({ journalStatus: "rolled_back" });
  } finally {
    await rollbackSession.close();
  }
});
