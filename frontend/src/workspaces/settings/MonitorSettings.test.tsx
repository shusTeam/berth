/* @vitest-environment jsdom */
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TrayPopoverApp } from "../../TrayPopoverApp";
import type { Appearance, MonitorThresholds, MonitorView, StatusLayoutConfig, TrayPopoverSnapshot } from "../../api/types";
import { BerthStoreProvider } from "../../state/BerthStoreProvider";
import { useSettingsStore } from "../../state/settings";
import { createStrictDesktopMock } from "../../test/strictBridgeMock";
import { Switch } from "../../ui/form";
import { StatusbarSettingsView } from "./StatusbarSettingsView";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeMonitor(overrides: Partial<MonitorView> = {}): MonitorView {
  return {
    sampled_at: "2026-12-06T09:00:00Z",
    cpu_pct: 18,
    mem_pct: 52,
    net_rx_bps: 120 * 1024,
    net_tx_bps: 24 * 1024,
    disk_read_bps: 512 * 1024,
    disk_write_bps: 256 * 1024,
    ssd_free_gb: 117,
    min_free_gb: 200,
    battery_pct: 82,
    battery_charging: true,
    dev_known: true,
    running_services: 1,
    failed_services: 0,
    wild_processes: 1,
    port_conflicts: 0,
    active_tasks: 0,
    pending_approvals: 0,
    gpu_pct: 12,
    gpu_mem_used_mb: null,
    gpu_mem_total_mb: null,
    gpu_temp_c: 48,
    cpu_temp_c: 55,
    fan_rpm: 2150,
    levels: {
      cpu: "ok",
      gpu: "ok",
      memory: "ok",
      sensors: "ok",
      fan: "ok",
      network: "ok",
      disk: "ok",
      ssd: "warn",
      battery: "ok",
      services: "ok",
      wild: "warn",
      task: "dim",
      agent: "dim",
    },
    overall: "warn",
    self: { cpu_pct: 0.2, mem_mb: 24, throttled: false },
    lines: [null, null],
    trends: [],
    top: [],
    ...overrides,
  };
}

function makeAppearance(): Appearance {
  return {
    accent: "",
    text_size: 100,
    blur: 0,
    veil: 76,
    sidebar: 199,
    collapsed: false,
    compact_rows: false,
    pinned: false,
    status_bar: false,
    wallpaper: "",
    taskbar: true,
    taskbar_side: "tray",
    strip_bars: true,
    strip_rows: 2,
    strip_mono: false,
  };
}

function makeLayout(overrides: Partial<StatusLayoutConfig> = {}): StatusLayoutConfig {
  return {
    version: 3,
    enabled: true,
    show_while_window_open: true,
    show_logo: false,
    bar_order: ["cpu", "gpu", "memory", "ssd", "sensors", "fan", "network", "battery", "disk", "services", "wild", "task", "agent"],
    rows: [
      ["cpu", "gpu", "network", "disk", "fan", "services", "task"],
      ["memory", "sensors", "ssd", "battery", "wild", "agent"],
    ],
    enabled_metrics: ["cpu", "gpu", "memory", "ssd", "sensors", "fan", "network"],
    float_rows: [
      ["cpu", "gpu", "network", "disk", "fan", "services", "task"],
      ["memory", "sensors", "ssd", "battery", "wild", "agent"],
    ],
    float_enabled_metrics: ["cpu", "memory", "network", "gpu", "sensors"],
    compression_mode: "auto",
    label_mode: "icon",
    color_mode: "anomaly",
    split_items: false,
    accent: "blue",
    compact: false,
    ...overrides,
  };
}

function makeTraySnapshot(): TrayPopoverSnapshot {
  return {
    connected: true,
    cpu_pct: 18,
    mem_pct: 52,
    vmmem_wsl_mb: 0,
    hot_free_gb: 117,
    running_services: [],
    top_unregistered: [],
    trends: [],
    primary_line: "CPU 18%",
    secondary_line: "MEM 52%",
    health_issues: [],
  };
}

function stubEnv() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (typeof window.PointerEvent === "undefined") {
    vi.stubGlobal("PointerEvent", MouseEvent);
  }
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    media: "",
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
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => undefined;
  }
}

