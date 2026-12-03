/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { TrayPopoverApp } from "../TrayPopoverApp";
import type { MonitorView, SSHHostEntry, SSHHostView, TrayPopoverSnapshot } from "../api/types";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";
import { HostsWorkspace, parseSSHCommandInput } from "../workspaces/SSHWorkspace";

function setInputValue(input: HTMLInputElement, value: string): void {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  desc?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeMockMonitor(): MonitorView {
  return {
    sampled_at: "2026-11-24T14:55:00Z",
    cpu_pct: 24.6,
    mem_pct: 52.3,
    disk_read_bps: 2 * 1024 * 1024,
    disk_write_bps: 1024 * 1024,
    net_rx_bps: 384 * 1024,
    net_tx_bps: 96 * 1024,
    ssd_free_gb: 215,
    min_free_gb: 120,
    dev_known: true,
    running_services: 1,
    failed_services: 0,
    wild_processes: 1,
    port_conflicts: 0,
    gpu_pct: 14,
    gpu_mem_used_mb: 1420,
    gpu_mem_total_mb: 8192,
    gpu_temp_c: 47,
    cpu_temp_c: 54,
    fan_rpm: 1680,
    active_tasks: 0,
    pending_approvals: 0,
    levels: {
      cpu: "ok",
      gpu: "ok",
      memory: "ok",
      sensors: "ok",
      fan: "ok",
      network: "ok",
      disk: "ok",
      ssd: "ok",
      services: "ok",
      wild: "warn",
      task: "ok",
      agent: "ok",
    },
    overall: "ok",
    self: { cpu_pct: 0.3, mem_mb: 28, throttled: false },
    lines: [null, null],
    trends: [
      {
        ts: 1700000040,
        cpu_pct: 22,
        mem_pct: 51,
        disk_read_bps: 1024 * 1024,
        disk_write_bps: 512 * 1024,
        net_rx_bps: 256 * 1024,
        net_tx_bps: 64 * 1024,
      },
      {
        ts: 1700000100,
        cpu_pct: 24.6,
        mem_pct: 52.3,
        disk_read_bps: 2 * 1024 * 1024,
        disk_write_bps: 1024 * 1024,
        net_rx_bps: 384 * 1024,
        net_tx_bps: 96 * 1024,
      },
    ],
    top: [],
  };
}

function makeMockTraySnapshot(): TrayPopoverSnapshot {
  return {
    connected: true,
    cpu_pct: 24.6,
    mem_pct: 52.3,
    vmmem_wsl_mb: 512,
    hot_free_gb: 215,
    running_services: [
      {
        project_id: "berth",
        project_name: "Berth",
        name: "api",
        command: "go run ./cmd/api",
        working_dir: "C:\\workspace\\berth",
        status: "Running",
        running: true,
        health: "Ready",
        readiness_check: true,
        pid: 4120,
        port: 3000,
        restarts: 0,
        exit_code: 0,
        approval_required: false,
        sparkline: [
          { ts: 1700000040, cpu: 1.4, mem_mb: 88 },
          { ts: 1700000100, cpu: 2.1, mem_mb: 92 },
        ],
      },
    ],
    top_unregistered: [
      {
        identity: { pid: 8821, create_time: 1700000100, exe: "node.exe", name: "node.exe" },
        short_label: "vite dev",
        cmdline: "node vite --port 5173",
        cwd: "C:\\workspace\\berth\\frontend",
        project_name: "berth-web",
        ports: [5173],
        cpu_percent: 4.2,
        mem_mb: 164,
      },
    ],
    trends: [],
    primary_line: "Berth",
    secondary_line: "1 受管服务 · 1 未登记端口",
    health_issues: [],
  };
}

function stubCommonGlobals(reducedMotion = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? reducedMotion : query.includes("dark"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

function makeBaseBridgeResponses(overrides: Record<string, (args: readonly unknown[]) => unknown> = {}) {
  return vi.fn(async (method: string, args: readonly unknown[] = []) => {
    if (method in overrides) {
      return overrides[method](args);
    }
    switch (method) {
      case "GetHeaderSummary":
        return {
          version: "1.0.0-rc",
          platform: "windows",
          running_count: 1,
          unreg_count: 1,
          conflict_count: 0,
          hot_free_gb: 215,
          config_error_cnt: 0,
        };
      case "GetRuntimeWorkspace":
        return {
          managed_services: [],
          unregistered: [],
          port_bands: [],
          port_listeners: [],
          conflict_ports: [],
          gate_violations: [],
          running_count: 0,
          sampled_at: "2026-11-24T14:55:00Z",
        };
      case "GetServiceStates":
      case "GetPlugins":
      case "GetProjectActionRuns":
      case "ListPendingApprovals":
      case "GetRemoteRecipes":
      case "GetIgnoredProcessPatterns":
      case "ListSSHHosts":
      case "DiscoverSSHConfigHosts":
      case "GetVolumeOverview":
      case "ListManagedGitHubRepos":
      case "ListStarredGitHubRepos":
      case "GetDetectedAgents":
        return [];
      case "GetExtPlugins":
        return { market_url: "", use_mirror: true, plugins: [] };
      case "GetFleetWorkspace":
        return { projects: [], agents: [], scan_roots: [] };
      case "GetStorageWorkspace":
        return {
          placement: { status: "ok", message: "", hot_root: "D:\\", hot_free_gb: 215, min_free_gb: 120, ask: [], remind: [], pending_restart: [], disks: [], flows: [], items: [], checked_at: "", cached: true },
          volume_usage: [],
          tool_caches: [],
          toolchains: [],
          artifacts: [],
          docker: { available: false, containers: [], images: [], volumes: [], notes: [] },
          tasks: [],
          preflight: { blocked: false, checks: [], software_list: [] },
          relocation_backups: [],
        };
      case "GetSyncWorkspace":
        return {
          explained: [],
          diagnostics: [],
          sync: { initialized: false, sync_dir: "", ahead: 0, behind: 0, dirty_files: 0, has_conflict: false, secrets: [] },
          restore_plan: { mode: "plan", stages: [] },
          skills: { bundle_dir: "", bin_dir: "", path_injected: false, targets: [] },
          journals: [],
        };
      case "GetSSHPoolStats":
        return { active_connections: 0, max_connections: 16, active_channels: 0, reuses: 0, reconnects: 0, prod_approved: false, approval_remain_sec: 0 };
      case "GetOpenersOverview":
        return { openers: [], preference: { defaults: {}, project_overrides: {} } };
      case "GetActivityPolicy":
        return { popup_by_kind: {}, close_behavior: "hide", pin_tool_windows: false, remember_geometry: true, middle_click_new_window: false };
      case "GetAppearance":
        return { accent: "", text_size: 100, wallpaper: "", blur: 0, veil: 20, compact_rows: false, collapsed: false };
      case "GetStatusLayout":
        return { version: 2, enabled: true, rows: [["cpu"], ["memory"]], enabled_metrics: ["cpu", "memory"] };
      case "GetMonitorSnapshot":
        return makeMockMonitor();
      case "GetTrayPopover":
        return makeMockTraySnapshot();
      case "WindowIsMaximised":
      case "GetAutostart":
        return false;
      case "CheckForAppUpdate":
        return { available: false, current_version: "1.0.0-rc" };
      case "InspectGitHubAuth":
        return { state: "logged_out" };
      case "SampleMemory":
        return { total_mb: 32768, used_mb: 16384, avail_mb: 16384, used_pct: 50, vmmem_mb: 512, top: [] };
      default:
        return {};
    }
  });
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("第二轮现代桌面质感精修核心单测", () => {
  it("parseSSHCommandInput 正确解析完整 ssh 命令、ssh:// URI 与 user@host:port 等多种格式", () => {
    expect(parseSSHCommandInput("ssh -p 2222 deploy@38.246.245.38 -i ~/.ssh/id_ed25519")).toEqual({
      host: "38.246.245.38",
      port: 2222,
      user: "deploy",
      key_path: "~/.ssh/id_ed25519",
      auth_mode: "key",
      name: "38.246.245.38",
    });

    expect(parseSSHCommandInput("ssh://ubuntu@10.0.0.8:2200")).toEqual({
      host: "10.0.0.8",
      port: 2200,
      user: "ubuntu",
      name: "10.0.0.8",
    });

    expect(parseSSHCommandInput("root@caowo.fun:22")).toEqual({
      host: "caowo.fun",
      port: 22,
      user: "root",
      name: "caowo",
    });

    expect(parseSSHCommandInput("`ssh -p2202 -l ops caowo.fun ls -la`")).toEqual({
      host: "caowo.fun",
      port: 2202,
      user: "ops",
      name: "caowo",
    });

    expect(parseSSHCommandInput("ssh [2001:db8::1]:2222")).toEqual({
      host: "2001:db8::1",
      port: 2222,
      name: "2001:db8::1",
    });

    expect(parseSSHCommandInput("   ")).toBeNull();
  });

  it("TrayPopoverApp 无 surface-enter、12 格全带 SVG 图标、合并展示受管与未登记端口并触发 ResizePopover", async () => {
    stubCommonGlobals(true);

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const h = this.classList?.contains("tray-popover-shell") ? 419 : 25;
      return {
        x: 0,
        y: 0,
        width: 405,
        height: h,
        top: 0,
        left: 0,
        right: 405,
        bottom: h,
        toJSON: () => ({}),
      };
    });

    const call = makeBaseBridgeResponses();
    vi.stubGlobal("__berthBridgeCall", call);
    vi.stubGlobal("__berthBridgeOn", () => () => undefined);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<TrayPopoverApp />);
      });
      await act(async () => {
        await flushMicrotasks();
      });

      const shell = host.querySelector<HTMLElement>(".tray-popover-shell");
      expect(shell).toBeTruthy();
      expect(shell?.classList.contains("surface-enter")).toBe(false);

      const cells = Array.from(host.querySelectorAll<HTMLButtonElement>(".tray-grid-12 .tray-cell-card"));
      expect(cells).toHaveLength(12);
      for (const cell of cells) {
        const iconSvg = cell.querySelector(".tray-cell-head svg");
        expect(iconSvg).toBeTruthy();
      }

      const activeSection = host.querySelector<HTMLElement>('section[aria-label="活跃服务与开发端口"]');
      expect(activeSection).toBeTruthy();
      expect(activeSection?.textContent).toContain("Berth · api");
      expect(activeSection?.textContent).toContain(":3000");
      expect(activeSection?.textContent).toContain("vite dev · berth-web");
      expect(activeSection?.textContent).toContain(":5173");

      const resizeCalls = call.mock.calls.filter(([method]) => method === "ResizePopover");
      expect(resizeCalls.length).toBeGreaterThanOrEqual(1);
      expect(resizeCalls[0][1]).toEqual([419]);
    } finally {
      rectSpy.mockRestore();
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("HostsWorkspace 点击主机卡片在右侧操作区打开单机详情并编辑配置，调用 SaveSSHHost 后同步刷新一级列表", async () => {
    stubCommonGlobals(true);

    let savedHosts: SSHHostView[] = [
      {
        id: "caowo",
        name: "caowo.fun",
        host: "caowo.fun",
        port: 22,
        user: "root",
        auth_mode: "key",
        key_path: "~/.ssh/id_ed25519",
        env_tag: "dev",
        require_confirm: false,
        note: "初始节点",
        has_secret: false,
      },
    ];

    const call = makeBaseBridgeResponses({
      ListSSHHosts: () => savedHosts.map((h) => ({ ...h })),
      SaveSSHHost: (args) => {
        const entry = args[0] as SSHHostEntry;
        const nextView: SSHHostView = {
          ...entry,
          id: entry.id || "caowo",
          has_secret: false,
        };
        savedHosts = savedHosts.map((h) => (h.id === nextView.id ? nextView : h));
        return nextView;
      },
    });
    vi.stubGlobal("__berthBridgeCall", call);
    vi.stubGlobal("__berthBridgeOn", () => () => undefined);

    function HostsWithRightPane() {
      const store = useBerthStore();
      return (
        <div>
          <HostsWorkspace />
          {store.rightDockFocus?.entityType === "host" ? (
            <div data-testid="host-right-pane">
              <HostsWorkspace
                standaloneHostId={store.rightDockFocus.entityId}
                initialHostSubTab={store.rightDockFocus.tab}
                embeddedInPane
              />
            </div>
          ) : null}
        </div>
      );
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <BerthStoreProvider>
            <HostsWithRightPane />
          </BerthStoreProvider>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });

      const foldCard = host.querySelector<HTMLElement>(".fold-card");
      expect(foldCard).toBeTruthy();
      expect(foldCard?.textContent).toContain("caowo.fun");
      expect(foldCard?.textContent).toContain("root@caowo.fun:22");
      expect(foldCard?.querySelector(".fold-card-body")).toBeNull();

      const triggerBtn = foldCard!.querySelector<HTMLButtonElement>("button.fold-card-trigger");
      expect(triggerBtn).toBeTruthy();
      await act(async () => {
        triggerBtn?.click();
        await flushMicrotasks();
      });

      const rightPane = host.querySelector<HTMLElement>('[data-testid="host-right-pane"]');
      expect(rightPane).toBeTruthy();

      const editBtn = Array.from(rightPane!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "编辑",
      );
      expect(editBtn).toBeTruthy();

      await act(async () => {
        editBtn?.click();
      });

      expect(rightPane?.textContent).toContain("编辑主机配置");
      const portInput = rightPane!.querySelector<HTMLInputElement>('input[aria-label="SSH 端口"]');
      const noteInput = rightPane!.querySelector<HTMLTextAreaElement>('textarea[aria-label="主机备注"]');
      expect(portInput).toBeTruthy();
      expect(noteInput).toBeTruthy();

      await act(async () => {
        setInputValue(portInput!, "2222");
        const taProto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
        taProto?.set?.call(noteInput!, "主力边缘节点");
        noteInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const saveBtn = Array.from(rightPane!.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "保存",
      );
      expect(saveBtn).toBeTruthy();

      await act(async () => {
        saveBtn?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });

      const saveCalls = call.mock.calls.filter(([method]) => method === "SaveSSHHost");
      expect(saveCalls).toHaveLength(1);
      const sentEntry = (saveCalls[0][1] as unknown[])[0] as SSHHostEntry;
      expect(sentEntry.id).toBe("caowo");
      expect(sentEntry.port).toBe(2222);
      expect(sentEntry.note).toBe("主力边缘节点");

      // 保存完成后折叠编辑表单并同步更新一级主列表展示地址与备注
      const editCollapse = Array.from(rightPane!.querySelectorAll<HTMLElement>(".collapse-grid")).find((el) =>
        el.textContent?.includes("编辑主机配置"),
      );
      expect(editCollapse).toBeTruthy();
      expect(editCollapse?.getAttribute("data-open")).toBe("false");
      expect(editCollapse?.getAttribute("aria-hidden")).toBe("true");
      expect(foldCard?.textContent).toContain("root@caowo.fun:2222");
      expect(foldCard?.textContent).toContain("主力边缘节点");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("App 的 Ctrl+K 命令面板支持 ArrowDown 切换高亮项并按 Enter 执行对应动作后自动关闭", async () => {
    stubCommonGlobals(true);
    localStorage.setItem("berth.theme.mode", "dark");

    const call = makeBaseBridgeResponses();
    vi.stubGlobal("__berthBridgeCall", call);
    vi.stubGlobal("__berthBridgeOn", () => () => undefined);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <BerthStoreProvider>
            <App />
          </BerthStoreProvider>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

      // 触发 Ctrl+K 打开命令面板
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
      });

      const listbox = document.body.querySelector<HTMLElement>('[role="listbox"][aria-label="匹配命令"]');
      expect(listbox).toBeTruthy();

      const paletteInput = document.body.querySelector<HTMLInputElement>("input.command-palette-input");
      expect(paletteInput).toBeTruthy();

      // 初始第 0 项（切换深色主题）高亮
      const item0Before = listbox!.querySelector<HTMLButtonElement>('[data-palette-index="0"]');
      expect(item0Before?.dataset.active).toBe("true");
      expect(item0Before?.textContent).toContain("切换深色主题");

      // 按 ArrowDown 切换高亮至第 1 项（切换浅色主题）
      await act(async () => {
        paletteInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });

      const item1After = listbox!.querySelector<HTMLButtonElement>('[data-palette-index="1"]');
      expect(item1After?.dataset.active).toBe("true");
      expect(item1After?.getAttribute("aria-selected")).toBe("true");
      expect(item1After?.textContent).toContain("切换浅色主题");

      // 按 Enter 执行「切换浅色主题」并关闭面板
      await act(async () => {
        paletteInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
      expect(document.body.querySelector('[role="listbox"][aria-label="匹配命令"]')).toBeNull();
      expect(host.textContent).toContain("已切换浅色主题");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
