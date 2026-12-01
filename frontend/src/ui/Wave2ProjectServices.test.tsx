/* @vitest-environment jsdom */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { berthApi } from "../api/client";
import type { ProcessIdentity, ServiceCandidate, ServiceSpecInput } from "../api/types";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";
import { ProjectActions } from "../workspaces/ProjectActions";
import { ProjectsWorkspace } from "../workspaces/FleetWorkspace";
import { ProjectWindowApp } from "../workspaces/ProjectWindowApp";

vi.mock("../charts/SwiftChart", async () => {
  const actual = await vi.importActual<typeof import("../charts/SwiftChart")>("../charts/SwiftChart");
  return {
    ...actual,
    SwiftChart: ({ ariaLabel }: { ariaLabel: string }) => <div role="img" aria-label={ariaLabel} data-mock-chart="true" />,
  };
});

function setupBridgeMock(overrides?: {
  onCall?: (method: string, args: ReadonlyArray<string | number | boolean | object | null>) => unknown;
}) {
  const call = vi.fn(async (method: string, args: ReadonlyArray<string | number | boolean | object | null>) => {
    const custom = overrides?.onCall?.(method, args);
    if (custom !== undefined) return custom;
    switch (method) {
      case "GetHeaderSummary":
        return {
          version: "1.0.0",
          platform: "windows",
          running_count: 0,
          unreg_count: 0,
          conflict_count: 0,
          hot_free_gb: 120,
          min_free_gb: 50,
          placement_state: "ok",
          sync_ready: true,
          sync_ahead: 0,
          sync_behind: 0,
          config_error_cnt: 0,
        };
      case "GetRuntimeWorkspace":
      case "GetRuntime":
        return {
          managed_services: [],
          unregistered: [],
          port_bands: [],
          port_listeners: [],
          conflict_ports: [],
          gate_violations: [],
          port_diagnostics: [],
          running_count: 0,
          sampled_at: "2026-11-28T18:00:00Z",
        };
      case "GetServiceStates":
        return [];
      case "GetFleetWorkspace":
        return {
          projects: [
            {
              id: "demo-app",
              name: "demo-app",
              local_path: "C:\\workspace\\demo-app",
              kind: "node",
              imported: false,
              starred: false,
              service_count: 0,
              running_count: 0,
              git: {
                is_git_repo: true,
                branch: "main",
                dirty_count: 0,
                untracked_count: 0,
                ahead_count: 0,
                behind_count: 0,
                unpushed_count: 0,
                last_commit_at: "2026-11-28T17:00:00Z",
              },
              artifacts: [],
              artifact_bytes: 0,
            },
          ],
          agents: [],
          scan_roots: ["C:\\develop"],
        };
      case "GetPlugins":
      case "GetProjectActionRuns":
      case "ListPendingApprovals":
      case "GetRemoteRecipes":
      case "GetIgnoredProcessPatterns":
      case "ListSSHHosts":
        return [];
      case "GetExtPlugins":
        return { market_url: "", use_mirror: false, plugins: [] };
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
      case "GetStatusLayout":
        return { version: 2, enabled: true, rows: [["cpu"], ["memory"]], enabled_metrics: ["cpu", "memory"] };
      default:
        return {};
    }
  });

  vi.stubGlobal("__berthBridgeCall", call);
  vi.stubGlobal("__berthBridgeOn", () => () => undefined);
  return call;
}

