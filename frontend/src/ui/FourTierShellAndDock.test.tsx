/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { describeHostLiveState } from "../charts/HostVitalMiniBars";
import { syncFramelessWindowResizable } from "../api/client";
import { BerthStoreProvider, isRightPaneEnabledView } from "../state/BerthStore";
import { ActionButton, TagPill } from "./primitives";
import { computeWindowSizeTier, OverviewMeterCapsule, TuckStrip } from "./RightOpsDock";
import { RIGHT_PANE_STORAGE_KEY } from "./RightWorkbenchPane";

vi.mock("../charts/SwiftChart", async () => {
  const actual = await vi.importActual<typeof import("../charts/SwiftChart")>("../charts/SwiftChart");
  return {
    ...actual,
    SwiftChart: ({ ariaLabel }: { ariaLabel: string }) => <div role="img" aria-label={ariaLabel} />,
  };
});

vi.mock("./SSHTerminal", () => ({
  SSHTerminal: ({ hostId }: { hostId: string }) => <div data-testid={`ssh-term-${hostId}`} />,
}));

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function waitPresenceExit(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 260));
}

function setViewportWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  window.dispatchEvent(new Event("resize"));
}

function setScreenAvailWidth(width: number): void {
  Object.defineProperty(window.screen, "availWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
}

function dispatchPointer(target: EventTarget, type: string, init: MouseEventInit & { pointerId?: number } = {}): void {
  const Ctor = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
  target.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, ...init }));
}

