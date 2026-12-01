/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedServiceView, RuntimeSnapshot } from "../api/types";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";

type Store = ReturnType<typeof useBerthStore>;

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function service(name: string, approvalRequired: boolean): ManagedServiceView {
  return {
    project_id: "demo",
    project_name: "Demo",
    name,
    command: `run ${name}`,
    working_dir: "C:/demo",
    status: "Disabled",
    running: false,
    health: "unknown",
    pid: 0,
    restarts: 0,
    exit_code: 0,
    approval_required: approvalRequired,
    approval_scope: approvalRequired ? "autostart" : undefined,
    sparkline: [],
  };
}

function snapshot(services: ManagedServiceView[]): RuntimeSnapshot {
  return {
    managed_services: services,
    unregistered: [],
    port_bands: [],
    conflict_ports: [],
    gate_violations: [],
    running_count: 0,
    sampled_at: "2026-11-28T00:00:00Z",
  };
}

let current: Store | null = null;
function Probe() {
  current = useBerthStore();
  return null;
}
// 通过函数读取，避免 TS 把模块级变量在闭包外收窄成 never。
function store(): Store {
  if (!current) throw new Error("store 尚未挂载");
  return current;
}

const runtimeServices: ManagedServiceView[] = [service("worker", true), service("web", false)];
const call = vi.fn(async (method: string, _args: unknown[]) => {
  switch (method) {
    case "GetRuntimeWorkspace":
    case "StartProject":
      return snapshot(runtimeServices);
    case "GetFleetWorkspace":
      return { projects: [], agents: [], scan_roots: [] };
    case "GetHeaderSummary":
      return { version: "1.0.0-rc", platform: "windows", running_count: 0, unreg_count: 0, conflict_count: 0, hot_free_gb: 100, config_error_cnt: 0 };
    case "GetOpenersOverview":
      return { openers: [], preference: { defaults: {}, project_overrides: {} } };
    case "GetActivityPolicy":
      return { popup_by_kind: {}, close_behavior: "hide", pin_tool_windows: false, remember_geometry: true, middle_click_new_window: false };
    case "GetServiceStates":
    case "GetPlugins":
    case "GetProjectActionRuns":
    case "ListPendingApprovals":
    case "GetRemoteRecipes":
    case "GetIgnoredProcessPatterns":
    case "ListSSHHosts":
    case "GetDetectedAgents":
    case "ListManagedGitHubRepos":
    case "ListStarredGitHubRepos":
      return [];
    default:
      return {};
  }
});

const startCalls = () => call.mock.calls.filter(([method]) => method === "StartProject").map(([, args]) => args);

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal("__berthBridgeCall", call);
  vi.stubGlobal("__berthBridgeOn", () => () => undefined);
  call.mockClear();
  current = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <BerthStoreProvider>
        <Probe />
      </BerthStoreProvider>,
    );
  });
  await act(async () => {
    await store().refreshRuntime(false);
    await flushMicrotasks();
  });
  expect(store().runtime?.managed_services.length).toBe(2);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("启动命令需确认一次（ADR 0006）", () => {
  it("有未批准命令时先挂起确认，确认前不调用启动，确认后带批准启动", async () => {
    let result: boolean | undefined;
    await act(async () => {
      result = await store().controlServices("start", "demo", "worker");
    });
    expect(result).toBe(false);
    expect(startCalls()).toEqual([]);
    expect(store().pendingStartApproval?.services.map((s) => s.name)).toEqual(["worker"]);

    await act(async () => {
      await store().confirmStartApproval();
      await flushMicrotasks();
    });
    expect(startCalls()).toEqual([["demo", ["worker"], true]]);
    expect(store().pendingStartApproval).toBeNull();
  });

  it("启动整个项目时只把需批准的服务列入确认", async () => {
    await act(async () => {
      await store().controlServices("start", "demo");
    });
    expect(startCalls()).toEqual([]);
    expect(store().pendingStartApproval?.services.map((s) => s.name)).toEqual(["worker"]);
    await act(async () => {
      await store().confirmStartApproval();
      await flushMicrotasks();
    });
    expect(startCalls()).toEqual([["demo", [], true]]);
  });

  it("取消确认后不调用启动", async () => {
    await act(async () => {
      await store().controlServices("start", "demo", "worker");
    });
    act(() => store().cancelStartApproval());
    expect(store().pendingStartApproval).toBeNull();
    await act(async () => {
      await store().confirmStartApproval();
      await flushMicrotasks();
    });
    expect(startCalls()).toEqual([]);
  });

  it("无需批准的服务直接以未批准启动，不弹确认", async () => {
    await act(async () => {
      await store().controlServices("start", "demo", "web");
      await flushMicrotasks();
    });
    expect(store().pendingStartApproval).toBeNull();
    expect(startCalls()).toEqual([["demo", ["web"], false]]);
  });
});