describe("Wave 2 项目服务与未导入动作面板", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("berthApi 新增 Wave 2 方法透传严格对齐的参数格式与规范化返回", async () => {
    const candidates: ServiceCandidate[] = [
      {
        name: "web",
        command: "pnpm --dir frontend dev",
        working_subdir: "frontend",
        port: 5173,
        ready_tcp: true,
        source: "package.json",
      },
    ];
    const call = setupBridgeMock({
      onCall: (method) => {
        if (method === "SuggestProjectServices") return candidates;
        if (method === "AdoptAndRestartService" || method === "StartProjectWithOverrides") {
          return { running_count: 1, sampled_at: "2026-11-28T18:01:00Z" };
        }
        return {};
      },
    });

    const suggested = await berthApi.suggestProjectServices("C:\\workspace\\demo");
    expect(suggested).toEqual(candidates);
    expect(call).toHaveBeenCalledWith("SuggestProjectServices", ["C:\\workspace\\demo"]);

    const spec: ServiceSpecInput = {
      command: "pnpm dev",
      setup_command: ["pnpm install"],
      working_subdir: "frontend",
      port: 5173,
      ready_tcp: true,
      no_activate: true,
      auto_restart: false,
    };
    await berthApi.saveProjectService("demo", "C:\\workspace\\demo", "web", spec, true);
    expect(call).toHaveBeenCalledWith("SaveProjectService", ["demo", "C:\\workspace\\demo", "web", spec, true]);

    await berthApi.deleteProjectService("demo", "web", true);
    expect(call).toHaveBeenCalledWith("DeleteProjectService", ["demo", "web", true]);

    const identity: ProcessIdentity = { pid: 4321, create_time: 1000, exe: "node.exe", name: "node" };
    const adoptedSnap = await berthApi.adoptAndRestartService(
      identity,
      "demo",
      "C:\\workspace\\demo",
      "web",
      "pnpm dev",
      5173,
      true,
    );
    expect(call).toHaveBeenCalledWith("AdoptAndRestartService", [
      identity,
      "demo",
      "C:\\workspace\\demo",
      "web",
      "pnpm dev",
      5173,
      true,
    ]);
    expect(adoptedSnap.managed_services).toEqual([]);
    expect(adoptedSnap.unregistered).toEqual([]);
    expect(adoptedSnap.running_count).toBe(1);

    const overrideSnap = await berthApi.startProjectWithOverrides("demo", ["web"], { web: 15173 }, true);
    expect(call).toHaveBeenCalledWith("StartProjectWithOverrides", ["demo", ["web"], { web: 15173 }, true]);
    expect(overrideSnap.running_count).toBe(1);
    expect(overrideSnap.port_bands).toEqual([]);
  });

  it("ProjectActions 在 registered={false} 时仍正常加载并渲染动作、工作树与备份", async () => {
    const call = setupBridgeMock({
      onCall: (method) => {
        if (method === "GetProjectExtensions") {
          return {
            actions: {
              dev: {
                id: "dev",
                title: "本地联调",
                category: "dev",
                command: ["pnpm", "dev"],
                parameters: {},
                source: { layer: "project", file: ".berth/actions/dev.toml" },
              },
            },
            attribution: {},
            backups: {},
          };
        }
        if (method === "GetProjectWorktrees") {
          return [
            {
              id: "main",
              path: "C:\\workspace\\demo-app",
              branch: "main",
              head: "abcdef1234",
              main: true,
              bare: false,
              locked: false,
              prunable: false,
              dirty: false,
              unpushed: 0,
              status_known: true,
            },
          ];
        }
        if (method === "GetProjectBackups") {
          return [{ id: "env-bak", label: "env 备份", path: "C:\\workspace\\demo-app\\.env.bak", exists: true }];
        }
        return undefined;
      },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <BerthStoreProvider>
            <ProjectActions
              project="demo-app"
              path="C:\\workspace\\demo-app"
              registered={false}
              flat
              agents={[]}
            />
          </BerthStoreProvider>,
        );
      });

      expect(call).toHaveBeenCalledWith("GetProjectExtensions", ["demo-app"]);
      expect(call).toHaveBeenCalledWith("GetProjectWorktrees", ["demo-app"]);
      expect(call).toHaveBeenCalledWith("GetProjectBackups", ["demo-app", ""]);
      expect(host.textContent).toContain("本地联调");
      expect(host.textContent).toContain("main");
      expect(host.textContent).toContain("env 备份");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("FleetWorkspace 展开无受管服务的项目卡片时自动建议候选脚本并支持仅添加", async () => {
    const call = setupBridgeMock({
      onCall: (method) => {
        if (method === "SuggestProjectServices") {
          return [
            {
              name: "frontend-dev",
              command: "pnpm --dir frontend dev",
              working_subdir: "frontend",
              port: 5173,
              ready_tcp: true,
              source: "package.json",
            },
          ];
        }
        return undefined;
      },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    function ProjectsHost() {
      const store = useBerthStore();
      useEffect(() => {
        store.navigate({ workspace: "projects" });
      }, [store.navigate]);
      return (
        <div>
          <ProjectsWorkspace />
          {store.rightDockFocus?.entityType === "project" ? (
            <ProjectWindowApp projectId={store.rightDockFocus.entityId} embedded />
          ) : null}
        </div>
      );
    }

    try {
      await act(async () => {
        root.render(
          <BerthStoreProvider>
            <ProjectsHost />
          </BerthStoreProvider>,
        );
      });

      const expandBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button.fold-card-trigger")).find((b) =>
        b.textContent?.includes("demo-app"),
      );
      expect(expandBtn).toBeTruthy();

      await act(async () => {
        expandBtn?.click();
      });

      expect(call).toHaveBeenCalledWith("SuggestProjectServices", ["C:\\workspace\\demo-app"]);
      expect(host.textContent).toContain("frontend-dev");
      expect(host.textContent).toContain("pnpm --dir frontend dev");

      const addOnlyBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "仅添加",
      );
      expect(addOnlyBtn).toBeTruthy();

      await act(async () => {
        addOnlyBtn?.click();
      });

      expect(call).toHaveBeenCalledWith("SaveProjectService", [
        "demo-app",
        "C:\\workspace\\demo-app",
        "frontend-dev",
        {
          command: "pnpm --dir frontend dev",
          working_subdir: "frontend",
          port: 5173,
          ready_http: undefined,
          ready_tcp: true,
        },
        true,
      ]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
