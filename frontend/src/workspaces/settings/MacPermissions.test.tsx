/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MacPermissionsSnapshot, StorageWorkspaceRaw } from "../../api/types";
import { applyLocalePref } from "../../i18n";
import { BerthStoreProvider } from "../../state/BerthStoreProvider";
import { useNav } from "../../state/nav";
import { useSettingsStore } from "../../state/settings";
import { useSpace } from "../../state/space";
import { createStrictDesktopMock } from "../../test/strictBridgeMock";
import { appearanceDefaults } from "../../features/appearance/AppearanceControls";
import { SpaceWorkspace } from "../space/SpaceWorkspace";
import { SettingsWorkspace } from "./SettingsWorkspace";

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeStorageStub(usageStatus: "complete" | "permission" = "complete"): StorageWorkspaceRaw {
  return {
    volume_usage: [{ mount: "/", source: "~/.Trash", category: "trash", bytes: 0, status: usageStatus }],
    tool_caches: [],
    docker: {
      available: false,
      containers: [],
      images: [],
      volumes: [],
      build_cache: { target: "", total_bytes: 0, reclaimable_bytes: 0, in_use_count: 0, entry_count: 0 },
      notes: [],
    },
    toolchains: [],
    artifacts: [],
    tasks: [],
    preflight: { blocked: false, checks: [], software_list: [] },
    relocation_backups: [],
    placement: {
      status: "ok",
      message: "ok",
      hot_root: "/Users/dev/dev-cache",
      hot_free_gb: 200,
      min_free_gb: 50,
      ask: [],
      remind: [],
      pending_restart: [],
      disks: [{ mount: "/", media: "ssd", total_gb: 500, free_gb: 200, used_gb: 300, used_pct: 60, low_space: false }],
      flows: [],
      items: [],
      checked_at: "2026-12-03T12:00:00Z",
      cached: true,
    },
  };
}

function makeMacPermsStub(overrides: Partial<MacPermissionsSnapshot> = {}): MacPermissionsSnapshot {
  return {
    supported: true,
    platform: "darwin",
    full_disk_access: false,
    login_item_enabled: false,
    install_ready: true,
    app_bundle_path: "/Applications/Berth.app",
    items: [
      { key: "full_disk_access", status: "missing", settings_pane: "all_files" },
      { key: "files_and_folders", status: "on_demand", settings_pane: "files_and_folders" },
      { key: "local_network", status: "on_demand", settings_pane: "local_network" },
      { key: "login_items", status: "disabled", settings_pane: "login_items" },
      { key: "app_location", status: "granted", settings_pane: "security" },
    ],
    ...overrides,
  };
}