function setupBridge(options: {
  platform: "darwin" | "windows";
  layout?: StatusLayoutConfig;
  thresholds?: MonitorThresholds;
  monitor?: MonitorView;
}) {
  let layout = options.layout ?? makeLayout();
  let thresholds: MonitorThresholds = options.thresholds ?? {
    cpu_warn_pct: 85,
    cpu_danger_pct: 95,
    mem_warn_pct: 85,
    mem_danger_pct: 93,
    temp_warn_c: 80,
    temp_danger_c: 90,
    gpu_warn_pct: 95,
    battery_warn_pct: 20,
    battery_danger_pct: 10,
    self_cpu_max_pct: 3,
  };
  const monitor = options.monitor ?? makeMonitor();

  const mock = createStrictDesktopMock({
    includeBaseStoreHandlers: true,
    handlers: {
      GetHeaderSummaryForWindow: () => ({
        version: "1.0.0-rc",
        platform: options.platform,
        running_count: 1,
        unreg_count: 1,
        conflict_count: 0,
        hot_free_gb: 117,
        min_free_gb: 200,
        placement_state: "ok",
        sync_ready: true,
        sync_ahead: 0,
        sync_behind: 0,
        config_error_cnt: 0,
        health_issues: [],
      }),
      GetStatusLayout: () => layout,
      SaveStatusLayout: ([next]) => {
        layout = next as StatusLayoutConfig;
        return layout;
      },
      GetMonitorThresholds: () => thresholds,
      SaveMonitorThresholds: ([next]) => {
        thresholds = next as MonitorThresholds;
        return thresholds;
      },
      GetMonitorSnapshot: () => monitor,
      GetTrayPopover: () => makeTraySnapshot(),
      GetAppearance: () => makeAppearance(),
    },
  });

  vi.stubGlobal("__berthBridgeCall", mock.call);
  vi.stubGlobal("__berthBridgeOn", mock.on);
  return { call: mock.call, mock };
}

function SettingsHarness() {
  const settings = useSettingsStore();
  useEffect(() => {
    void settings.refreshSync();
  }, [settings.refreshSync]);
  return (
    <StatusbarSettingsView
      layout={settings.statusLayout}
      appearance={makeAppearance()}
      onLayoutChange={settings.saveStatusLayout}
      onAppearanceChange={() => undefined}
    />
  );
}