describe("ADR 0041：边缘感知窗口平滑展开、概览窄卡回归与三模块右侧上下文操作区", () => {
  let host: HTMLDivElement;
  let root: Root;
  let listeners: Map<string, Set<(payload: unknown) => void>>;
  let rpcMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    listeners = new Map();

    rpcMock = vi.fn(async (method: string, args?: unknown[]) => {
      switch (method) {
        case "GetHeaderSummary":
          return {
            version: "1.0.0-rc",
            platform: "windows",
            running_count: 2,
            unreg_count: 1,
            conflict_count: 0,
            hot_free_gb: 180,
            min_free_gb: 50,
            placement_state: "ok",
            sync_ready: true,
            sync_ahead: 0,
            sync_behind: 0,
            config_error_cnt: 0,
          };
        case "GetAppearance":
          return {
            accent: "",
            text_size: 100,
            blur: 0,
            veil: 20,
            sidebar: 221,
            collapsed: false,
            compact_rows: false,
            pinned: false,
            status_bar: true,
            wallpaper: "",
            taskbar: false,
            taskbar_side: "tray",
            strip_bars: true,
            strip_rows: 1,
            strip_mono: false,
          };
        case "GetFleetWorkspace":
          return {
            projects: [
              {
                id: "berth",
                name: "Berth 桌面端",
                local_path: "C:\\workspace\\berth",
                kind: "go+wails",
                imported: true,
                starred: true,
                service_count: 2,
                running_count: 1,
                git: {
                  is_git_repo: true,
                  branch: "main",
                  dirty_count: 3,
                  untracked_count: 1,
                  ahead_count: 0,
                  behind_count: 2,
                  unpushed_count: 0,
                },
                artifacts: [],
                artifact_bytes: 0,
              },
            ],
            agents: [],
            scan_roots: ["C:\\develop"],
          };
        case "ListSSHHosts":
          return [
            {
              id: "hk-1",
              name: "香港生产节点",
              host: "203.0.113.10",
              port: 22,
              user: "root",
              auth_mode: "key",
              env_tag: "prod",
              require_confirm: true,
              has_secret: true,
            },
          ];
        case "GetProjectActionRuns":
          return [
            {
              run_id: "run-1",
              project_id: "berth",
              action_id: "release",
              worktree: {
                id: "main",
                path: "C:\\workspace\\berth",
                main: true,
                locked: false,
                prunable: false,
                dirty: false,
                unpushed: 0,
                status_known: true,
              },
              category: "release",
              title: "构建并同步远端产物",
              source: "ui",
              status: "succeeded",
              progress_pct: 100,
              started_at: "2026-11-30T06:00:00Z",
              duration_ms: 14200,
              steps: [
                { id: "s1", title: "前端静态检查与打包", status: "succeeded", duration_ms: 4500 },
                { id: "s2", title: "Go 双二进制构建", status: "succeeded", duration_ms: 9700 },
              ],
            },
          ];
        case "GetRuntimeWorkspace":
          return {
            managed_services: [],
            unregistered: [
              {
                identity: { pid: 4321, process_name: "node" },
                short_label: "vite dev",
                ports: [5173],
              },
            ],
            port_bands: [],
            conflict_ports: [],
            gate_violations: [],
            running_count: 2,
            sampled_at: "2026-11-30T06:00:00Z",
          };
        case "GetMonitorSnapshot":
          return {
            cpu_pct: 28,
            mem_pct: 46,
            sampled_at: "2026-11-30T06:00:00Z",
          };
        case "SampleMemory":
          return { used_pct: 61 };
        case "GetVolumeOverview":
          return [
            {
              mount: "C:",
              media: "ssd",
              total_gb: 1000,
              free_gb: 260,
              used_gb: 740,
              used_pct: 74,
              low_space: false,
            },
          ];
        case "GetStorageWorkspace":
          return {
            placement: {
              status: "ok",
              message: "",
              hot_root: "C:\\develop",
              hot_free_gb: 260,
              min_free_gb: 40,
              ask: [],
              remind: [],
              pending_restart: [],
              disks: [],
              flows: [],
              items: [],
              checked_at: "2026-11-30T06:00:00Z",
              cached: true,
            },
            tool_caches: [{ tool: "pnpm", available: true, bytes: 512 * 1024 * 1024, complete: true }],
            toolchains: [{ id: "node", installed: true, version: "22.18.0", media: "ssd" }],
            artifacts: [],
            docker: { available: true, containers: [], images: [], volumes: [], notes: [] },
            tasks: [],
            preflight: { blocked: false, checks: [], software_list: [] },
          };
        case "GetDockerInventory":
          return { available: true, containers: [], images: [], volumes: [], notes: [] };
        case "GetSyncWorkspace":
          return {
            explained: [{ key: "runtime.port_stride", effective: 100, winning_layer: "builtin", winning_file: "builtin.toml", chain: [] }],
            diagnostics: [],
            sync: { initialized: true, sync_dir: "C:\\sync", ahead: 0, behind: 0, dirty_files: 0, has_conflict: false, secrets: [] },
            restore_plan: { mode: "none", stages: [] },
            skills: { bundle_dir: "", bin_dir: "", path_injected: true, targets: [] },
            journals: [],
          };
        case "GetStatusLayout":
          return { enabled: true };
        case "StripStatus":
          return { supported: true, taskbar_attached: false };
        case "GetCachedSSHProbes":
          return {};
        case "ConsumePendingDockBack":
          return null;
        case "GetGitWorkbenchSnapshot":
          return {
            branch: "main",
            ahead: 0,
            behind: 2,
            staged: [],
            unstaged: [],
            untracked: [],
            stashes: [],
            commits: [],
            branches: [],
            worktrees: [],
          };
        case "GetPlugins":
        case "GetServiceStates":
        case "ListPendingApprovals":
        case "GetRemoteRecipes":
        case "GetIgnoredProcessPatterns":
        case "DiscoverSSHConfigHosts":
        case "GetDetectedAgents":
        case "ListManagedGitHubRepos":
        case "ListStarredGitHubRepos":
        case "ListJournals":
        case "GetSSHWorkspaceState":
        case "ListSSHBackupJobs":
        case "ListSSHBackupPolicies":
        case "ListSSHMigrationPlans":
        case "ListSSHManagedKeys":
        case "ListSSHTunnels":
        case "SuggestProjectServices":
          return [];
        case "GetExtPlugins":
          return { market_url: "", use_mirror: true, plugins: [] };
        case "GetOpenersOverview":
          return { openers: [], preference: { defaults: {}, project_overrides: {} } };
        case "GetActivityPolicy":
          return {
            popup_by_kind: {},
            close_behavior: "tray",
            pin_tool_windows: false,
            remember_geometry: true,
            middle_click_new_window: true,
          };
        case "InspectGitHubAuth":
          return { state: "signed_out", repository: "" };
        case "WindowIsMaximised":
        case "GetAutostart":
          return false;
        case "CheckForAppUpdate":
          return { available: false, current_version: "1.0.0-rc" };
        default:
          return args ? {} : {};
      }
    });

    vi.stubGlobal("__berthBridgeCall", rpcMock);
    vi.stubGlobal("__berthBridgeOn", (event: string, cb: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
      return () => listeners.get(event)?.delete(cb);
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    setScreenAvailWidth(0);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    localStorage.clear();
    setScreenAvailWidth(0);
    vi.unstubAllGlobals();
  });

  it("computeWindowSizeTier 严格按奇数断点映射，isRightPaneEnabledView 严格限定三大模块范围", () => {
    expect(computeWindowSizeTier(521)).toBe("compact");
    expect(computeWindowSizeTier(541)).toBe("compact");
    expect(computeWindowSizeTier(920)).toBe("compact");
    expect(computeWindowSizeTier(921)).toBe("normal");
    expect(computeWindowSizeTier(1181)).toBe("normal");
    expect(computeWindowSizeTier(1360)).toBe("normal");
    expect(computeWindowSizeTier(1361)).toBe("large");
    expect(computeWindowSizeTier(1541)).toBe("large");
    expect(computeWindowSizeTier(1840)).toBe("large");
    expect(computeWindowSizeTier(1841)).toBe("xlarge");
    expect(computeWindowSizeTier(1921)).toBe("xlarge");

    // 仅本地项目、远程主机(vault/monitor/backup)、空间启用右栏
    expect(isRightPaneEnabledView({ workspace: "projects", projectsTab: "local", hostsTab: "vault" })).toBe(true);
    expect(isRightPaneEnabledView({ workspace: "projects", projectsTab: "remote", hostsTab: "vault" })).toBe(false);
    expect(isRightPaneEnabledView({ workspace: "projects", projectsTab: "starred", hostsTab: "vault" })).toBe(false);

    expect(isRightPaneEnabledView({ workspace: "hosts", projectsTab: "local", hostsTab: "vault" })).toBe(true);
    expect(isRightPaneEnabledView({ workspace: "hosts", projectsTab: "local", hostsTab: "monitor" })).toBe(true);
    expect(isRightPaneEnabledView({ workspace: "hosts", projectsTab: "local", hostsTab: "backup" })).toBe(true);
    expect(isRightPaneEnabledView({ workspace: "hosts", projectsTab: "local", hostsTab: "workbench" })).toBe(false);
    expect(isRightPaneEnabledView({ workspace: "hosts", projectsTab: "local", hostsTab: "sftp" })).toBe(false);

    expect(isRightPaneEnabledView({ workspace: "space", projectsTab: "local", hostsTab: "vault" })).toBe(true);

    for (const ws of ["overview", "machine", "env", "plugins", "settings", "activity"] as const) {
      expect(isRightPaneEnabledView({ workspace: ws, projectsTab: "local", hostsTab: "vault" })).toBe(false);
    }
  });

  it("移除手动档位菜单与命令，恢复第 3 列 OverviewCard 平滑开合与钉住，并在三模块平滑协同 SyncMainWindowRightPane", async () => {
    setViewportWidth(541);
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <App />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });

    const appRoot = host.querySelector<HTMLElement>(".app-root")!;
    expect(appRoot.getAttribute("data-shell-tier")).toBe("compact");
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");
    expect(host.querySelector(".overview-float-card")).toBeNull();
    expect(host.querySelector(".right-workbench-pane")).toBeNull();

    // 标题栏与命令面板已彻底移除「切换窗口尺寸档位（最小 / 正常 / 大 / 超大）」及 SetMainWindowTier
    expect(
      host.querySelector('button[aria-label="切换窗口尺寸档位（最小 / 正常 / 大 / 超大）"]'),
    ).toBeNull();
    expect(host.querySelector('button[aria-label="打开右侧操作面板"]')).toBeNull();
    expect(host.querySelector('button[aria-label="展开概览卡片"]')).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
      await flushMicrotasks();
    });
    const paletteInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="搜索命令、动作、端口、项目或远程主机"]',
    );
    expect(paletteInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(paletteInput!, "窗口尺寸");
      paletteInput!.dispatchEvent(new Event("input", { bubbles: true }));
      paletteInput!.dispatchEvent(new Event("change", { bubbles: true }));
      await flushMicrotasks();
    });
    expect(document.querySelector(".command-palette-list")?.textContent).not.toContain("窗口尺寸：最小");
    expect(document.querySelector(".command-palette-list")?.textContent).not.toContain("窗口尺寸：超大");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await waitPresenceExit();
    });

    // 切到 large (1541px)：第 3 列 OverviewCard 自动呈现（含审查与变更、任务步骤时间线、当前热点、真实百分比胶囊、无"未知"）
    await act(async () => {
      setViewportWidth(1541);
      for (const cb of listeners.get("workspace:invalidated") ?? []) {
        cb(["fleet", "runtime", "ssh", "monitor", "storage"]);
      }
      for (const cb of listeners.get("job:changed") ?? []) {
        cb({
          run_id: "run-1",
          project_id: "berth",
          action_id: "release",
          worktree: {
            id: "main",
            path: "C:\\workspace\\berth",
            main: true,
            locked: false,
            prunable: false,
            dirty: false,
            unpushed: 0,
            status_known: true,
          },
          category: "release",
          title: "构建并同步远端产物",
          source: "ui",
          status: "succeeded",
          progress_pct: 100,
          started_at: "2026-11-30T06:00:00Z",
          duration_ms: 14200,
          steps: [
            { id: "s1", title: "前端静态检查与打包", status: "succeeded", duration_ms: 4500 },
            { id: "s2", title: "Go 双二进制构建", status: "succeeded", duration_ms: 9700 },
          ],
        });
      }
      await flushMicrotasks();
    });

    expect(appRoot.getAttribute("data-shell-tier")).toBe("large");
    const overviewCard = host.querySelector<HTMLElement>(".overview-float-card");
    expect(overviewCard).toBeTruthy();
    expect(overviewCard?.getAttribute("aria-label")).toBe("概览卡片：概览");
    expect(overviewCard?.textContent).toContain("审查与变更");
    expect(overviewCard?.textContent).toContain("+4");
    expect(overviewCard?.textContent).toContain("-2");
    expect(overviewCard?.textContent).toContain("前端静态检查与打包");
    expect(overviewCard?.textContent).toContain("4.5s");
    expect(overviewCard?.textContent).toContain("当前热点");
    expect(overviewCard?.querySelector(".ops-meter-capsule")?.textContent).toContain("%");
    expect(overviewCard?.textContent).not.toContain("未知");

    // Ctrl+Shift+\ 收起概览窄卡：先进入 data-stage="exit" 平滑退场，等待 250ms 后卸载 DOM；再按 Ctrl+Shift+\ 展开
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", ctrlKey: true, shiftKey: true, bubbles: true }));
      await flushMicrotasks();
    });
    expect(host.querySelector(".overview-float-card")?.getAttribute("data-stage")).toBe("exit");
    await act(async () => {
      await waitPresenceExit();
    });
    expect(host.querySelector(".overview-float-card")).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", ctrlKey: true, shiftKey: true, bubbles: true }));
      await flushMicrotasks();
    });
    expect(host.querySelector(".overview-float-card")?.getAttribute("aria-label")).toBe("概览卡片：概览");

    // 钉住 📌 概览窄卡后，即使后续打开第 4 列也保持常驻
    const pinBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="钉住概览卡片（窄窗或打开右侧栏目时保持常驻）"]',
    );
    expect(pinBtn).toBeTruthy();
    await act(async () => {
      pinBtn!.click();
      await flushMicrotasks();
    });
    expect(localStorage.getItem("berth.overviewCard.pinned")).toBe("1");

    // 切到 xlarge (1921px) 并进入「项目 · 本地项目」(Ctrl+2)：
    await act(async () => {
      setViewportWidth(1921);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", ctrlKey: true, bubbles: true }));
      await flushMicrotasks();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(appRoot.getAttribute("data-shell-tier")).toBe("xlarge");
    expect(host.querySelector(".overview-float-card")).toBeTruthy();
    expect(host.querySelector('button[aria-label="打开右侧操作面板"]')).toBeTruthy();
    expect(host.querySelector(".fold-card-body")).toBeNull();

    // 点击项目打开第 4 列 RightWorkbenchPane -> SyncMainWindowRightPane(true, 641, false)
    const projTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button.fold-card-trigger")).find((b) =>
      b.textContent?.includes("Berth 桌面端"),
    );
    expect(projTrigger).toBeTruthy();
    await act(async () => {
      projTrigger!.click();
      await flushMicrotasks();
    });
    expect(host.querySelector(".right-workbench-pane")?.getAttribute("aria-label")).toBe("具体操作区：Berth 桌面端");
    expect(host.querySelector(".wb-pane-tabs")).toBeNull();
    expect(rpcMock).toHaveBeenCalledWith("SyncMainWindowRightPane", [true, 641]);

    // 切到「远端仓库」子页签：SyncMainWindowRightPane(false, 0)，右栏退场卸载，顶栏按钮保持禁用占位防横跳
    const remoteNavBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".nav-rail button")).find(
      (b) => b.textContent?.includes("远端仓库"),
    );
    expect(remoteNavBtn).toBeTruthy();
    await act(async () => {
      remoteNavBtn!.click();
      await flushMicrotasks();
    });
    expect(rpcMock).toHaveBeenCalledWith("SyncMainWindowRightPane", [false, 0]);
    expect(host.querySelector(".right-workbench-pane")?.getAttribute("data-stage")).toBe("exit");
    await act(async () => {
      await waitPresenceExit();
    });
    expect(host.querySelector(".right-workbench-pane")).toBeNull();
    const disabledDockBtn = host.querySelector<HTMLButtonElement>('button[aria-label="当前页面无右侧操作面板"]');
    expect(disabledDockBtn).toBeTruthy();
    expect(disabledDockBtn?.disabled).toBe(true);

    // 切回「本地项目」再切回 large (1541px)：先退到 large 并测试 SyncMainWindowRightPane(true, 521, false)
    const localNavBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".nav-rail button")).find(
      (b) => b.textContent?.includes("本地项目"),
    );
    await act(async () => {
      localNavBtn!.click();
      await flushMicrotasks();
    });
    // 关闭以重置 baseShellWidth 到 1541px
    const closeProjPane = host.querySelector<HTMLButtonElement>('button[aria-label="关闭右侧操作面板"]')!;
    await act(async () => {
      closeProjPane.click();
      await waitPresenceExit();
    });
    await act(async () => {
      setViewportWidth(1541);
      await flushMicrotasks();
    });
    expect(appRoot.getAttribute("data-shell-tier")).toBe("large");

    // 切到「远程主机 · 主机库」(Ctrl+4)，打开「香港生产节点」-> SyncMainWindowRightPane(true, 521, false)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "4", ctrlKey: true, bubbles: true }));
      await flushMicrotasks();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    const hostTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button.fold-card-trigger")).find((b) =>
      b.textContent?.includes("香港生产节点"),
    );
    expect(hostTrigger).toBeTruthy();
    await act(async () => {
      hostTrigger!.click();
      await flushMicrotasks();
    });
    expect(host.querySelector(".right-workbench-pane")?.getAttribute("aria-label")).toBe("具体操作区：香港生产节点");
    expect(rpcMock).toHaveBeenCalledWith("SyncMainWindowRightPane", [true, 521]);

    // 弹出独立窗「↗」-> OpenToolWindow + SyncMainWindowRightPane(false, 0) + data-stage="exit" 后卸载
    const popoutBtn = host.querySelector<HTMLButtonElement>('button[aria-label="在独立窗口打开 · 香港生产节点"]')!;
    expect(popoutBtn).toBeTruthy();
    await act(async () => {
      popoutBtn.click();
      await flushMicrotasks();
    });
    expect(rpcMock).toHaveBeenCalledWith(
      "OpenToolWindow",
      expect.arrayContaining(["host-hk-1", "远程主机 · 香港生产节点", 1241, 821, true]),
    );
    expect(rpcMock).toHaveBeenCalledWith("SyncMainWindowRightPane", [false, 0]);
    expect(host.querySelector(".right-workbench-pane")?.getAttribute("data-stage")).toBe("exit");
    await act(async () => {
      await waitPresenceExit();
    });
    expect(host.querySelector(".right-workbench-pane")).toBeNull();

    // 收到 main-window:dock-back -> 右栏收回恢复
    await act(async () => {
      for (const cb of listeners.get("main-window:dock-back") ?? []) {
        cb({
          workspace: "hosts",
          entity_type: "host",
          entity_id: "hk-1",
          tab: "docker",
          title: "香港生产节点",
        });
      }
      await flushMicrotasks();
    });
    expect(host.querySelector(".right-workbench-pane")?.getAttribute("aria-label")).toBe("具体操作区：香港生产节点");

    // 关闭右侧面板后经 data-stage="exit" 退场卸载，并验证从未调用过 SetMainWindowTier
    const closePaneBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭右侧操作面板"]')!;
    await act(async () => {
      closePaneBtn.click();
      await flushMicrotasks();
    });
    expect(rpcMock).toHaveBeenCalledWith("SyncMainWindowRightPane", [false, 0]);
    expect(host.querySelector(".right-workbench-pane")?.getAttribute("data-stage")).toBe("exit");
    await act(async () => {
      await waitPresenceExit();
    });
    expect(host.querySelector(".right-workbench-pane")).toBeNull();
    expect(rpcMock).not.toHaveBeenCalledWith("SetMainWindowTier", expect.anything());
  });

  it("ADR 0042：主内容区 641px 保护链（先收概览 → 再收侧边栏 → 拉宽恢复，以及窄窗扩窗与 1280px 最大化分栏让位）", async () => {
    setViewportWidth(1541);
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <App />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });

    const appRoot = host.querySelector<HTMLElement>(".app-root")!;
    expect(appRoot.getAttribute("data-collapsed")).toBeNull();
    expect(host.querySelector(".overview-float-card")).toBeTruthy();

    // 钉住概览窄卡
    const pinBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="钉住概览卡片（窄窗或打开右侧栏目时保持常驻）"]',
    )!;
    expect(pinBtn).toBeTruthy();
    await act(async () => {
      pinBtn.click();
      await flushMicrotasks();
    });
    expect(localStorage.getItem("berth.overviewCard.pinned")).toBe("1");

    // 1. 缩到 961px (816 <= 961 < 1091)：第 1 梯队先收概览窄卡，侧栏仍保持展开，且不覆写 pinned
    await act(async () => {
      setViewportWidth(961);
      await flushMicrotasks();
    });
    expect(host.querySelector(".overview-float-card")?.getAttribute("data-stage")).toBe("exit");
    expect(appRoot.getAttribute("data-collapsed")).toBeNull();
    expect(localStorage.getItem("berth.overviewCard.pinned")).toBe("1");
    await act(async () => {
      await waitPresenceExit();
    });
    expect(host.querySelector(".overview-float-card")).toBeNull();

    // 2. 继续缩到 761px (< 816)：第 2 梯队左侧导航栏自动折叠，保住主内容区 704px >= 641px
    await act(async () => {
      setViewportWidth(761);
      await flushMicrotasks();
    });
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");
    expect(host.querySelector(".overview-float-card")).toBeNull();

    // 3. 拉宽恢复到 1541px：侧边栏自动恢复展开，钉住的概览窄卡也自动平滑回来
    await act(async () => {
      setViewportWidth(1541);
      await flushMicrotasks();
    });
    expect(appRoot.getAttribute("data-collapsed")).toBeNull();
    expect(host.querySelector(".overview-float-card")).toBeTruthy();
    expect(localStorage.getItem("berth.overviewCard.pinned")).toBe("1");

    // 4. 1280px 最大化打开项目右侧面板：availW = 1280 - 521 = 759 < 816，自动收概览并折叠侧栏
    await act(async () => {
      setViewportWidth(1280);
      for (const cb of listeners.get("main-window:maximised") ?? []) {
        cb({ maximised: true });
      }
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", ctrlKey: true, bubbles: true }));
      await flushMicrotasks();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    const projTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button.fold-card-trigger")).find((b) =>
      b.textContent?.includes("Berth 桌面端"),
    )!;
    expect(projTrigger).toBeTruthy();
    await act(async () => {
      projTrigger.click();
      await flushMicrotasks();
    });
    expect(host.querySelector(".shell-stage-split")?.getAttribute("data-wb-mode")).toBe("docked");
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");
    await act(async () => {
      await waitPresenceExit();
    });
    expect(host.querySelector(".overview-float-card")).toBeNull();

    // 关闭面板并取消最大化，恢复到干净态
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭右侧操作面板"]')!;
    await act(async () => {
      closeBtn.click();
      for (const cb of listeners.get("main-window:maximised") ?? []) {
        cb({ maximised: false });
      }
      await waitPresenceExit();
    });

    // 5. screen.availWidth = 1920 时，在 781px 窄窗口点击项目：不切全屏，保持 docked 并调用 SyncMainWindowRightPane(true, 521, false)
    rpcMock.mockClear();
    await act(async () => {
      setScreenAvailWidth(1920);
      setViewportWidth(781);
      await flushMicrotasks();
    });
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");
    const narrowProjTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button.fold-card-trigger")).find(
      (b) => b.textContent?.includes("Berth 桌面端"),
    )!;
    expect(narrowProjTrigger).toBeTruthy();
    await act(async () => {
      narrowProjTrigger.click();
      await flushMicrotasks();
    });
    expect(host.querySelector(".shell-stage-split")?.getAttribute("data-wb-mode")).toBe("docked");
    expect(host.querySelector(".right-workbench-pane")?.getAttribute("data-mode")).toBe("docked");
    expect(rpcMock).toHaveBeenCalledWith("SyncMainWindowRightPane", [true, 521]);
  });

  it("ADR 0045：手风琴开合左区锁宽 + 骨架屏两段揭示、自由缩放不抢窗、窄窗压缩保 641px、分隔条拖拽与双击重置", async () => {
    setScreenAvailWidth(1920);
    setViewportWidth(1541);
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <App />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });

    const appRoot = host.querySelector<HTMLElement>(".app-root")!;
    // 钉住概览窄卡，进入「项目 · 本地项目」并打开项目右栏
    const pinBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="钉住概览卡片（窄窗或打开右侧栏目时保持常驻）"]',
    )!;
    await act(async () => {
      pinBtn.click();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", ctrlKey: true, bubbles: true }));
      await flushMicrotasks();
    });
    await act(async () => {
      await flushMicrotasks();
    });

    const projTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button.fold-card-trigger")).find((b) =>
      b.textContent?.includes("Berth 桌面端"),
    )!;
    expect(projTrigger).toBeTruthy();

    rpcMock.mockClear();
    await act(async () => {
      projTrigger.click();
      await flushMicrotasks();
    });
    expect(rpcMock.mock.calls.filter(([m]) => m === "SyncMainWindowRightPane")).toEqual([
      ["SyncMainWindowRightPane", [true, 521]],
    ]);

    const paneEl = host.querySelector<HTMLElement>(".right-workbench-pane")!;
    const resizer = host.querySelector<HTMLElement>(".wb-pane-resizer")!;
    expect(paneEl).toBeTruthy();
    expect(resizer).toBeTruthy();
    expect(paneEl.style.getPropertyValue("--wb-target-w")).toBe("521px");
    expect(paneEl.style.getPropertyValue("--wb-inner-w")).toBe("521px");

    // 1. 整体窗口自由缩放期间（跨过 xlarge/可用区等边界）不再重调 SyncMainWindowRightPane
    rpcMock.mockClear();
    await act(async () => {
      setViewportWidth(1961);
      await flushMicrotasks();
    });
    await act(async () => {
      setViewportWidth(1241);
      await flushMicrotasks();
    });
    await act(async () => {
      setViewportWidth(1541);
      await flushMicrotasks();
    });
    expect(rpcMock.mock.calls.filter(([m]) => m === "SyncMainWindowRightPane")).toEqual([]);

    // 2. 应用内向右/左拖动分隔条：先触发概览让位 → 再折叠侧栏 → 触达 641px 主内容底线（1541 - 699 = 842 -> 奇数 841px）
    await act(async () => {
      dispatchPointer(resizer, "pointerdown", { button: 0, clientX: 1020, pointerId: 1 });
      dispatchPointer(window, "pointermove", { clientX: 840, pointerId: 1 }); // +180 -> 701px
      await flushMicrotasks();
    });
    expect(paneEl.getAttribute("data-resizing")).toBe("true");
    expect(document.body.dataset.paneResizing).toBe("true");
    expect(paneEl.style.getPropertyValue("--wb-target-w")).toBe("701px");
    expect(localStorage.getItem(RIGHT_PANE_STORAGE_KEY)).toBe("701");
    // 1541 - 701 = 840px：概览应先收起，侧栏仍展开（840 >= 816）
    expect(appRoot.getAttribute("data-collapsed")).toBeNull();
    expect(host.querySelector(".overview-float-card")?.getAttribute("data-stage")).toBe("exit");

    // 继续往左拉过主内容 641px 保护极限：先折叠侧栏，同时右栏宽硬停在 841px
    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 500, pointerId: 1 });
      await flushMicrotasks();
    });
    expect(paneEl.style.getPropertyValue("--wb-target-w")).toBe("841px");
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");

    await act(async () => {
      dispatchPointer(window, "pointerup", { clientX: 500, pointerId: 1 });
      await flushMicrotasks();
    });
    expect(paneEl.getAttribute("data-resizing")).toBeNull();
    expect(document.body.dataset.paneResizing).toBeUndefined();

    // 键盘 Home / ArrowLeft 微调与双击复位（先双击回到默认 521px，再设为 701px 测窄窗压缩）
    await act(async () => {
      resizer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await flushMicrotasks();
    });
    expect(localStorage.getItem(RIGHT_PANE_STORAGE_KEY)).toBeNull();
    expect(paneEl.style.getPropertyValue("--wb-target-w")).toBe("521px");

    await act(async () => {
      resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await flushMicrotasks();
    });
    expect(paneEl.style.getPropertyValue("--wb-target-w")).toBe("541px");

    // 拖拽到 701px，然后缩窄整个窗口至 1181px：自动弹性压缩右栏为 481px（保 57 + 641）
    await act(async () => {
      dispatchPointer(resizer, "pointerdown", { button: 0, clientX: 1000, pointerId: 2 });
      dispatchPointer(window, "pointermove", { clientX: 840, pointerId: 2 });
      dispatchPointer(window, "pointerup", { clientX: 840, pointerId: 2 });
      await flushMicrotasks();
    });
    expect(paneEl.style.getPropertyValue("--wb-target-w")).toBe("701px");

    await act(async () => {
      setViewportWidth(1181);
      await flushMicrotasks();
    });
    expect(paneEl.style.getPropertyValue("--wb-target-w")).toBe("481px");
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");

    // 拉宽恢复 1701px 后右栏自动恢复用户设定的 701px
    await act(async () => {
      setViewportWidth(1701);
      await flushMicrotasks();
    });
    expect(paneEl.style.getPropertyValue("--wb-target-w")).toBe("701px");

    // 关闭右栏时退场期间 --wb-inner-w 冻结为关闭前的 701px 防止抽屉缩回重排，同时仅通知 SyncMainWindowRightPane(false, 0)
    rpcMock.mockClear();
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭右侧操作面板"]')!;
    await act(async () => {
      closeBtn.click();
      await flushMicrotasks();
    });
    const exitingPane = host.querySelector<HTMLElement>(".right-workbench-pane");
    expect(exitingPane?.getAttribute("data-stage")).toBe("exit");
    expect(exitingPane?.style.getPropertyValue("--wb-inner-w")).toBe("701px");
    await act(async () => {
      await waitPresenceExit();
    });
    expect(rpcMock.mock.calls.filter(([m]) => m === "SyncMainWindowRightPane")).toEqual([
      ["SyncMainWindowRightPane", [false, 0]],
    ]);
  });

  it("ADR 0045：非最大化手风琴开合期间锁左区并展示骨架屏，落定后切换真实内容与对称卸载", async () => {
    let pendingOpenResolve: (() => void) | null = null;
    let pendingCloseResolve: (() => void) | null = null;
    const baseRpc = rpcMock;
    const controlledRpc = vi.fn((method: string, args?: unknown[]) => {
      if (method === "SyncMainWindowRightPane") {
        const open = Boolean((args as unknown[] | undefined)?.[0]);
        if (open) {
          return new Promise<void>((resolve) => {
            pendingOpenResolve = resolve;
          });
        }
        return new Promise<void>((resolve) => {
          pendingCloseResolve = resolve;
        });
      }
      return baseRpc(method, args);
    });
    vi.stubGlobal("__berthBridgeCall", controlledRpc);

    setScreenAvailWidth(3072);
    setViewportWidth(699);
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <App />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });

    const appRoot = host.querySelector<HTMLElement>(".app-root")!;
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", ctrlKey: true, bubbles: true }));
      await flushMicrotasks();
    });

    const projTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button.fold-card-trigger")).find((b) =>
      b.textContent?.includes("Berth 桌面端"),
    )!;
    expect(projTrigger).toBeTruthy();

    // 1. 打开右侧面板且 SyncMainWindowRightPane(true, 521) 尚未 resolve：左区锁宽 + 右栏骨架屏 + 不闪重内容
    await act(async () => {
      projTrigger.click();
      await flushMicrotasks();
    });

    const stageSplit = host.querySelector<HTMLElement>(".shell-stage-split")!;
    expect(stageSplit.getAttribute("data-wb-sync")).toBe("opening");
    expect(stageSplit.style.getPropertyValue("--center-stage-lock-w")).not.toBe("");
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");
    const openingPane = host.querySelector<HTMLElement>(".right-workbench-pane")!;
    expect(openingPane.getAttribute("data-sync-phase")).toBe("opening");
    expect(openingPane.querySelector(".wb-pane-skeleton")).toBeTruthy();
    expect(openingPane.querySelector(".wb-pane-stage")).toBeNull();
    expect(openingPane.querySelector(".wb-pane-resizer")).toBeNull();

    // 2. 原生窗口手风琴展开落定（699 -> 1220）并 resolve：解除锁宽、卸载骨架屏、淡入真实内容
    await act(async () => {
      setViewportWidth(1220);
      pendingOpenResolve?.();
      await flushMicrotasks();
    });

    expect(stageSplit.getAttribute("data-wb-sync")).toBeNull();
    expect(stageSplit.style.getPropertyValue("--center-stage-lock-w")).toBe("");
    const settledPane = host.querySelector<HTMLElement>(".right-workbench-pane")!;
    expect(settledPane.getAttribute("data-sync-phase")).toBeNull();
    expect(settledPane.querySelector(".wb-pane-skeleton")).toBeNull();
    const revealedStage = settledPane.querySelector<HTMLElement>(".wb-pane-stage");
    expect(revealedStage).toBeTruthy();
    expect(revealedStage?.classList.contains("wb-pane-stage-reveal")).toBe(true);
    expect(settledPane.querySelector(".wb-pane-resizer")).toBeTruthy();

    // 3. 关闭右侧面板且 SyncMainWindowRightPane(false, 0) 尚未 resolve：左区保持锁宽、面板处于 closing 同步收缩期
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭右侧操作面板"]')!;
    await act(async () => {
      closeBtn.click();
      await flushMicrotasks();
    });

    expect(stageSplit.getAttribute("data-wb-sync")).toBe("closing");
    expect(stageSplit.style.getPropertyValue("--center-stage-lock-w")).not.toBe("");
    const closingPane = host.querySelector<HTMLElement>(".right-workbench-pane");
    expect(closingPane?.getAttribute("data-sync-phase")).toBe("closing");
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");

    // 4. 原生窗口对称缩回 699 并 resolve：标为 data-accordion-closed="true" 并静默退出卸载
    await act(async () => {
      setViewportWidth(699);
      pendingCloseResolve?.();
      await flushMicrotasks();
    });

    expect(stageSplit.getAttribute("data-wb-sync")).toBeNull();
    const exitingAccordionPane = host.querySelector<HTMLElement>(".right-workbench-pane");
    expect(exitingAccordionPane?.getAttribute("data-accordion-closed")).toBe("true");
    expect(exitingAccordionPane?.getAttribute("data-stage")).toBe("exit");

    await act(async () => {
      await waitPresenceExit();
    });
    expect(host.querySelector(".right-workbench-pane")).toBeNull();
    expect(appRoot.getAttribute("data-collapsed")).toBe("true");
  });

  it("syncFramelessWindowResizable 对普通与独立工具窗同步 setResizable(true)，对托盘弹窗跳过", () => {
    const setResizableMock = vi.fn();
    window._wails = { setResizable: setResizableMock };
    try {
      window.history.replaceState(null, "", "/?view=project&id=berth");
      syncFramelessWindowResizable();
      expect(setResizableMock).toHaveBeenCalledTimes(1);
      expect(setResizableMock).toHaveBeenCalledWith(true);

      setResizableMock.mockClear();
      window.history.replaceState(null, "", "/?view=tray");
      syncFramelessWindowResizable();
      expect(setResizableMock).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, "", "/");
      delete window._wails;
    }
  });

  it("OverviewMeterCapsule 对空值诚实显示未知，TuckStrip 持久化展开与收起记忆", async () => {
    await act(async () => {
      root.render(
        <div>
          <OverviewMeterCapsule tag="CPU" pct={null} />
          <OverviewMeterCapsule tag="内存" pct={68.4} />
          <TuckStrip title="测试辅助图表" storageKey="unit.chart" defaultOpen={false}>
            <div data-testid="chart-inner">图表内容</div>
          </TuckStrip>
        </div>,
      );
    });

    expect(host.querySelector('[aria-label="CPU 未知"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="内存 68%"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="chart-inner"]')).toBeNull();

    const toggle = host.querySelector<HTMLButtonElement>(".tuck-strip-toggle")!;
    await act(async () => {
      toggle.click();
    });
    expect(localStorage.getItem("berth.fold.unit.chart")).toBe("1");
    expect(host.querySelector('[data-testid="chart-inner"]')?.textContent).toBe("图表内容");
  });

  it("五类状态严格分流：跨洋探针耗时 1148ms 保持绿灯在线，禁用态按钮挂 disabledReason 时悬停展示双色胶囊 Tooltip", async () => {
    const live = describeHostLiveState(
      {
        id: "caowo",
        name: "caowo.fun",
        host: "38.246.245.38",
        port: 22,
        user: "root",
        auth_mode: "password",
        env_tag: "prod",
        require_confirm: true,
      },
      {
        host_id: "caowo",
        reachable: true,
        latency_ms: 1148,
        cpu_pct: 2,
        mem_pct: 36,
        disk_pct: 47,
        capabilities: [],
        connected: true,
        sampled_at: "2026-11-30T08:00:00Z",
      },
    );
    expect(live.tone).toBe("ok");
    expect(live.state).toBe("online");
    expect(live.label).toBe("在线 · 1148ms");

    await act(async () => {
      root.render(<TagPill tone="indigo" label="生产" />);
    });

    const prodTag = host.querySelector<HTMLElement>(".tag-pill");
    expect(prodTag?.textContent).toBe("生产");
    expect(prodTag?.getAttribute("data-tone")).toBe("indigo");
    expect(prodTag?.querySelector(".status-dot")).toBeNull();

    vi.useFakeTimers();
    try {
      await act(async () => {
        root.render(
          <ActionButton
            disabled
            disabledReason="存在 3 处未提交改动，安全护栏已阻止清理"
            shortcut="安全护栏"
            onClick={() => undefined}
          >
            清理目录
          </ActionButton>,
        );
      });
      const wrap = host.querySelector<HTMLElement>(".btn-disabled-tip-wrap")!;
      expect(wrap).toBeTruthy();
      await act(async () => {
        wrap.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      await act(async () => {
        vi.advanceTimersByTime(360);
      });
      const tipEl = document.querySelector<HTMLElement>(".icon-tooltip");
      expect(tipEl?.textContent).toContain("存在 3 处未提交改动，安全护栏已阻止清理");
      expect(tipEl?.querySelector(".icon-tooltip-kbd")?.textContent).toBe("安全护栏");
    } finally {
      vi.useRealTimers();
    }
  });
});