describe("macOS permissions panel & space guidance", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
    localStorage.clear();
    applyLocalePref("zh-CN", { persist: false });
  });

  it("renders macOS permissions panel on darwin, opens System Settings panes, and switches locale", async () => {
    const perms = makeMacPermsStub();
    const mock = createStrictDesktopMock({
      includeBaseStoreHandlers: true,
      allowUnhandledBackendMethod: true,
      handlers: {
        GetMacPermissions: () => perms,
        OpenMacSystemSettings: () => undefined,
        GetUpdaterSnapshot: () => ({
          state: "up-to-date",
          current_version: "0.1.0-rc.1",
          commit: "abc1234",
          platform: "darwin",
          arch: "arm64",
          repository: "shusTeam/berth",
          effective_channel: "rc",
          has_public_key: true,
          prefs: { channel: "auto", auto_check: true },
          preflight: { can_update: true },
          managed_services_count: 0,
          mac_cli: { supported: true, installed: false, candidate: "/usr/local/bin/berth" },
        }),
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    let setTabFn: ((tab: "startup") => void) | null = null;
    let refreshSyncFn: ((fresh?: boolean) => Promise<void>) | null = null;
    function Harness() {
      const nav = useNav();
      const settings = useSettingsStore();
      setTabFn = (tab) => nav.setSettingsTab(tab);
      refreshSyncFn = settings.refreshSync;
      return (
        <SettingsWorkspace
          appearance={appearanceDefaults}
          themeMode="light"
          onThemeModeChange={() => undefined}
          onAppearanceChange={() => undefined}
          onWallpaperChange={() => undefined}
        />
      );
    }

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <Harness />
        </BerthStoreProvider>,
      );
      await flush();
    });
    await act(async () => {
      setTabFn?.("startup");
      await refreshSyncFn?.(true);
      await flush();
    });

    expect(host.textContent).toContain("macOS 系统权限与集成");
    expect(host.textContent).toContain("完全磁盘访问权限");
    expect(host.textContent).toContain("未授权");

    const openBtns = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter((b) =>
      b.textContent?.includes("前往系统设置"),
    );
    expect(openBtns.length).toBeGreaterThanOrEqual(5);

    await act(async () => {
      openBtns[0].click();
      await flush();
    });
    expect(mock.call).toHaveBeenCalledWith("OpenMacSystemSettings", ["all_files"]);

    await act(async () => {
      applyLocalePref("en-US");
      await flush();
    });
    expect(host.textContent).toContain("macOS Permissions & Integration");
    expect(host.textContent).toContain("Full Disk Access");
    expect(host.textContent).toContain("Not Granted");
  });

  it("hides macOS permissions panel when unsupported (Windows)", async () => {
    const mock = createStrictDesktopMock({
      includeBaseStoreHandlers: true,
      allowUnhandledBackendMethod: true,
      handlers: {
        GetMacPermissions: () => ({
          supported: false,
          platform: "windows",
          full_disk_access: false,
          login_item_enabled: false,
          install_ready: true,
        }),
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    let setTabFn: ((tab: "startup") => void) | null = null;
    let refreshSyncFn: ((fresh?: boolean) => Promise<void>) | null = null;
    function Harness() {
      const nav = useNav();
      const settings = useSettingsStore();
      setTabFn = (tab) => nav.setSettingsTab(tab);
      refreshSyncFn = settings.refreshSync;
      return (
        <SettingsWorkspace
          appearance={appearanceDefaults}
          themeMode="light"
          onThemeModeChange={() => undefined}
          onAppearanceChange={() => undefined}
          onWallpaperChange={() => undefined}
        />
      );
    }

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <Harness />
        </BerthStoreProvider>,
      );
      await flush();
    });
    await act(async () => {
      setTabFn?.("startup");
      await refreshSyncFn?.(true);
      await flush();
    });

    expect((host.textContent ?? "").trim().length).toBeGreaterThan(0);
    expect(host.textContent).not.toContain("macOS 系统权限与集成");
    expect(host.textContent).not.toContain("macOS Permissions & Integration");
  });

  it("shows non-blocking Full Disk Access hint in SpaceWorkspace when permission scan gaps exist", async () => {
    const perms = makeMacPermsStub({ full_disk_access: false });
    const storageStub = makeStorageStub("permission");
    const mock = createStrictDesktopMock({
      includeBaseStoreHandlers: true,
      allowUnhandledBackendMethod: true,
      handlers: {
        GetMacPermissions: () => perms,
        GetStorageWorkspace: () => storageStub,
        GetVolumeOverview: () => storageStub.placement.disks,
        OpenMacSystemSettings: () => undefined,
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    let refreshStorageFn: ((fresh?: boolean) => Promise<unknown>) | null = null;
    function SpaceHarness() {
      const space = useSpace();
      refreshStorageFn = space.refreshStorage;
      return <SpaceWorkspace />;
    }

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <SpaceHarness />
        </BerthStoreProvider>,
      );
      await flush();
    });
    await act(async () => {
      await refreshStorageFn?.(true);
      await flush();
    });

    expect(host.textContent).toContain("部分受保护目录统计受限");
    const grantBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("前往授权"),
    );
    expect(grantBtn).toBeTruthy();

    await act(async () => {
      grantBtn?.click();
      await flush();
    });
    expect(mock.call).toHaveBeenCalledWith("OpenMacSystemSettings", ["all_files"]);
  });

  it("blocks macOS CLI install button and shows conflict description when target path is occupied", async () => {
    const mock = createStrictDesktopMock({
      includeBaseStoreHandlers: true,
      allowUnhandledBackendMethod: true,
      handlers: {
        GetMacPermissions: () => makeMacPermsStub(),
        GetUpdaterSnapshot: () => ({
          state: "up-to-date",
          current_version: "0.1.0-rc.1",
          commit: "abc1234",
          platform: "darwin",
          arch: "arm64",
          repository: "shusTeam/berth",
          effective_channel: "rc",
          has_public_key: true,
          prefs: { channel: "auto", auto_check: true },
          preflight: { can_update: true },
          managed_services_count: 0,
          mac_cli: {
            supported: true,
            installed: false,
            candidate: "/usr/local/bin/berth",
            conflict: true,
            conflict_path: "/usr/local/bin/berth",
            conflict_kind: "symlink",
            conflict_target: "/opt/homebrew/bin/berth",
          },
        }),
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    let setTabFn: ((tab: "startup") => void) | null = null;
    let refreshSyncFn: ((fresh?: boolean) => Promise<void>) | null = null;
    function Harness() {
      const nav = useNav();
      const settings = useSettingsStore();
      setTabFn = (tab) => nav.setSettingsTab(tab);
      refreshSyncFn = settings.refreshSync;
      return (
        <SettingsWorkspace
          appearance={appearanceDefaults}
          themeMode="light"
          onThemeModeChange={() => undefined}
          onAppearanceChange={() => undefined}
          onWallpaperChange={() => undefined}
        />
      );
    }

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <Harness />
        </BerthStoreProvider>,
      );
      await flush();
    });
    await act(async () => {
      setTabFn?.("startup");
      await refreshSyncFn?.(true);
      await flush();
    });

    expect(host.textContent).toContain("路径已被占用");
    expect(host.textContent).toContain("/opt/homebrew/bin/berth");
    const cliBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("安装命令行工具"),
    );
    expect(cliBtn?.disabled).toBe(true);
    expect(mock.call).not.toHaveBeenCalledWith("InstallMacCLISymlink", expect.anything());
  });
});