describe("MonitorSettings 单/双行编排、缺失开关、阈值配置与电池指标", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    host?.remove();
    root = null;
    host = null;
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("macOS 下展示单行「菜单栏」顺序区、缺失开关与 split_items 提示，支持键盘改序与阈值恢复保存", async () => {
    stubEnv();
    const { call } = setupBridge({
      platform: "darwin",
      layout: makeLayout({ split_items: true }),
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <BerthStoreProvider>
          <SettingsHarness />
        </BerthStoreProvider>,
      );
    });
    await act(async () => {
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(host.querySelector('[data-zone="bar"]')).toBeTruthy();
    expect(host.querySelector('[data-zone="0"]')).toBeNull();
    expect(host.querySelector('[data-zone="1"]')).toBeNull();
    expect(host.textContent).toContain("菜单栏");
    expect(host.textContent).not.toContain("第 1 行");
    expect(host.textContent).not.toContain("占两行");
    expect(host.textContent).toContain("拆成多个状态项");
    expect(host.textContent).toContain("按住 ⌘ 拖动决定");

    // 键盘在菜单栏中右移 cpu（索引 0 -> 1）应写回 bar_order
    const cpuChip = host.querySelector<HTMLButtonElement>('[data-chip-key="cpu"]');
    expect(cpuChip).toBeTruthy();
    await act(async () => {
      cpuChip!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    await act(async () => {
      await flushMicrotasks();
    });
    const saveLayoutCalls = call.mock.calls.filter(([m]) => m === "SaveStatusLayout");
    expect(saveLayoutCalls.length).toBeGreaterThanOrEqual(1);
    const savedLayout = saveLayoutCalls.at(-1)?.[1]?.[0] as StatusLayoutConfig;
    expect(savedLayout.bar_order.slice(0, 2)).toEqual(["gpu", "cpu"]);

    // 打开显示 Berth 图标与关闭“主窗口打开时保持显示”开关
    const showLogoSwitch = host.querySelector<HTMLElement>('[aria-label="显示 Berth 图标"]');
    expect(showLogoSwitch).toBeTruthy();
    await act(async () => {
      showLogoSwitch!.click();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    const latestLayout = (call.mock.calls.filter(([m]) => m === "SaveStatusLayout").at(-1)?.[1]?.[0] ?? {}) as StatusLayoutConfig;
    expect(latestLayout.show_logo).toBe(true);

    const showOpenSwitch = host.querySelector<HTMLElement>('[aria-label="主窗口打开时保持显示"]');
    expect(showOpenSwitch).toBeTruthy();
    await act(async () => {
      showOpenSwitch!.click();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    const latestLayout2 = (call.mock.calls.filter(([m]) => m === "SaveStatusLayout").at(-1)?.[1]?.[0] ?? {}) as StatusLayoutConfig;
    expect(latestLayout2.show_while_window_open).toBe(false);

    // 点击 CPU 与 电池 指标卡，展开阈值 Slider 并调用 SaveMonitorThresholds
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-chip-key="cpu"]')!.click();
    });
    expect(host.querySelector('[aria-label="CPU 告警阈值"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="CPU 危险阈值"]')).toBeTruthy();
    expect(host.querySelectorAll(".ui-slider-root")).toHaveLength(2);

    const resetBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("恢复默认阈值"));
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn!.click();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(call.mock.calls.some(([m]) => m === "SaveMonitorThresholds")).toBe(true);

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-chip-key="battery"]')!.click();
    });
    expect(host.querySelector('[aria-label="低电量提醒"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="极低电量告警"]')).toBeTruthy();
  });

  it("Windows 下保持「第 1 行 / 第 2 行」双行编排并展示「占两行」", async () => {
    stubEnv();
    setupBridge({ platform: "windows" });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <BerthStoreProvider>
          <SettingsHarness />
        </BerthStoreProvider>,
      );
    });
    await act(async () => {
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(host.querySelector('[data-zone="0"]')).toBeTruthy();
    expect(host.querySelector('[data-zone="1"]')).toBeTruthy();
    expect(host.querySelector('[data-zone="bar"]')).toBeNull();
    expect(host.textContent).toContain("第 1 行");
    expect(host.textContent).toContain("第 2 行");
    expect(host.textContent).toContain("占两行");
  });

  it("TrayPopoverApp 在检测到电池时渲染 13 项读数并展示「82% · 充电」，无电池时保持 12 格", async () => {
    stubEnv();
    setupBridge({
      platform: "darwin",
      monitor: makeMonitor({ battery_pct: 82, battery_charging: true }),
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(<TrayPopoverApp />);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    const cards = Array.from(host.querySelectorAll<HTMLButtonElement>(".mc-tray-readouts .mc-tray-readout-row"));
    expect(cards).toHaveLength(13);
    expect(host.textContent).toContain("82% · 充电");

    await act(async () => {
      root!.unmount();
    });
    setupBridge({
      platform: "darwin",
      monitor: makeMonitor({ battery_pct: null, battery_charging: false }),
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<TrayPopoverApp />);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    const cardsNoBat = Array.from(host.querySelectorAll<HTMLButtonElement>(".mc-tray-readouts .mc-tray-readout-row"));
    expect(cardsNoBat).toHaveLength(12);
    expect(host.textContent).not.toContain("无电池");
  });

  it("Switch 渲染滑块并在启用时切换 data-checked 与 aria-checked，禁用时不触发", async () => {
    stubEnv();
    const onChange = vi.fn();
    function SwitchFixture({ disabled = false }: { disabled?: boolean }) {
      const [checked, setChecked] = useState(false);
      return (
        <Switch
          label="自动跟随底部"
          checked={checked}
          disabled={disabled}
          onChange={(next) => {
            onChange(next);
            setChecked(next);
          }}
        />
      );
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(<SwitchFixture />);
    });
    const sw = host.querySelector<HTMLElement>('[role="switch"]')!;
    expect(sw.classList.contains("ui-switch")).toBe(true);
    expect(sw.querySelector(".ui-switch-thumb")).not.toBeNull();
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(sw.hasAttribute("data-unchecked")).toBe(true);

    await act(async () => {
      sw.click();
    });
    expect(onChange).toHaveBeenCalledWith(true);
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(sw.hasAttribute("data-checked")).toBe(true);

    await act(async () => {
      root!.render(<SwitchFixture disabled />);
    });
    await act(async () => {
      sw.click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(sw.hasAttribute("data-disabled")).toBe(true);
  });
});
