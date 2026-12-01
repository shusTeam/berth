/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { berthApi } from "../api/client";
import type {
  PlacementAudit,
  StorageWorkspaceRaw,
  SyncPreview,
  SyncWorkspaceRaw,
} from "../api/types";
import { buildRecycleTreemapNodes, buildUnifiedRecycleItems } from "../api/viewModels";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";
import { ProjectsWorkspace } from "../workspaces/FleetWorkspace";
import { MachineWorkspace } from "../workspaces/RuntimeWorkspace";
import { SpaceRightPane, SpaceWorkspace } from "../workspaces/StorageWorkspace";
import { SettingsWorkspace } from "../workspaces/SyncWorkspace";

vi.mock("../charts/SwiftChart", async () => {
  const actual = await vi.importActual<typeof import("../charts/SwiftChart")>("../charts/SwiftChart");
  return {
    ...actual,
    SwiftChart: ({ ariaLabel, onClickItem }: { ariaLabel: string; onClickItem?: (p: { name?: string; data?: Record<string, unknown> }) => void }) => (
      <div
        role="img"
        aria-label={ariaLabel}
        data-mock-chart="true"
        onClick={() => onClickItem?.({ name: "uv 缓存", data: { nodeId: "cache:uv" } })}
      />
    ),
  };
});

type Store = ReturnType<typeof useBerthStore>;

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  desc?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function buttonByText(rootEl: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(rootEl.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => (b.textContent ?? "").trim() === text,
  );
  if (!found) {
    const names = Array.from(rootEl.querySelectorAll("button")).map((b) => (b.textContent ?? "").trim());
    throw new Error(`找不到按钮「${text}」，现有：${names.join(" | ")}`);
  }
  return found;
}

async function clickEl(el: HTMLElement) {
  await act(async () => {
    el.click();
    await flushMicrotasks();
  });
}

function makeStorageFixture(): StorageWorkspaceRaw {
  const placement: PlacementAudit = {
    status: "ask",
    message: "",
    hot_root: "D:\\dev-cache",
    hot_free_gb: 220,
    min_free_gb: 50,
    ask: ["npm-cache"],
    remind: [],
    pending_restart: [],
    disks: [
      {
        mount: "C:\\",
        media: "ssd",
        total_gb: 500,
        free_gb: 120,
        total_bytes: 500 * 1024 ** 3,
        free_bytes: 120 * 1024 ** 3,
        used_gb: 380,
        used_pct: 76,
        low_space: false,
      },
      {
        mount: "D:\\",
        media: "ssd",
        total_gb: 1000,
        free_gb: 600,
        total_bytes: 1000 * 1024 ** 3,
        free_bytes: 600 * 1024 ** 3,
        used_gb: 400,
        used_pct: 40,
        low_space: false,
      },
    ],
    flows: [
      {
        id: "flow-uv",
        source_label: "uv 缓存",
        kind: "dir",
        target_disk: "E:\\",
        real_path: "E:\\uv-cache",
        media: "hdd",
        problem: true,
      },
    ],
    items: [
      {
        id: "npm-cache",
        label: "npm 缓存",
        kind: "env",
        current_path: "E:\\npm-cache",
        real_path: "E:\\npm-cache",
        target_path: "D:\\dev-cache\\npm",
        media: "hdd",
        problem: true,
      },
    ],
    checked_at: "2026-11-28T10:00:00Z",
    cached: true,
  };

  return {
    placement,
    volume_usage: [
      { mount: "D:\\", source: "D:\\dev-cache\\uv", category: "cache", bytes: 4 * 1024 ** 3, status: "complete" },
    ],
    tool_caches: [
      { tool: "uv", available: true, cache_dir: "D:\\dev-cache\\uv", bytes: 4 * 1024 ** 3, complete: true },
    ],
    toolchains: [
      {
        id: "go",
        installed: true,
        version: "go1.23.4",
        active_path: "C:\\Go\\1.23\\bin\\go.exe",
        media: "ssd",
        duplicates: ["C:\\Go\\1.23\\bin\\go.exe", "C:\\Go\\1.21\\bin\\go.exe"],
      },
    ],
    artifacts: [],
    docker: { available: false, containers: [], images: [], volumes: [], notes: [] },
    tasks: [],
    preflight: { blocked: false, checks: [], software_list: [] },
    relocation_backups: [],
  };
}

