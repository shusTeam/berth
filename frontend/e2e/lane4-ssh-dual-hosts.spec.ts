import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { assertViewportGeometry, selectSubTab, startSandboxSession } from "./sandboxHarness";

test("Lane 4 · 双沙箱 sshd 全栈闭环：prod/target 探针、强制确认、30 分钟会话授权、SFTP 备份与异机迁移", async () => {
  const session = await startSandboxSession("lane4");
  try {
    const { page, fixtures } = session;
    expect(fixtures.ssh_prod_port).toBeGreaterThan(0);
    expect(fixtures.ssh_target_port).toBeGreaterThan(0);

    // 1. CLI 探针直连双环回沙箱 sshd (`sandbox-vps-prod` & `sandbox-vps-target`)
    const hostsRes = session.cli<Array<{ id: string; env_tag?: string; port: number }>>(["ssh", "list"]);
    const hosts = Array.isArray(hostsRes.data) ? hostsRes.data : [];
    expect(hosts.some((h) => h.id === "sandbox-vps-prod")).toBe(true);
    expect(hosts.some((h) => h.id === "sandbox-vps-target")).toBe(true);

    const prodInspect = session.cli(["inspect", "ssh", "sandbox-vps-prod", "--probe"]);
    expect(prodInspect.code).toBe(0);

    const prodTest = session.cli<{ reachable: boolean }>(["ssh", "test", "sandbox-vps-prod"]);
    expect(prodTest.data.reachable).toBe(true);

    // 未传 --confirmed 时后端必须严格拦截 prod 与 non-approved 执行
    const unconfirmedExec = session.cli(["ssh", "exec", "sandbox-vps-prod", "--cmd", "uname -a"], {
      allowFailure: true,
    });
    expect(unconfirmedExec.code).not.toBe(0);

    // 2. UI 切换到「远程主机」展示双节点并打开沙箱生产节点右侧详情测试命令确认拦截
    await session.resizeNativeWindow(1441, 861);
    await page.locator('button[data-nav-key="hosts"]').click();
    await expect(page.locator("main")).toContainText("沙箱生产节点 (prod)", { timeout: 15_000 });
    await expect(page.locator("main")).toContainText("沙箱预发节点 (target)");
    await assertViewportGeometry(page, "lane4 hosts library");

    const prodRow = page.locator(".ui-rack-unit, [role='row']").filter({ hasText: "沙箱生产节点 (prod)" }).first();
    await prodRow.click();
    const rightPane = page.locator(".right-workbench-pane");
    await expect(rightPane).toBeVisible({ timeout: 10_000 });
    await expect(rightPane).toContainText("沙箱生产节点 (prod)");
    await assertViewportGeometry(page, "lane4 hosts right pane");

    // 在独立主机全栈窗（view=host）核对唯一 8 页签检查器（无旧“文件 / 命令与终端”平行页签）并关闭
    const popoutHostBtn = page.locator('button[aria-label*="在独立窗口打开"]').first();
    await expect(popoutHostBtn).toBeVisible({ timeout: 5_000 });
    await popoutHostBtn.click();
    const hostPage = await session.findToolPage((u) => u.includes("view=host"), 10_000);
    await expect(hostPage.locator("body")).toContainText("沙箱生产节点 (prod)", { timeout: 10_000 });
    const inspectorTabsBar = hostPage.locator(".hs-inspector-tabs-bar");
    await expect(inspectorTabsBar).toBeVisible({ timeout: 5_000 });
    await expect(inspectorTabsBar).toContainText("概况");
    await expect(inspectorTabsBar).toContainText("容器与编排");
    await expect(inspectorTabsBar).not.toContainText("命令与终端");

    const closeHostWinBtn = hostPage.locator('button[aria-label="关闭窗口"]').first();
    await expect(closeHostWinBtn).toBeVisible({ timeout: 5_000 });
    await closeHostWinBtn.click();
    await expect.poll(() => hostPage.isClosed(), { timeout: 5_000 }).toBe(true);

    // 3. 在统一「会话」工作台验证：伴随运维快捷命令（prod 强制确认）+ 切「仅文件」双栏 SFTP 编辑与 .berth-bak 对账
    const targetRemoteFile = path.join(session.dataDir, "sandbox-remote", "target", "lane4-sftp.conf");
    const targetRemoteBak = path.join(session.dataDir, "sandbox-remote", "target", "lane4-sftp.conf.berth-bak");
    const sftpWrite1 = session.cli([
      "ssh",
      "write",
      "sandbox-vps-target",
      "/lane4-sftp.conf",
      "--content",
      "server_name v1;\n",
      "--confirmed",
    ]);
    expect(sftpWrite1.code).toBe(0);

    await selectSubTab(page, "会话");
    const workbench = page.locator("main .hs-keepalive-layer .hs-workbench-shell");
    await expect(workbench).toBeVisible({ timeout: 10_000 });
    await assertViewportGeometry(page, "lane4 hosts sessions");

    // 3a. 伴随侧栏切到「运维」，快捷命令在 prod 主机触发强制确认弹窗
    const opsSideTab = workbench.locator('.hs-workbench-side [role="tab"]').filter({ hasText: /^运维$/ }).first();
    await expect(opsSideTab).toBeVisible({ timeout: 8_000 });
    await opsSideTab.click();

    const quickCmdInput = workbench.locator('input[aria-label="工作台快捷远程命令"]');
    await expect(quickCmdInput).toBeVisible({ timeout: 8_000 });
    await quickCmdInput.fill("uname -a");
    await workbench.locator('.hs-workbench-side button:visible').filter({ hasText: /^执行$/ }).first().click();

    const confirmDlg = page.locator('[role="dialog"]:not([inert])');
    await expect(confirmDlg).toBeVisible({ timeout: 8_000 });
    await expect(confirmDlg).toContainText("在生产主机执行");
    await confirmDlg.locator("button").filter({ hasText: "只这一次" }).click();
    await expect(workbench.locator(".hs-workbench-side pre.log-terminal")).toContainText("sandbox-vps-prod", {
      timeout: 10_000,
    });

    // 3b. 切换到会话工作台「仅文件」模式，触发双栏 SFTP 远端编辑保存并生成 .berth-bak 备份 + CLI/磁盘对账
    const filesLayoutTab = workbench.locator('.hs-workbench-bar [role="tab"]').filter({ hasText: /^仅文件$/ }).first();
    await expect(filesLayoutTab).toBeVisible({ timeout: 5_000 });
    await filesLayoutTab.click();

    const sftpStage = workbench.locator(".hs-workbench-sftp-wrap");
    await expect(sftpStage).toContainText(/远端目录|双栏 SFTP/, { timeout: 10_000 });
    await assertViewportGeometry(page, "lane4 hosts sessions sftp");

    const hostSelectBtn = sftpStage.locator('button[aria-label="选择目标远程主机"]');
    await expect(hostSelectBtn).toBeVisible({ timeout: 8_000 });
    await hostSelectBtn.click();
    await page.locator('[role="option"]').filter({ hasText: "沙箱预发节点 (target)" }).first().click();

    const sftpRow = sftpStage.locator(".hs-sftp-row").filter({ hasText: "lane4-sftp.conf" }).first();
    await expect(sftpRow).toBeVisible({ timeout: 10_000 });
    await sftpRow.click();
    await sftpStage.locator("button:visible").filter({ hasText: /^编辑$/ }).first().click();

    const editorArea = sftpStage.locator('textarea[aria-label="双栏远端文件编辑"]');
    await expect(editorArea).toBeVisible({ timeout: 8_000 });
    await editorArea.fill("server_name v2-from-ui;\n");
    await sftpStage.locator("button:visible").filter({ hasText: "备份并保存" }).first().click();
    await expect(editorArea).toBeHidden({ timeout: 10_000 });

    await expect.poll(() => fs.existsSync(targetRemoteFile), { timeout: 10_000 }).toBe(true);
    expect(fs.readFileSync(targetRemoteFile, "utf8")).toContain("server_name v2-from-ui;");
    expect(fs.existsSync(targetRemoteBak)).toBe(true);
    expect(fs.readFileSync(targetRemoteBak, "utf8")).toContain("server_name v1;");
    const cliLs = session.cli(["ssh", "ls", "sandbox-vps-target", "."]);
    expect(JSON.stringify(cliLs.data)).toContain("lane4-sftp.conf");

    // 4. 30 分钟会话免审授权生命周期闭环验证：授权前拦截 -> 授权后免 --confirmed 放行 -> 撤销后再次拦截
    const beforeGrant = session.cli(["ssh", "exec", "sandbox-vps-target", "--cmd", "uname -a"], {
      allowFailure: true,
    });
    expect(beforeGrant.code).not.toBe(0);

    const grant = session.cli([
      "ssh",
      "session",
      "grant",
      "--host",
      "sandbox-vps-target",
      "--minutes",
      "30",
      "--confirmed",
    ]);
    expect(grant.code).toBe(0);

    const duringGrant = session.cli<{ output?: string }>([
      "ssh",
      "exec",
      "sandbox-vps-target",
      "--cmd",
      "uname -a",
    ]);
    expect(duringGrant.code).toBe(0);
    expect(duringGrant.data?.output ?? "").toContain("sandbox-vps-target");

    const revoke = session.cli(["ssh", "session", "revoke", "--host", "sandbox-vps-target"]);
    expect(revoke.code).toBe(0);

    const afterRevoke = session.cli(["ssh", "exec", "sandbox-vps-target", "--cmd", "uname -a"], {
      allowFailure: true,
    });
    expect(afterRevoke.code).not.toBe(0);

    // 5. 正式跨主机整机/容器栈零停机迁移入口与双端范围授权验证
    const seedMarker = session.cli([
      "ssh",
      "write",
      "sandbox-vps-prod",
      "/srv/stacks/web/migrate-marker.txt",
      "--content",
      "from-prod-migrate-v1\n",
      "--confirmed",
    ]);
    expect(seedMarker.code).toBe(0);

    const migInspect = session.cli<{ stacks?: Array<{ dir: string }> }>(["inspect", "ssh-migrate", "sandbox-vps-prod"]);
    expect(migInspect.code).toBe(0);
    expect(JSON.stringify(migInspect.data)).toContain("/srv/stacks/web");

    const migratedMarker = path.join(session.dataDir, "sandbox-remote", "target", "srv", "stacks", "web", "migrate-marker.txt");
    expect(fs.existsSync(migratedMarker)).toBe(false);

    // 5a. 仅授予源端 sandbox-vps-prod 授权时，不带 --confirmed 执行跨机迁移必须被拦截且目标机无迁移产物
    const grantProdOnly = session.cli([
      "ssh",
      "session",
      "grant",
      "--host",
      "sandbox-vps-prod",
      "--minutes",
      "5",
      "--confirmed",
    ]);
    expect(grantProdOnly.code).toBe(0);

    const singleGrantedMig = session.cli(
      [
        "ssh",
        "migrate",
        "run",
        "--from",
        "sandbox-vps-prod",
        "--to",
        "sandbox-vps-target",
        "--mode",
        "stack",
        "--stack",
        "/srv/stacks/web",
        "--dump-db=false",
        "--smoke=false",
      ],
      { allowFailure: true },
    );
    expect(singleGrantedMig.code).not.toBe(0);
    expect(fs.existsSync(migratedMarker)).toBe(false);

    // 5b. 补齐目标端 sandbox-vps-target 授权后，双端均已覆盖，不带 --confirmed 放行迁移并核对目标机产物
    const grantTargetAlso = session.cli([
      "ssh",
      "session",
      "grant",
      "--host",
      "sandbox-vps-target",
      "--minutes",
      "5",
      "--confirmed",
    ]);
    expect(grantTargetAlso.code).toBe(0);

    const migRun = session.cli<{ run_id?: string }>([
      "ssh",
      "migrate",
      "run",
      "--from",
      "sandbox-vps-prod",
      "--to",
      "sandbox-vps-target",
      "--mode",
      "stack",
      "--stack",
      "/srv/stacks/web",
      "--dump-db=false",
      "--smoke=false",
    ]);
    expect(migRun.code).toBe(0);
    const migRunId = migRun.data?.run_id ?? "";
    expect(migRunId).toBeTruthy();

    await expect
      .poll(() => {
        const runState = session.cli<{ status?: string }>(["action", "get", "--run", migRunId]);
        if (runState.data?.status === "failed") {
          throw new Error(`ssh migrate run failed: ${JSON.stringify(runState.data)}`);
        }
        return runState.data?.status ?? "";
      }, { timeout: 15_000 })
      .toBe("succeeded");

    expect(fs.existsSync(migratedMarker)).toBe(true);
    expect(fs.readFileSync(migratedMarker, "utf8")).toContain("from-prod-migrate-v1");
    const targetRemoteCat = session.cli<{ content?: string }>([
      "ssh",
      "cat",
      "sandbox-vps-target",
      "/srv/stacks/web/migrate-marker.txt",
    ]);
    expect(targetRemoteCat.code).toBe(0);
    expect(targetRemoteCat.data?.content ?? "").toContain("from-prod-migrate-v1");

    // 5c. 撤销源端授权（仅剩目标端有效）后，不带 --confirmed 迁移必须再次被拦截，随后清理剩余授权
    const revokeProd = session.cli(["ssh", "session", "revoke", "--host", "sandbox-vps-prod"]);
    expect(revokeProd.code).toBe(0);
    const afterProdRevoke = session.cli(
      [
        "ssh",
        "migrate",
        "run",
        "--from",
        "sandbox-vps-prod",
        "--to",
        "sandbox-vps-target",
        "--mode",
        "stack",
        "--stack",
        "/srv/stacks/web",
        "--dump-db=false",
        "--smoke=false",
      ],
      { allowFailure: true },
    );
    expect(afterProdRevoke.code).not.toBe(0);
    expect(session.cli(["ssh", "session", "revoke", "--host", "sandbox-vps-target"]).code).toBe(0);

    // 6. 进程限额 & OTel 对账
    const procs = session.cli(["ssh", "procs", "sandbox-vps-target", "--sort", "cpu", "--limit", "100"]);
    expect(Array.isArray(procs.data)).toBe(true);

    // 7. OTel audit 与 trace 文件关联对账
    session.expectCorrelatedTrace({
      operationPattern: /^写入远程主机文件$/,
      stagePattern: /^sftp_write$/,
    });
    session.expectCorrelatedTrace({
      operationPattern: /^执行远程命令$/,
      stagePattern: /^ssh_exec$/,
    });
  } finally {
    await session.close();
  }
});
