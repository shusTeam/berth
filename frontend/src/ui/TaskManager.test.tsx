/* @vitest-environment jsdom */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { TaskManagerSnapshot } from "../api/actions";
import { BerthStoreProvider } from "../state/BerthStore";
import { TaskManager } from "../workspaces/TaskManager";
import { ActionButton, FilterChipBar } from "./primitives";

function makeSnapshot(processes: TaskManagerSnapshot["processes"]): TaskManagerSnapshot {
  return {
    sampled_at: "2026-11-24T10:00:00Z",
    cpu_pct: 22.5,
    mem_pct: 48.0,
    disk_read_bps: 1024,
    disk_write_bps: 2048,
    net_rx_bps: 4096,
    net_tx_bps: 512,
    ssd_free_gb: 120,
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
    levels: {},
    overall: "ok",
    self: { cpu_pct: 0.4, mem_mb: 32, throttled: false },
    lines: [null, null],
    trends: [],
    processes,
  };
}

describe("TaskManager 防跳行稳定排序、范围筛选与公共组件", () => {
  it("默认隐藏系统进程、stable 模式下 CPU 飙升 100% 不跳行且原地更新数值，点击重排或列头后重算顺序", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));

    const initialSnap = makeSnapshot([
      {
        pid: 1001,
        created: 100,
        name: "go.exe",
        category: "project",
        project_id: "berth",
        project: "berth",
        cpu: 18.0,
        memory: 256 * 1024 * 1024,
      },
      {
        pid: 1002,
        created: 200,
        name: "node.exe",
        category: "devtool",
        cpu: 1.0,
        memory: 128 * 1024 * 1024,
      },
      {
        pid: 404,
        created: 50,
        name: "svchost.exe",
        category: "system",
        cpu: 9.0,
        memory: 64 * 1024 * 1024,
      },
    ]);

    const listeners = new Map<string, Set<(data: unknown) => void>>();
    const emit = (name: string, data: unknown) => {
      for (const cb of listeners.get(name) ?? []) cb(data);
    };

    const call = vi.fn(async (method: string) => {
      if (method === "TaskManager" || method === "GetTaskManager") return initialSnap;
      if (method === "GetHeaderSummary") {
        return {
          version: "1.0.0",
          platform: "windows",
          running_count: 1,
          unreg_count: 0,
          conflict_count: 0,
          hot_free_gb: 120,
          config_error_cnt: 0,
        };
      }
      if (method === "GetRuntime") {
        return {
          managed_services: [],
          unregistered: [],
          port_bands: [],
          port_listeners: [],
          conflict_ports: [],
          gate_violations: [],
          running_count: 0,
          sampled_at: "2026-11-24T10:00:00Z",
        };
      }
      if (method === "GetMonitor") return initialSnap;
      if (method === "GetAppearance") return { theme: "light", accent: "blue", compact: false, font_scale: 100 };
      if (method === "GetStatusLayout") return { version: 1, enabled: true, rows: [], enabled_metrics: [] };
      if (method === "ListPlugins") return [];
      if (method === "ListExtPlugins") return { market_url: "", use_mirror: true, plugins: [] };
      if (method === "ListFleet") return { projects: [], agents: [] };
      if (method === "GetStorage") return { volumes: [], categories: [], usage: [], relocations: [] };
      if (method === "ListSSHHosts") return [];
      if (method === "GetSSHPoolStats") return { active_connections: 0, max_connections: 16, active_channels: 0 };
      if (method === "GetProjectActionRuns" || method === "ListPendingApprovals" || method === "GetRemoteRecipes" || method === "GetIgnoredProcessPatterns") return [];
      if (method === "GetOpenersOverview") return { openers: [], preference: { defaults: {}, project_overrides: {} } };
      if (method === "GetActivityPolicy") return { popup_by_kind: {}, close_behavior: "hide", pin_tool_windows: false, remember_geometry: true, middle_click_new_window: false };
      return {};
    });

    vi.stubGlobal("__berthBridgeCall", call);
    vi.stubGlobal("__berthBridgeOn", (name: string, callback: (data: unknown) => void) => {
      const set = listeners.get(name) ?? new Set();
      set.add(callback);
      listeners.set(name, set);
      return () => {
        set.delete(callback);
      };
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    const getBodyRows = () => Array.from(host.querySelectorAll<HTMLTableRowElement>("tbody tr"));
    const getRowSummary = () =>
      getBodyRows().map((tr) => ({
        name: tr.cells[0]?.textContent?.trim() ?? "",
        cpu: tr.cells[2]?.textContent?.trim() ?? "",
      }));

    try {
      await act(async () => {
        root.render(
          <BerthStoreProvider>
            <TaskManager embedded />
          </BerthStoreProvider>,
        );
      });

      // Push initial snapshot via tasks:changed
      await act(async () => {
        emit("tasks:changed", initialSnap);
      });

      // 1. Default "开发相关" hides svchost.exe (system), shows go.exe (18.0%) first and node.exe (1.0%) second.
      const rows1 = getRowSummary();
      expect(rows1).toHaveLength(2);
      expect(rows1[0].name).toContain("go.exe");
      expect(rows1[0].cpu).toBe("18.0%");
      expect(rows1[1].name).toContain("node.exe");
      expect(rows1[1].cpu).toBe("1.0%");
      expect(host.textContent).not.toContain("svchost.exe");

      // 2. Push second tasks:changed where row #2 (node.exe) spikes from 1.0% to 45.0% (> go.exe's 12.0%).
      const spikedSnap = makeSnapshot([
        {
          pid: 1001,
          created: 100,
          name: "go.exe",
          category: "project",
          project_id: "berth",
          project: "berth",
          cpu: 12.0,
          memory: 256 * 1024 * 1024,
        },
        {
          pid: 1002,
          created: 200,
          name: "node.exe",
          category: "devtool",
          cpu: 45.0,
          memory: 128 * 1024 * 1024,
        },
        {
          pid: 404,
          created: 50,
          name: "svchost.exe",
          category: "system",
          cpu: 9.0,
          memory: 64 * 1024 * 1024,
        },
      ]);

      await act(async () => {
        emit("tasks:changed", spikedSnap);
      });

      // DOM row order must stay 100% pinned in stable mode, while numeric CPU updates in-place to 45.0%!
      const rows2 = getRowSummary();
      expect(rows2).toHaveLength(2);
      expect(rows2[0].name).toContain("go.exe");
      expect(rows2[0].cpu).toBe("12.0%");
      expect(rows2[1].name).toContain("node.exe");
      expect(rows2[1].cpu).toBe("45.0%");

      // 3. Clicking "重排" button recomputes order so node.exe (45.0%) moves to row #1.
      const resortBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("重排"),
      );
      expect(resortBtn).toBeTruthy();
      await act(async () => {
        resortBtn?.click();
      });

      const rows3 = getRowSummary();
      expect(rows3[0].name).toContain("node.exe");
      expect(rows3[0].cpu).toBe("45.0%");
      expect(rows3[1].name).toContain("go.exe");
      expect(rows3[1].cpu).toBe("12.0%");

      // 4. Clicking CPU column header reverses sort direction (ascending: go.exe 12.0% first).
      const cpuHeaderBtn = host.querySelector<HTMLButtonElement>("thead th:nth-child(3) button");
      expect(cpuHeaderBtn).toBeTruthy();
      await act(async () => {
        cpuHeaderBtn?.click();
      });
      const rows4 = getRowSummary();
      expect(rows4[0].name).toContain("go.exe");
      expect(rows4[1].name).toContain("node.exe");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("FilterChipBar 支持 moreItems 激活态回显，ActionButton 支持 variant=ghost", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));

    const ghostClicked = vi.fn();
    type FilterVal = "all" | "running" | "artifacts" | "unregistered";

    function Harness() {
      const [val, setVal] = useState<FilterVal>("all");
      return (
        <div>
          <FilterChipBar<FilterVal>
            ariaLabel="项目筛选"
            value={val}
            onChange={setVal}
            items={[
              { value: "all", label: "全部", count: 8 },
              { value: "running", label: "运行中", count: 2 },
            ]}
            moreItems={[
              { value: "artifacts", label: "有构建产物", count: 3 },
              { value: "unregistered", label: "有未登记进程", count: 1 },
            ]}
          />
          <ActionButton variant="ghost" size="sm" onClick={ghostClicked}>
            次要操作
          </ActionButton>
        </div>
      );
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<Harness />);
      });

      // Verify ActionButton variant="ghost"
      const ghostBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("次要操作"),
      );
      expect(ghostBtn).toBeTruthy();
      expect(ghostBtn?.className).toContain("btn-ghost");
      await act(async () => {
        ghostBtn?.click();
      });
      expect(ghostClicked).toHaveBeenCalledOnce();

      // Open "更多筛选" popover and select "有构建产物"
      const moreTrigger = host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
      expect(moreTrigger?.textContent).toContain("更多筛选");
      expect(moreTrigger?.dataset.active).toBeUndefined();

      await act(async () => {
        moreTrigger?.click();
      });
      const menuItem = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find((b) =>
        b.textContent?.includes("有构建产物"),
      );
      expect(menuItem).toBeTruthy();

      await act(async () => {
        menuItem?.click();
      });

      // Active-state readout must appear on the trigger chip
      const updatedTrigger = host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
      expect(updatedTrigger?.dataset.active).toBe("true");
      expect(updatedTrigger?.textContent).toContain("有构建产物");
      expect(updatedTrigger?.textContent).toContain("3");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