function makeSyncFixture(): SyncWorkspaceRaw {
  return {
    explained: [],
    diagnostics: [],
    sync: {
      initialized: true,
      sync_dir: "C:\\Users\\demo\\.berth\\sync",
      remote_url: "demo/berth-sync",
      branch: "main",
      ahead: 0,
      behind: 1,
      dirty_files: 0,
      has_conflict: false,
      can_undo: true,
      secrets: [],
    },
    restore_plan: {
      mode: "plan",
      stages: [
        { id: "pull", label: "拉取配置", status: "done", detail: "已同步" },
        { id: "tools", label: "安装工具链", status: "ready", detail: "待执行" },
      ],
    },
    skills: { bundle_dir: "", bin_dir: "", path_injected: false, targets: [] },
    journals: [],
  };
}

let currentStore: Store | null = null;
function Probe() {
  currentStore = useBerthStore();
  return null;
}

function SpaceTestHarness() {
  const s = useBerthStore();
  currentStore = s;
  const focus = s.rightDockFocus;
  const mode =
    focus?.entityType === "space-placement"
      ? "placement"
      : focus?.entityType === "space-relocate"
        ? "relocate"
        : focus?.entityType === "space-category"
          ? "category"
          : null;
  return (
    <div>
      <SpaceWorkspace />
      {mode && focus ? (
        <div data-testid="space-right-pane">
          <SpaceRightPane mode={mode} targetId={focus.entityId} mountFilter={focus.extra?.mount} />
        </div>
      ) : null}
    </div>
  );
}

