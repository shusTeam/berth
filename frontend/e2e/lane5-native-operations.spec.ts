import path from "node:path";
import { expect, test } from "@playwright/test";
import type { lockprobe_LockInspectResult } from "../src/api/types.gen";
import { assertViewportGeometry, startSandboxSession } from "./sandboxHarness";

test("桌面沙箱流式扫描、文件锁预写日志及窗口渲染档", async ({}, testInfo) => {
  const session = await startSandboxSession("native-operations");
  try {
    const { page } = session;
    const target = path.join(session.dataDir, "sandbox-fast-scan", "locked.txt");
    const fixturePID = session.readFixtures().wild_pid;
    expect(fixturePID).toBeGreaterThan(0);

    const inspection = session.cli<lockprobe_LockInspectResult>(["inspect", "lock", target, "--os-probe"]);
    expect(inspection.result.tier).toBe("os_rm");
    const fixtureHolder = inspection.result.holders.find((holder) => holder.pid === fixturePID);
    expect(fixtureHolder).toBeTruthy();
    expect(fixtureHolder?.create_time).toBeGreaterThan(0);
    expect(fixtureHolder?.exe_path).toBeTruthy();
    const holderIdentity = {
      pid: fixtureHolder!.pid,
      create_time: fixtureHolder!.create_time!,
      exe: fixtureHolder!.exe_path,
    };

    const denied = await session.expectBackendRejection(() => page.evaluate(async ({ target, holderIdentity }) => {
      const runtimePath = "/wails/runtime.js";
      const { Call } = await import(runtimePath);
      try {
        await Call.ByName("berth/internal/desktop.Service.UnlockFileHolders", target, [holderIdentity], false);
        return false;
      } catch {
        return true;
      }
    }, { target, holderIdentity }));
    expect(denied).toBe(true);

    const checked = await page.evaluate(async ({ target, holderIdentity }) => {
      const runtimePath = "/wails/runtime.js";
      const { Call, Events } = await import(runtimePath);
      const call = (method: string, ...args: unknown[]) => Call.ByName("berth/internal/desktop.Service." + method, ...args);
      const events: string[] = [];
      const stopProgress = Events.On("space:fast_scan:progress", () => { events.push("progress"); });
      let stopDone: undefined | (() => void);
      const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("未收到扫描终态事件")), 5000);
        stopDone = Events.On("space:fast_scan:done", (event: { data: unknown }) => {
          clearTimeout(timer);
          events.push("done");
          resolve(event.data);
        });
      });
      const started = await call("StartFastSpaceScan", "", 2, 5, true);
      const terminal = await done;
      stopDone?.();
      stopProgress();
      const snapshot = await call("GetFastSpaceScan", started.scan_id);

      const unlock = await call("UnlockFileHolders", target, [holderIdentity], true);

      let stopRenderTier: undefined | (() => void);
      const tier = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("未收到窗口渲染档事件")), 5000);
        stopRenderTier = Events.On("appearance:render_tier", (event: { data: unknown }) => {
          clearTimeout(timer);
          resolve(event.data);
        });
      });
      await call("SetWindowRenderTier", "low");
      const appearanceEvent = await tier;
      stopRenderTier?.();
      return { started, terminal, snapshot, events, unlock, appearanceEvent, appearance: await call("GetAppearance") };
    }, { target, holderIdentity });

    expect(checked.events).toEqual(["progress", "done"]);
    expect(checked.terminal).toMatchObject({ scan_id: checked.started.scan_id });
    expect(checked.snapshot).toMatchObject({ status: "completed", scan_id: checked.started.scan_id });
    expect(checked.unlock.outcomes).toEqual([{ pid: fixturePID, status: "stopped", operation_id: expect.any(String) }]);
    const entry = session.listJournals().find((journal) => journal.operation_id === checked.unlock.outcomes[0].operation_id);
    expect(entry).toMatchObject({ status: "committed", steps: [{ kind: "lock_holder_stop", status: "committed" }] });
    expect(checked.appearanceEvent).toEqual({ render_tier: "low", effective: "low" });
    expect(checked.appearance.render_tier).toBe("low");

    await page.locator('button[data-nav-key="settings"]').click();
    await assertViewportGeometry(page, "低功耗窗口");
    await page.screenshot({ path: testInfo.outputPath("render-tier-low.png") });
  } finally {
    await session.close();
  }
});
