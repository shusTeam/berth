/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdaterSnapshot } from "../../api/types";
import { applyLocalePref } from "../../i18n";
import { createStrictDesktopMock } from "../../test/strictBridgeMock";
import { UpdaterWindowApp } from "./UpdaterWindowApp";

function baseSnapshot(overrides: Partial<UpdaterSnapshot> = {}): UpdaterSnapshot {
  return {
    state: "available",
    current_version: "0.1.0-rc.1",
    commit: "abc123def456",
    platform: "windows",
    arch: "amd64",
    repository: "shusTeam/berth",
    effective_channel: "rc",
    has_public_key: true,
    prefs: {
      channel: "auto",
      auto_check: true,
      last_checked_at: "2026-12-03T12:00:00Z",
    },
    preflight: {
      can_update: true,
    },
    release: {
      version: "0.1.0-rc.2",
      channel: "rc",
      name: "Berth 0.1.0-rc.2",
      notes: "## Changelog\n- Safe **markdown** update\n- <script>alert(1)</script>",
      published_at: "2026-12-03T12:00:00Z",
      filename: "Berth-0.1.0-rc.2-windows-amd64.zip",
      size: 24 * 1024 * 1024,
      release_url: "https://github.com/shusTeam/berth/releases/tag/v0.1.0-rc.2",
      source: "GitHub Releases",
      verified: true,
    },
    managed_services_count: 0,
    mac_cli: { supported: false, installed: false },
    ...overrides,
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("UpdaterWindowApp", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    applyLocalePref("zh-CN", { persist: false });
  });

  it("renders checking and up-to-date states with skipped version restore", async () => {
    let currentSnap = baseSnapshot({ state: "checking", release: undefined });
    const mock = createStrictDesktopMock({
      handlers: {
        GetUpdaterSnapshot: () => currentSnap,
        ResizeUpdaterWindow: () => undefined,
        ClearSkippedUpdateVersion: () => {
          currentSnap = baseSnapshot({ state: "up-to-date", release: undefined, prefs: { channel: "auto", auto_check: true } });
          return currentSnap;
        },
        CheckForAppUpdate: () => currentSnap,
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<UpdaterWindowApp initialSnapshot={currentSnap} />);
        await flush();
      });
      expect(host.textContent).toContain("正在检查 GitHub Release");
      expect(host.textContent).toContain("v0.1.0-rc.1");
      expect(mock.call).toHaveBeenCalledWith("ResizeUpdaterWindow", [365, 205]);

      const skippedSnap = baseSnapshot({
        state: "up-to-date",
        release: undefined,
        prefs: { channel: "auto", auto_check: true, skipped_version: "0.1.0-rc.2" },
      });
      await act(async () => {
        root.render(<UpdaterWindowApp initialSnapshot={skippedSnap} />);
        await flush();
      });
      expect(host.textContent).toContain("已是最新版本");
      expect(host.textContent).toContain("v0.1.0-rc.2");
      const restoreBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("恢复提醒"),
      );
      expect(restoreBtn).toBeTruthy();

      await act(async () => {
        restoreBtn?.click();
        await flush();
      });
      expect(mock.call).toHaveBeenCalledWith("ClearSkippedUpdateVersion", []);
      expect(mock.call).toHaveBeenCalledWith("CheckForAppUpdate", [false]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("renders release notes safely without script injection, handles macOS preflight block, and invokes skip/download/cancel/restart", async () => {
    const mock = createStrictDesktopMock({
      handlers: {
        ResizeUpdaterWindow: () => undefined,
        CloseToolWindow: () => undefined,
        DownloadAppUpdate: () => undefined,
        CancelAppUpdateDownload: () => undefined,
        RestartToApplyUpdate: () => undefined,
        SkipAppUpdateVersion: () => baseSnapshot({ state: "up-to-date", release: undefined }),
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      const blockedMac = baseSnapshot({
        platform: "darwin",
        preflight: {
          can_update: false,
          reason_code: "translocated",
          message: "Please move Berth.app to /Applications before updating.",
        },
      });

      await act(async () => {
        root.render(<UpdaterWindowApp initialSnapshot={blockedMac} />);
        await flush();
      });

      expect(host.querySelector("script")).toBeNull();
      expect(host.textContent).toContain("<script>alert(1)</script>");
      expect(host.textContent).toContain("Please move Berth.app to /Applications before updating.");
      const dlBtnBlocked = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("下载并校验"),
      );
      expect(dlBtnBlocked?.disabled).toBe(true);

      await act(async () => {
        mock.emit("updater:state", baseSnapshot({ state: "available" }));
        await flush();
      });
      const dlBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("下载并校验"),
      );
      expect(dlBtn?.disabled).toBe(false);
      await act(async () => {
        dlBtn?.click();
        await flush();
      });
      expect(mock.call).toHaveBeenCalledWith("DownloadAppUpdate", ["0.1.0-rc.2", true]);

      await act(async () => {
        mock.emit(
          "updater:state",
          baseSnapshot({
            state: "downloading",
            progress: { written: 12 * 1024 * 1024, total: 24 * 1024 * 1024, rate: 2 * 1024 * 1024, percent: 50 },
          }),
        );
        await flush();
      });
      expect(host.textContent).toContain("50%");
      const cancelBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("取消下载"),
      );
      await act(async () => {
        cancelBtn?.click();
        await flush();
      });
      expect(mock.call).toHaveBeenCalledWith("CancelAppUpdateDownload", []);

      await act(async () => {
        mock.emit("updater:state", baseSnapshot({ state: "verifying" }));
        await flush();
      });
      expect(host.textContent).toContain("正在校验完整性与签名");

      await act(async () => {
        applyLocalePref("en-US");
        mock.emit("updater:state", baseSnapshot({ state: "ready", managed_services_count: 3 }));
        await flush();
      });
      expect(host.textContent).toContain("3 managed services are running");
      const restartBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("Restart & Update"),
      );
      expect(restartBtn).toBeTruthy();
      await act(async () => {
        restartBtn?.click();
        await flush();
      });
      expect(mock.call).toHaveBeenCalledWith("RestartToApplyUpdate", [true]);

      await act(async () => {
        mock.emit("updater:state", baseSnapshot({ state: "error", error: "network failure", error_stage: "download" }));
        await flush();
      });
      expect(host.textContent).toContain("network failure");
      const retryBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("Retry"),
      );
      expect(retryBtn).toBeTruthy();

      await act(async () => {
        applyLocalePref("zh-CN");
        mock.emit("updater:state", baseSnapshot({ state: "available" }));
        await flush();
      });
      const skipBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("跳过此版本"),
      );
      expect(skipBtn).toBeTruthy();
      await act(async () => {
        skipBtn?.click();
        await flush();
      });
      expect(mock.call).toHaveBeenCalledWith("SkipAppUpdateVersion", ["0.1.0-rc.2"]);
      expect(mock.call).toHaveBeenCalledWith("CloseToolWindow", ["updater"]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("clears stale RC download button immediately when channel switches to stable idle state", async () => {
    const mock = createStrictDesktopMock({
      handlers: {
        ResizeUpdaterWindow: () => undefined,
        CheckForAppUpdate: () =>
          baseSnapshot({
            state: "up-to-date",
            effective_channel: "stable",
            prefs: { channel: "stable", auto_check: true },
            release: undefined,
          }),
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<UpdaterWindowApp initialSnapshot={baseSnapshot({ state: "available" })} />);
        await flush();
      });
      expect(host.textContent).toContain("下载并校验");
      expect(host.textContent).toContain("v0.1.0-rc.2");

      await act(async () => {
        mock.emit(
          "updater:state",
          baseSnapshot({
            state: "idle",
            effective_channel: "stable",
            prefs: { channel: "stable", auto_check: true },
            release: undefined,
          }),
        );
        await flush();
      });

      expect(host.textContent).not.toContain("下载并校验");
      expect(host.textContent).not.toContain("v0.1.0-rc.2");
      expect(host.textContent).toContain("准备就绪");
      expect(host.textContent).toContain("正式版");
      expect(host.textContent).not.toContain("正在检查 GitHub Release");
      expect(mock.call).not.toHaveBeenCalledWith("DownloadAppUpdate", expect.anything());
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
