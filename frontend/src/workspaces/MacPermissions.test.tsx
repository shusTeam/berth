/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MacPermissionsSnapshot, StorageWorkspaceRaw, SyncWorkspaceRaw } from "../api/types";
import { applyLocalePref } from "../i18n";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";
import { appearanceDefaults } from "../ui/AppearanceControls";
import { SpaceWorkspace } from "./StorageWorkspace";
import { SettingsWorkspace } from "./SyncWorkspace";

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeSyncStub(): SyncWorkspaceRaw {
  return {
    explained: [],
    diagnostics: [],
    sync: {
      initialized: false,
      sync_dir: "/tmp/berth",
      remote_url: "",
      branch: "main",
      ahead: 0,
      behind: 0,
      dirty_files: 0,
      has_conflict: false,
      can_undo: false,
      secrets: [],
    },
    restore_plan: {
      mode: "plan",
      stages: [],
    },
    skills: { bundle_dir: "", bin_dir: "", path_injected: false, targets: [] },
    journals: [],
  };
}

function makeStorageStub(usageStatus: "complete" | "permission" = "complete"): StorageWorkspaceRaw {
  return {
    volume_usage: [
      { mount: "/", source: "~/.Trash", category: "trash", bytes: 0, status: usageStatus },
    ],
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
      disks: [
        { mount: "/", media: "ssd", total_gb: 500, free_gb: 200, used_gb: 300, used_pct: 60, low_space: false },
      ],
      flows: [],
      items: [],
      checked_at: "2026-12-03T12:00:00Z",
      cached: true,
    },
    scanned_at: "2026-12-03T12:00:00Z",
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

function setupBridge(
  macPerms: MacPermissionsSnapshot,
  storageStub: StorageWorkspaceRaw = makeStorageStub("complete"),
) {
  const call = vi.fn(async (method: string) => {
    switch (method) {
      case "GetMacPermissions":
        return macPerms;
      case "OpenMacSystemSettings":
        return null;
      case "GetHeaderSummary":
        return {
          version: "0.1.0-rc.1",
          platform: macPerms.platform,
          running_count: 0,
          unreg_count: 0,
          conflict_count: 0,
          hot_free_gb: 200,
          min_free_gb: 50,
          config_error_cnt: 0,
        };
      case "GetSyncWorkspace":
        return makeSyncStub();
      case "GetStorageWorkspace":
        return storageStub;
      case "GetUpdaterSnapshot":
        return {
          state: "up-to-date",
          current_version: "0.1.0-rc.1",
          commit: "abc1234",
          platform: macPerms.platform,
          arch: "arm64",
          repository: "shusTeam/berth",
          effective_channel: "rc",
          has_public_key: true,
          prefs: { channel: "auto", auto_check: true },
          preflight: { can_update: macPerms.install_ready },
          managed_services_count: 0,
          mac_cli: { supported: macPerms.supported, installed: false, candidate: "/usr/local/bin/berth" },
        };
      case "GetAppearance":
        return appearanceDefaults;
      case "GetStatusLayout":
        return { version: 2, enabled: false, rows: [], enabled_metrics: [] };
      case "GetActivityPolicy":
        return { popup_by_kind: {}, close_behavior: "tray", pin_tool_windows: false, remember_geometry: true, middle_click_new_window: false };
      case "GetVolumeOverview":
        return storageStub.placement.disks;
      case "SampleMemory":
        return {
          sampled_at: "2026-12-03T12:00:00Z",
          total_gb: 16,
          available_gb: 8,
          used_pct: 50,
          vmmem_wsl_mb: 0,
          wsl_reclaim_mode: "gradual",
          verdict: "ok",
          top_processes: [],
        };
      case "GetAutostart":
      case "WindowIsMaximised":
        return false;
      case "InspectGitHubAuth":
        return { state: "signed_out", repository: "" };
      case "GetOpenersOverview":
        return { openers: [], preference: { defaults: {}, project_overrides: {} } };
      case "GetExtPlugins":
        return { market_url: "", use_mirror: false, plugins: [] };
      case "GetPlugins":
      case "GetServiceStates":
      case "GetProjectActionRuns":
      case "ListPendingApprovals":
      case "GetRemoteRecipes":
      case "GetIgnoredProcessPatterns":
      case "ListSSHHosts":
      case "DiscoverSSHConfigHosts":
      case "GetDetectedAgents":
      case "ListManagedGitHubRepos":
      case "ListStarredGitHubRepos":
        return [];
      default:
        return {};
    }
  });
  vi.stubGlobal("__berthBridgeCall", call);
  vi.stubGlobal("__berthBridgeOn", () => () => undefined);
  return call;
}

describe("macOS permissions panel & space guidance", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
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
    applyLocalePref("system", { persist: false });
  });

  it("renders macOS permissions panel on darwin, opens System Settings panes, and switches locale", async () => {
    const perms = makeMacPermsStub();
    const call = setupBridge(perms);

    let storeRef: ReturnType<typeof useBerthStore> | null = null;
    function Harness() {
      const store = useBerthStore();
      storeRef = store;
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
      storeRef?.setSettingsTab("startup");
      await storeRef?.refreshSync(true);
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
    expect(call).toHaveBeenCalledWith("OpenMacSystemSettings", ["all_files"]);

    await act(async () => {
      applyLocalePref("en-US");
      await flush();
    });
    expect(host.textContent).toContain("macOS Permissions & Integration");
    expect(host.textContent).toContain("Full Disk Access");
    expect(host.textContent).toContain("Not Granted");
  });

  it("hides macOS permissions panel when unsupported (Windows)", async () => {
    setupBridge({
      supported: false,
      platform: "windows",
      full_disk_access: false,
      login_item_enabled: false,
      install_ready: true,
    });

    let storeRef: ReturnType<typeof useBerthStore> | null = null;
    function Harness() {
      const store = useBerthStore();
      storeRef = store;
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
      storeRef?.setSettingsTab("startup");
      await storeRef?.refreshSync(true);
      await flush();
    });

    expect((host.textContent ?? "").trim().length).toBeGreaterThan(0);
    expect(host.textContent).not.toContain("macOS 系统权限与集成");
    expect(host.textContent).not.toContain("macOS Permissions & Integration");
  });

  it("shows non-blocking Full Disk Access hint in SpaceWorkspace when permission scan gaps exist", async () => {
    const perms = makeMacPermsStub({ full_disk_access: false });
    const storageStub = makeStorageStub("permission");
    const call = setupBridge(perms, storageStub);

    let storeRef: ReturnType<typeof useBerthStore> | null = null;
    function SpaceHarness() {
      const store = useBerthStore();
      storeRef = store;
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
      await storeRef?.refreshStorage(true);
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
    expect(call).toHaveBeenCalledWith("OpenMacSystemSettings", ["all_files"]);
  });
});