describe("Wave 4 前端：目录迁移、旧缓存模式、图表接线与同步撤销", () => {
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
    currentStore = null;
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  function installBridge(overrides: Record<string, (args: readonly unknown[]) => unknown> = {}) {
    const storageRaw = makeStorageFixture();
    const syncRaw = makeSyncFixture();
    const call = vi.fn(async (method: string, args: readonly unknown[] = []) => {
      if (method in overrides) return overrides[method](args);
      switch (method) {
        case "GetHeaderSummary":
          return { version: "1.0.0-rc", platform: "windows", running_count: 0, unreg_count: 0, conflict_count: 0, hot_free_gb: 220, min_free_gb: 50, config_error_cnt: 0 };
        case "GetStorageWorkspace":
          return storageRaw;
        case "GetSyncWorkspace":
          return syncRaw;
        case "GetRuntimeWorkspace":
          return {
            managed_services: [],
            unregistered: [],
            port_bands: [
              {
                band: { id: "web", label: "Web 前端", start: 5170, end: 5180 },
                slots: [
                  { port: 5173, band_id: "web", kind: "managed", owner_label: "berth/web", project_id: "berth", service_name: "web", pid: 1001 },
                  { port: 5174, band_id: "web", kind: "unregistered", owner_label: "vite-drift", pid: 1002 },
                ],
              },
            ],
            port_listeners: [
              { port: 5173, band_id: "web", kind: "managed", owner_label: "berth/web", project_id: "berth", service_name: "web", pid: 1001 },
              { port: 5174, band_id: "web", kind: "unregistered", owner_label: "vite-drift", pid: 1002 },
            ],
            conflict_ports: [],
            gate_violations: [
              { code: "port_drift", severity: "warn", project_id: "berth", project_name: "Berth", port: 5174, summary: "端口漂移", remediation: "恢复默认端口" },
            ],
            running_count: 1,
            sampled_at: "2026-11-28T10:00:00Z",
          };
        case "GetFleetWorkspace":
          return {
            projects: [
              {
                id: "berth",
                name: "Berth",
                local_path: "C:\\workspace\\berth",
                kind: "go",
                imported: true,
                starred: false,
                service_count: 1,
                running_count: 1,
                git: { is_git_repo: true, branch: "main", dirty_count: 0, untracked_count: 0, ahead_count: 0, behind_count: 0, unpushed_count: 0 },
                artifacts: [],
                artifact_bytes: 1024 * 1024,
              },
            ],
            agents: [],
            scan_roots: [],
          };
        case "GetMonitorSnapshot":
          return {
            sampled_at: "2026-11-28T10:00:00Z",
            cpu_pct: 12,
            mem_pct: 48,
            net_rx_bps: 100,
            net_tx_bps: 50,
            disk_read_bps: 200,
            disk_write_bps: 100,
            ssd_free_gb: 220,
            min_free_gb: 50,
            dev_known: true,
            running_services: 1,
            failed_services: 0,
            wild_processes: 0,
            port_conflicts: 0,
            gpu_pct: null,
            gpu_mem_used_mb: null,
            gpu_mem_total_mb: null,
            gpu_temp_c: null,
            cpu_temp_c: null,
            fan_rpm: null,
            levels: { cpu: "ok", memory: "ok", ssd: "ok" },
            overall: "ok",
            self: { cpu_pct: 0.2, mem_mb: 32, throttled: false },
            lines: [null, null],
          };
        case "SampleMemory":
          return {
            sampled_at: "2026-11-28T10:00:00Z",
            total_gb: 32,
            available_gb: 16,
            used_pct: 50,
            vmmem_wsl_mb: 2048,
            wsl_reclaim_mode: "gradual",
            verdict: "内存充裕",
            top_processes: [],
          };
        case "GetVolumeOverview":
          return storageRaw.placement.disks;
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
        case "GetExtPlugins":
          return { market_url: "", use_mirror: true, plugins: [] };
        case "GetOpenersOverview":
          return { openers: [], preference: { defaults: {}, project_overrides: {} } };
        case "GetActivityPolicy":
          return { popup_by_kind: {}, close_behavior: "tray", pin_tool_windows: false, remember_geometry: true, middle_click_new_window: false };
        case "GetAppearance":
          return { accent: "", text_size: 100, wallpaper: "", blur: 0, veil: 20, compact_rows: false, collapsed: false };
        case "GetStatusLayout":
          return { version: 2, enabled: true, rows: [["cpu"], ["memory"]], enabled_metrics: ["cpu", "memory"] };
        case "InspectGitHubAuth":
          return { state: "signed_out", repository: "" };
        case "GetAutostart":
        case "WindowIsMaximised":
          return false;
        case "CheckForAppUpdate":
          return { available: false, current_version: "1.0.0-rc" };
        default:
          return {};
      }
    });
    vi.stubGlobal("__berthBridgeCall", call);
    vi.stubGlobal("__berthBridgeOn", () => () => undefined);
    return call;
  }

  it("自定义目录迁移触发 planRelocation 并在确认后调用 startRelocation", async () => {
    const planObj = {
      source: "C:\\Users\\demo\\huge-cache",
      destination: "D:\\dev-cache\\huge-cache",
      backup: "C:\\Users\\demo\\huge-cache.berth-old",
      id: "reloc-1",
      digest: "a".repeat(64),
    };
    const call = installBridge({
      PlanRelocation: () => planObj,
      StartRelocation: () => ({ run_id: "run-reloc-1", title: "迁移目录", status: "running", category: "relocate" }),
    });

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <SpaceTestHarness />
        </BerthStoreProvider>,
      );
    });
    await act(async () => {
      await currentStore!.refreshStorage(true);
      await flushMicrotasks();
    });

    // 打开右侧自定义迁移面板，选择源目录和目标目录并执行预检 + 开始迁移
    await clickEl(buttonByText(host, "自定义迁移目录"));
    const pane = host.querySelector<HTMLElement>('[data-testid="space-right-pane"]');
    expect(pane).toBeTruthy();

    const srcInput = pane!.querySelector<HTMLInputElement>('input[aria-label="选择源目录"]');
    const dstInput = pane!.querySelector<HTMLInputElement>('input[aria-label="选择目标目录"]');
    expect(srcInput).toBeTruthy();
    expect(dstInput).toBeTruthy();

    await act(async () => {
      setInputValue(srcInput!, "C:\\Users\\demo\\huge-cache");
      setInputValue(dstInput!, "D:\\dev-cache\\huge-cache");
    });

    await clickEl(buttonByText(pane!, "迁移预检"));
    expect(call.mock.calls.filter(([m]) => m === "PlanRelocation")).toEqual([
      ["PlanRelocation", ["C:\\Users\\demo\\huge-cache", "D:\\dev-cache\\huge-cache"]],
    ]);

    expect(pane!.textContent).toContain("预检通过");
    await clickEl(buttonByText(pane!, "开始迁移"));

    expect(call.mock.calls.filter(([m]) => m === "StartRelocation")).toEqual([
      ["StartRelocation", [planObj, true]],
    ]);
    expect(call.mock.calls.filter(([m]) => m === "OpenAgentActivity")).toEqual([
      ["OpenAgentActivity", ["run-reloc-1"]],
    ]);
  });

  it("环境变量切盘选择 oldCacheMode='migrate' 时调用 ApplyPlacementWithMode，默认 'keep' 调用 ApplyPlacement", async () => {
    const call = installBridge({
      ApplyPlacementWithMode: () => makeStorageFixture().placement,
      ApplyPlacement: () => makeStorageFixture().placement,
    });

    // 直接验证 client.ts 契约
    await berthApi.applyPlacement(["go-cache"], [], "", 0);
    await berthApi.applyPlacement(["go-cache"], [], "", 0, "keep");
    await berthApi.applyPlacement(["go-cache"], [], "", 0, "migrate");
    expect(call.mock.calls.filter(([m]) => m === "ApplyPlacement")).toHaveLength(2);
    expect(call.mock.calls.filter(([m]) => m === "ApplyPlacementWithMode")).toEqual([
      ["ApplyPlacementWithMode", [["go-cache"], [], "", 0, "migrate"]],
    ]);

    call.mockClear();

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <SpaceTestHarness />
        </BerthStoreProvider>,
      );
    });
    await act(async () => {
      await currentStore!.refreshStorage(true);
      await flushMicrotasks();
    });

    const row = Array.from(host.querySelectorAll<HTMLElement>("[data-placement-row]")).find((el) =>
      el.textContent?.includes("npm 缓存"),
    );
    expect(row).toBeTruthy();
    await clickEl(buttonByText(row!, "去治理"));

    const pane = host.querySelector<HTMLElement>('[data-testid="space-right-pane"]')!;
    expect(pane).toBeTruthy();
    const modeTabs = pane.querySelector<HTMLElement>('[role="tablist"][aria-label="旧缓存处置方式"]');
    expect(modeTabs).toBeTruthy();
    await clickEl(buttonByText(modeTabs!, "迁至新盘并回收旧目录"));

    await clickEl(buttonByText(pane, "改到固态盘"));
    const confirmRow = pane.querySelector<HTMLElement>(".inline-confirm-row");
    expect(confirmRow?.textContent).toContain("复制旧缓存到新盘后将旧目录移入回收站");
    await clickEl(buttonByText(confirmRow!, "改到固态盘"));

    expect(call.mock.calls.filter(([m]) => m === "ApplyPlacementWithMode")).toEqual([
      ["ApplyPlacementWithMode", [["npm-cache"], [], "", 0, "migrate"]],
    ]);
    expect(call.mock.calls.filter(([m]) => m === "ApplyPlacement")).toEqual([]);
  });

  it("buildUnifiedRecycleItems 允许勾选多余旧版本工具链并保护当前激活版本，VolumeOverview/Treemap/PortBandStrip/MemoryBreakdownBar/FleetOverviewCharts 正确接线", async () => {
    const storageRaw = makeStorageFixture();
    const recycleItems = buildUnifiedRecycleItems(storageRaw);
    const activeTool = recycleItems.find((i) => i.path === "C:\\Go\\1.23\\bin\\go.exe");
    const oldTool = recycleItems.find((i) => i.path === "C:\\Go\\1.21\\bin\\go.exe");
    expect(activeTool?.grade).toBe("skip");
    expect(oldTool?.grade).toBe("warn");

    const treeNodes = buildRecycleTreemapNodes(recycleItems);
    expect(treeNodes.some((n) => n.id === oldTool?.id && !n.locked)).toBe(true);
    expect(treeNodes.some((n) => n.id === activeTool?.id && n.locked)).toBe(true);

    installBridge();
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <SpaceTestHarness />
        </BerthStoreProvider>,
      );
    });
    await act(async () => {
      await currentStore!.refreshStorage(true);
      await flushMicrotasks();
    });

    // VolumeOverview 已挂载
    expect(
      Array.from(host.querySelectorAll("section")).find((s) => s.getAttribute("aria-label") === "卷 D:\\"),
    ).toBeTruthy();

    // 点击 VolumeOverview 缓存图例直接在右侧展开缓存分类明细，不强制切离卷总览页
    const cacheLegendBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".macos-storage-legend button")).find(
      (b) => b.textContent?.includes("缓存"),
    );
    expect(cacheLegendBtn).toBeTruthy();
    await clickEl(cacheLegendBtn!);
    expect(currentStore!.spaceTab).toBe("volumes");
    expect(currentStore!.rightDockFocus?.entityType).toBe("space-category");
    expect(currentStore!.rightDockFocus?.entityId).toBe("cache");
    expect(host.querySelector('[data-testid="space-right-pane"]')).toBeTruthy();

    // 切到回收页：矩形树图默认收纳在可收起辅助条内，点击展开后渲染并支持点击节点联动右侧分类明细
    await act(async () => {
      currentStore!.clearRightDockFocus();
      currentStore!.setSpaceTab("recycle");
      await flushMicrotasks();
    });
    expect(host.querySelector('[aria-label="可回收空间分布矩形树图"]')).toBeNull();
    const treemapToggle = Array.from(host.querySelectorAll<HTMLButtonElement>(".tuck-strip-toggle")).find((b) =>
      b.textContent?.includes("可回收空间分布图"),
    );
    expect(treemapToggle).toBeTruthy();
    expect(treemapToggle?.getAttribute("aria-expanded")).toBe("false");
    await clickEl(treemapToggle!);
    expect(treemapToggle?.getAttribute("aria-expanded")).toBe("true");
    const treemap = host.querySelector<HTMLElement>('[aria-label="可回收空间分布矩形树图"]');
    expect(treemap).toBeTruthy();
    await clickEl(treemap!);
    expect(currentStore!.rightDockFocus?.entityType).toBe("space-category");
    expect(host.querySelector('[data-testid="space-right-pane"]')).toBeTruthy();
  });

  it("MachineWorkspace 挂载 PortBandStrip 与 MemoryBreakdownBar，FleetWorkspace 可收起与展开舰队概览图谱", async () => {
    installBridge();
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <Probe />
          <MachineWorkspace />
          <ProjectsWorkspace />
        </BerthStoreProvider>,
      );
    });
    await act(async () => {
      await Promise.all([
        currentStore!.refreshRuntime(true),
        currentStore!.refreshMachine(true),
        currentStore!.refreshFleet(true),
      ]);
      await flushMicrotasks();
    });

    // resources tab: MemoryBreakdownBar
    expect(host.querySelector('[aria-label="系统与虚拟化内存占比条"]')).toBeTruthy();

    // ports tab: PortBandStrip + driftPorts + 点击槽位联动筛选
    await act(async () => {
      currentStore!.setMachineTab("ports");
      await flushMicrotasks();
    });
    const strip = host.querySelector<HTMLElement>('section[aria-label="活跃开发端口分布"]');
    expect(strip).toBeTruthy();
    const driftChip = strip!.querySelector<HTMLButtonElement>('button[data-state="drift"]');
    expect(driftChip).toBeTruthy();
    expect(driftChip?.textContent).toContain(":5174");
    await clickEl(driftChip!);

    const portSearch = host.querySelector<HTMLInputElement>('input[aria-label="查找端口或进程"]');
    expect(portSearch?.value).toBe("5174");

    // FleetWorkspace: 舰队概览图谱默认收纳在 TuckStrip 中，点击展开后渲染 FleetOverviewCharts
    expect(host.querySelector('[aria-label="仓库状态环图"]')).toBeNull();
    const fleetChartToggle = Array.from(host.querySelectorAll<HTMLButtonElement>(".tuck-strip-toggle")).find((b) =>
      b.textContent?.includes("项目与仓库分布图表"),
    );
    expect(fleetChartToggle).toBeTruthy();
    await clickEl(fleetChartToggle!);
    expect(host.querySelector('[aria-label="仓库状态环图"]')).toBeTruthy();
  });

  it("SyncWorkspace 展示 syncPreview.changes 文件明细、挂载 RestorePipelineGraph 并调用 undoSyncPull", async () => {
    const previewResp: SyncPreview = {
      direction: "pull",
      digest: "deadbeef12345678",
      can_undo: true,
      changes: [
        { path: "user.toml", kind: "modified" },
        { path: "projects/demo.toml", kind: "added" },
        { path: "legacy.toml", kind: "deleted" },
      ],
    };
    const call = installBridge({
      PreviewSync: () => previewResp,
      UndoSyncPull: () => makeSyncFixture().sync,
    });

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <Probe />
          <SettingsWorkspace
            appearance={{
              accent: "",
              text_size: 100,
              blur: 0,
              veil: 20,
              sidebar: 220,
              collapsed: false,
              pinned: false,
              status_bar: true,
              wallpaper: "",
              taskbar: false,
              taskbar_side: "tray",
              strip_bars: true,
              strip_rows: 1,
              strip_mono: false,
            }}
            themeMode="light"
            onThemeModeChange={() => undefined}
            onAppearanceChange={() => undefined}
            onWallpaperChange={() => undefined}
          />
        </BerthStoreProvider>,
      );
    });
    await act(async () => {
      currentStore!.setSettingsTab("sync");
      await currentStore!.refreshSync(true);
      await flushMicrotasks();
    });

    // RestorePipelineGraph 渲染
    expect(host.textContent).toContain("新设备恢复阶段");

    // 预览拉取并展示变更文件明细
    await clickEl(buttonByText(host, "拉取预览"));
    const changeList = host.querySelector<HTMLElement>('[aria-label="同步变更明细"]');
    expect(changeList).toBeTruthy();
    expect(changeList?.textContent).toContain("user.toml");
    expect(changeList?.textContent).toContain("修改");
    expect(changeList?.textContent).toContain("projects/demo.toml");
    expect(changeList?.textContent).toContain("新增");
    expect(changeList?.textContent).toContain("legacy.toml");
    expect(changeList?.textContent).toContain("删除");

    // 撤销上次拉取 -> ConfirmDialog -> UndoSyncPull + 刷新
    call.mockClear();
    await clickEl(buttonByText(host, "撤销上次拉取"));
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="撤销上次拉取"]');
    expect(dialog).toBeTruthy();
    await clickEl(buttonByText(dialog!, "确认撤销"));

    expect(call.mock.calls.filter(([m]) => m === "UndoSyncPull")).toHaveLength(1);
    expect(call.mock.calls.filter(([m]) => m === "GetSyncWorkspace").length).toBeGreaterThanOrEqual(1);
  });
});
