import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { assertViewportGeometry, startSandboxSession } from "./sandboxHarness";

interface FleetProjectCLI {
  id: string;
  name: string;
  local_path: string;
  services?: Array<{ name: string; port?: number; command?: string }>;
}

test("Lane 1 · 项目发现、服务补丁保留下层基线、Git 工作流、受管 Worktree 与 Journal 回滚对账", async () => {
  const session = await startSandboxSession("lane1");
  try {
    const { page, fixtures } = session;

    // 1. CLI 核对沙箱种子项目，确认全部路径严格位于沙箱 dataDir 内
    const fleetRes = session.cli<{ projects: FleetProjectCLI[] }>(["project", "list"]);
    const projects = fleetRes.data?.projects ?? [];
    expect(projects.length).toBeGreaterThanOrEqual(2);
    for (const p of projects) {
      expect(path.resolve(p.local_path).toLowerCase()).toContain(path.resolve(session.dataDir).toLowerCase());
    }
    const plainProj = projects.find((p) => p.name === "plain-app");
    const cleanProj = projects.find((p) => p.name === "clean-app");
    expect(plainProj).toBeTruthy();
    expect(cleanProj).toBeTruthy();
    expect(fs.existsSync(path.join(cleanProj!.local_path, ".git"))).toBe(true);

    // 2. UI 切换到「项目」工作区并测试 plain-app 服务增量补丁 + Journal 逆序回滚
    await session.resizeNativeWindow(1441, 861);
    const activeStage = page.locator('main > .view-stage > [data-view-stage="active"]');
    await page.locator('button[data-nav-key="projects"]').click();
    await expect(activeStage).toContainText("clean-app", { timeout: 10_000 });
    await assertViewportGeometry(page, "lane1 projects list");

    const plainRow = activeStage.locator(".ui-table-row[role='row']").filter({ hasText: "plain-app" }).first();
    if (!(await plainRow.isVisible().catch(() => false))) {
      const idleExpandBtn = activeStage
        .locator("[role='rowgroup']")
        .filter({ hasText: "闲置超过 30 天" })
        .locator('button[aria-label="展开分组"]')
        .first();
      await expect(idleExpandBtn).toBeVisible({ timeout: 5_000 });
      await idleExpandBtn.click();
    }
    await expect(activeStage).toContainText("plain-app", { timeout: 10_000 });
    await expect(plainRow).toBeVisible({ timeout: 5_000 });
    await plainRow.click();

    const rightPane = page.locator(".right-workbench-pane");
    await expect(rightPane).toBeVisible({ timeout: 10_000 });
    await assertViewportGeometry(page, "lane1 projects right pane open");

    const svcRow = rightPane
      .locator(".ui-table-row[role='row']")
      .filter({ has: page.locator("button", { hasText: /^编辑$/ }) })
      .first();
    await expect(svcRow).toBeVisible({ timeout: 8_000 });
    await svcRow.hover();
    const editSvcBtn = svcRow.locator("button:visible").filter({ hasText: /^编辑$/ }).first();
    await expect(editSvcBtn).toBeVisible({ timeout: 8_000 });
    await editSvcBtn.click();

    const portInput = rightPane.locator('input[aria-label="服务端口"]');
    await expect(portInput).toBeVisible({ timeout: 8_000 });
    const origPort = fixtures.service_port;
    const patchedPort = origPort + 11;
    await portInput.fill(String(patchedPort));

    const savePatchBtn = rightPane.locator("button:visible").filter({ hasText: "保存增量修改" }).first();
    await expect(savePatchBtn).toBeEnabled({ timeout: 5_000 });
    await savePatchBtn.click();
    await expect(savePatchBtn).toBeHidden({ timeout: 10_000 });

    const plainTomlPath = path.join(session.dataDir, "managed", "projects", "plain-app.toml");
    const patchedToml = fs.readFileSync(plainTomlPath, "utf8");
    expect(patchedToml).toContain(`port = ${patchedPort}`);
    expect(patchedToml).toContain("command =");
    expect(patchedToml).toContain("sandbox-postgres");

    const patchJournal = session
      .listJournals()
      .find((j) => j.status === "committed" && j.steps.some((s) => s.kind === "managed_service_patch" || s.kind === "config_file"));
    expect(patchJournal).toBeTruthy();
    expect(patchJournal!.undoable).toBe(true);

    const rbRes = session.cli(["rollback", "--op", patchJournal!.operation_id, "--confirmed"]);
    expect(rbRes.code).toBe(0);
    const rolledBack = session.listJournals().find((j) => j.operation_id === patchJournal!.operation_id);
    expect(rolledBack?.status).toBe("rolled_back");
    expect(fs.readFileSync(plainTomlPath, "utf8")).toContain(`port = ${origPort}`);

    // 3. 在沙箱 clean-app 内由 UI 触发受管 Worktree 创建 -> CLI/磁盘对账 -> 安全拦截 -> UI 删除进回收站
    const worktreeRoot = path.join(path.dirname(cleanProj!.local_path), ".berth-worktrees");
    fs.writeFileSync(path.join(cleanProj!.local_path, ".env"), "PORT=3000\nSANDBOX=1\n", "utf8");

    const cleanRow = activeStage.locator(".ui-table-row[role='row']").filter({ hasText: "clean-app" }).first();
    if (!(await cleanRow.isVisible().catch(() => false))) {
      const idleExpandBtn = activeStage
        .locator("[role='rowgroup']")
        .filter({ hasText: "闲置超过 30 天" })
        .locator('button[aria-label="展开分组"]')
        .first();
      if (await idleExpandBtn.isVisible().catch(() => false)) {
        await idleExpandBtn.click();
      }
    }
    await expect(cleanRow).toBeVisible({ timeout: 5_000 });
    await cleanRow.click();
    await expect(rightPane).toContainText("clean-app", { timeout: 10_000 });

    const gitTabBtn = rightPane.locator("button:visible, [role='tab']:visible").filter({ hasText: /^Git$/ }).first();
    await expect(gitTabBtn).toBeVisible({ timeout: 8_000 });
    await gitTabBtn.click();
    await expect(rightPane.locator(".pj-git-frame")).toBeVisible({ timeout: 10_000 });

    const compactWtTab = rightPane
      .locator(".pj-git-compact-nav [role='tab']:visible")
      .filter({ hasText: /^工作树/ })
      .first();
    if (await compactWtTab.isVisible().catch(() => false)) {
      await compactWtTab.click();
    } else {
      const wtSideBtn = rightPane
        .locator(".pj-git-side-group")
        .filter({ hasText: "工作树" })
        .locator("button:visible")
        .first();
      await expect(wtSideBtn).toBeVisible({ timeout: 8_000 });
      await wtSideBtn.click();
    }

    const wtBranchInput = rightPane.locator('input[aria-label="新工作树分支名"]');
    const wtSlugInput = rightPane.locator('input[aria-label="目录代号（可选）"]');
    await expect(wtBranchInput).toBeVisible({ timeout: 8_000 });
    await wtBranchInput.fill("feat/lane1-slot");
    await wtSlugInput.fill("lane1-slot");
    const createWtBtn = rightPane.locator("button:visible").filter({ hasText: "创建工作树" }).first();
    await expect(createWtBtn).toBeEnabled({ timeout: 5_000 });
    await createWtBtn.click();
    await expect(rightPane).toContainText("feat/lane1-slot", { timeout: 15_000 });

    const wtListCli = session.cli<Array<{ id?: string; slug?: string; path?: string; slot?: number }>>([
      "worktree",
      "list",
      cleanProj!.local_path,
    ]);
    const createdWt = (wtListCli.data ?? []).find((w) => w.slug === "lane1-slot");
    expect(createdWt).toBeTruthy();
    const wtPath = createdWt!.path ?? "";
    expect(wtPath).toBeTruthy();
    expect(createdWt!.id).toBeTruthy();
    expect(path.resolve(wtPath).toLowerCase()).toContain(path.resolve(worktreeRoot).toLowerCase());
    expect(fs.existsSync(path.join(wtPath, ".env"))).toBe(true);

    // 继承复制的 .env 使 worktree 存在未跟踪改动：CLI（即使带 --force）与 UI 移除都必须按安全护栏拦截
    const blockedRm = session.cli(["worktree", "remove", cleanProj!.local_path, "--path", wtPath, "--force", "--confirmed"], {
      allowFailure: true,
    });
    expect(blockedRm.exit_code).not.toBe(0);
    expect(blockedRm.error).toContain("已拦截删除");

    const slotRow = rightPane.locator(".ui-table-row[role='row']").filter({ hasText: "lane1-slot" }).first();
    await expect(slotRow).toBeVisible({ timeout: 8_000 });
    await slotRow.hover();
    const deleteWtBtn = slotRow.locator("button:visible").filter({ hasText: /^删除$/ }).first();
    await expect(deleteWtBtn).toBeVisible({ timeout: 8_000 });
    await deleteWtBtn.click();

    const rmDialog = page.locator('[role="dialog"]:not([inert])');
    await expect(rmDialog).toBeVisible({ timeout: 5_000 });
    await session.expectBackendRejection(async () => {
      await rmDialog.locator("button").filter({ hasText: "删除工作树" }).click();
      await expect(rmDialog).toBeHidden({ timeout: 5_000 });
      await expect(rightPane).toContainText("已拦截删除", { timeout: 8_000 });
    });

    // 清理 .env 后，由 UI 弹窗触发安全移除并核对移入 sandbox-trash + Journal + OTel trace
    fs.rmSync(path.join(wtPath, ".env"), { force: true });
    await slotRow.hover();
    await deleteWtBtn.click();
    await expect(rmDialog).toBeVisible({ timeout: 5_000 });
    await rmDialog.locator("button").filter({ hasText: "删除工作树" }).click();
    await expect(rmDialog).toBeHidden({ timeout: 12_000 });
    await expect(slotRow).toBeHidden({ timeout: 12_000 });
    await expect.poll(() => fs.existsSync(wtPath), { timeout: 12_000 }).toBe(false);
    const trashDir = path.join(session.dataDir, "sandbox-trash");
    await expect.poll(() => fs.existsSync(trashDir) && fs.readdirSync(trashDir).length > 0, { timeout: 10_000 }).toBe(true);

    // 4 路对账：Journal 与 OTel trace 必须关联到具体 trace_id 与 span 文件
    session.expectCorrelatedTrace({ journalStepKind: "git_worktree_add" });
    session.expectCorrelatedTrace({ journalStepKind: "git_worktree_remove" });
  } finally {
    await session.close();
  }
});
