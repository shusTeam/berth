/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DBOverview,
  DBTablePreview,
  ExtPluginView,
  GitCommitDetail,
  GitCommitNode,
  GitWorkspace,
  SandboxedPageBundle,
} from "../api/types";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";
import { ProjectGitPanel } from "../workspaces/ProjectGitPanel";
import { PluginSandboxHost } from "./PluginSandboxHost";
import { ProjectDatabasePanel } from "./ProjectDatabasePanel";

let currentStore: ReturnType<typeof useBerthStore> | null = null;
function StoreProbe() {
  currentStore = useBerthStore();
  return null;
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setupBridgeMock(overrides?: {
  plugins?: ExtPluginView[];
  onCall?: (method: string, args: ReadonlyArray<string | number | boolean | object | null>) => unknown;
}) {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const plugins = overrides?.plugins ?? [];

  const call = vi.fn(async (method: string, args: ReadonlyArray<string | number | boolean | object | null>) => {
    const custom = overrides?.onCall?.(method, args);
    if (custom !== undefined) return custom;
    switch (method) {
      case "GetHeaderSummary":
        return {
          version: "1.0.0",
          platform: "windows",
          running_count: 1,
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
      case "GetFleetWorkspace":
        return {
          projects: [
            {
              id: "demo-app",
              name: "Demo App",
              local_path: "C:\\work\\demo-app",
              kind: "node",
              imported: true,
              starred: false,
              service_count: 1,
              running_count: 1,
              git: {
                is_git_repo: true,
                branch: "main",
                dirty_count: 0,
                untracked_count: 0,
                ahead_count: 0,
                behind_count: 0,
                unpushed_count: 0,
              },
              artifacts: [],
              artifact_bytes: 0,
            },
          ],
          agents: [],
          scan_roots: [],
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
          running_count: 1,
          sampled_at: "2026-11-28T18:00:00Z",
        };
      case "GetServiceStates":
      case "GetPlugins":
      case "GetProjectActionRuns":
      case "ListPendingApprovals":
      case "GetIgnoredProcessPatterns":
      case "GetVolumeOverview":
      case "ListSSHHosts":
        return [];
      case "GetExtPlugins":
        return { market_url: "", use_mirror: false, plugins };
      case "GetOpenersOverview":
        return {
          openers: [
            { id: "dbeaver", label: "DBeaver", kind: "database", ready: true },
          ],
          preference: { defaults: { database: "dbeaver" }, project_overrides: {} },
        };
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

  const on = (name: string, cb: (data: unknown) => void) => {
    const set = listeners.get(name) ?? new Set<(data: unknown) => void>();
    set.add(cb);
    listeners.set(name, set);
    return () => {
      set.delete(cb);
    };
  };

  vi.stubGlobal("__berthBridgeCall", call);
  vi.stubGlobal("__berthBridgeOn", on);
  return { call };
}

describe("Wave 5 插件与能力增强", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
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
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
  });

  it("PluginSandboxHost 严格校验 source 与权限白名单，仅对已授权只读范围回传数据", async () => {
    const bundle: SandboxedPageBundle = {
      plugin_id: "sample-dashboard",
      title: "示例仪表板",
      html: "<!doctype html><html><body>demo</body></html>",
      permissions: ["projects:read"],
    };

    setupBridgeMock({
      onCall: (method) => {
        if (method === "LoadExtPluginPage") return bundle;
        return undefined;
      },
    });

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <StoreProbe />
          <PluginSandboxHost pluginId="sample-dashboard" />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      await currentStore?.refreshFleet(true);
      await flushMicrotasks();
    });

    const iframe = host.querySelector<HTMLIFrameElement>("iframe.plugin-sandbox-frame");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");

    // 1. 伪造 source 的消息必须被忽略（非本 iframe.contentWindow）
    const otherFrame = document.createElement("iframe");
    document.body.appendChild(otherFrame);
    const otherWin = otherFrame.contentWindow!;
    const forgedPostMessage = vi.spyOn(otherWin, "postMessage");
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { berthPluginRead: "summary", reqId: "req-forged", pluginId: "sample-dashboard" },
          source: otherWin,
        }),
      );
      await flushMicrotasks();
    });
    expect(forgedPostMessage).not.toHaveBeenCalled();
    otherFrame.remove();

    // 2. 来自真实 iframe.contentWindow 的消息按权限白名单处理
    const realWin = iframe!.contentWindow!;
    const postSpy = vi.spyOn(realWin, "postMessage").mockImplementation(() => undefined);

    // 2a. 未授权的 runtime 读取返回 error
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { berthPluginRead: "runtime", reqId: "req-denied", pluginId: "sample-dashboard" },
          source: realWin,
        }),
      );
      await flushMicrotasks();
    });
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        berthReply: "req-denied",
        error: expect.stringContaining("权限不足"),
      }),
      "*",
    );

    // 2b. 已授权的 projects 读取返回项目摘要
    postSpy.mockClear();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { berthPluginRead: "projects", reqId: "req-ok", pluginId: "sample-dashboard" },
          source: realWin,
        }),
      );
      await flushMicrotasks();
    });
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        berthReply: "req-ok",
        result: [
          expect.objectContaining({
            id: "demo-app",
            name: "Demo App",
            branch: "main",
          }),
        ],
      }),
      "*",
    );
  });

  it("ProjectDatabasePanel 加载表结构并支持点击预览前 50 行数据与列结构切换", async () => {
    const overview: DBOverview = {
      configured: true,
      driver: "postgres",
      target_summary: "127.0.0.1:5432/demo_db",
      source_file: ".env.local",
      tables: [
        {
          schema: "public",
          name: "users",
          approx_rows: 42,
          columns: [
            { name: "id", type: "bigint", nullable: false, primary_key: true },
            { name: "email", type: "text", nullable: false, primary_key: false, default_val: "''" },
          ],
        },
      ],
    };
    const preview: DBTablePreview = {
      schema: "public",
      table: "users",
      columns: ["id", "email"],
      rows: [
        ["1", "alice@example.com"],
        ["2", "bob@example.com"],
      ],
      truncated: true,
    };

    const { call } = setupBridgeMock({
      onCall: (method) => {
        if (method === "InspectProjectDatabase") return overview;
        if (method === "PreviewProjectDatabaseTable") return preview;
        return undefined;
      },
    });

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <ProjectDatabasePanel projectId="demo-app" projectDir={"C:\\work\\demo-app"} />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });

    expect(host.textContent).toContain("PostgreSQL");
    expect(host.textContent).toContain("127.0.0.1:5432/demo_db");
    expect(host.textContent).toContain("users");
    expect(host.textContent).toContain("42");

    // 点击表卡片展开并触发前 50 行预览
    const tableTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button.fold-card-trigger")).find((b) =>
      (b.textContent ?? "").includes("users"),
    );
    expect(tableTrigger).toBeDefined();

    await act(async () => {
      tableTrigger!.click();
      await flushMicrotasks();
    });

    expect(call).toHaveBeenCalledWith("PreviewProjectDatabaseTable", ["C:\\work\\demo-app", "public", "users", 50]);
    expect(host.textContent).toContain("alice@example.com");
    expect(host.textContent).toContain("加载下 50 行");

    // 切换到「列结构」视图
    const schemaTab = Array.from(host.querySelectorAll<HTMLButtonElement>("button[role='tab']")).find(
      (b) => (b.textContent ?? "").trim() === "列结构",
    );
    expect(schemaTab).toBeDefined();
    await act(async () => {
      schemaTab!.click();
      await flushMicrotasks();
    });

    expect(host.textContent).toContain("bigint");
    expect(host.textContent).toContain("主键");
  });

  it("ProjectGitPanel 在 gitgraph 启用时渲染提交图谱节点并点击加载 GitCommitViewer", async () => {
    const gitWorkspace: GitWorkspace = {
      is_git_repo: true,
      auto_crlf: "false",
      ignore_case: "true",
      changed_files: [],
    };
    const graphNodes: GitCommitNode[] = [
      {
        hash: "a1b2c3d4e5f60001",
        short_hash: "a1b2c3d",
        parents: ["b2c3d4e5f6000002"],
        refs: ["HEAD -> main", "v1.0"],
        subject: "feat: add git graph viewer",
        author: "Alice",
        email: "alice@example.com",
        timestamp: "2026-11-28T16:00:00Z",
      },
      {
        hash: "b2c3d4e5f6000002",
        short_hash: "b2c3d4e",
        parents: [],
        refs: [],
        subject: "chore: init repo",
        author: "Bob",
        email: "bob@example.com",
        timestamp: "2026-11-28T15:00:00Z",
      },
    ];
    const commitDetail: GitCommitDetail = {
      hash: "a1b2c3d4e5f60001",
      short_hash: "a1b2c3d",
      parents: ["b2c3d4e5f6000002"],
      refs: ["HEAD -> main"],
      subject: "feat: add git graph viewer",
      author: "Alice",
      email: "alice@example.com",
      timestamp: "2026-11-28T16:00:00Z",
      files: [{ path: "src/app.ts", additions: 12, deletions: 3, status: "M" }],
      patch: "@@ -1,3 +1,4 @@\n context\n-old line\n+new line",
    };

    const { call } = setupBridgeMock({
      plugins: [
        {
          id: "gitgraph",
          name: "Git 提交图谱",
          publisher: "Berth 官方",
          summary: "多泳道拓扑图与提交 Diff 查看",
          category: "git",
          ui: "embedded",
          license: "MIT",
          permissions: [],
          actions: [],
          tools: [],
          official_seed: true,
          installed: true,
          enabled: true,
          portable_available: false,
          ready: true,
        },
      ],
      onCall: (method) => {
        if (method === "InspectGitWorkspace") return gitWorkspace;
        if (method === "GetProjectGitGraph") return graphNodes;
        if (method === "GetProjectGitCommit") return commitDetail;
        return undefined;
      },
    });

    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <StoreProbe />
          <ProjectGitPanel path={"C:\\work\\demo-app"} branch="main" flat onChanged={async () => undefined} />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      await currentStore?.refreshExtPlugins();
      await flushMicrotasks();
    });

    expect(call).toHaveBeenCalledWith("GetProjectGitGraph", ["C:\\work\\demo-app", "", 60]);

    // 切换到「提交历史」查看多分支拓扑图谱
    const historyBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button.st-side-item")).find((b) =>
      (b.textContent ?? "").includes("提交历史"),
    );
    expect(historyBtn).toBeDefined();
    await act(async () => {
      historyBtn!.click();
      await flushMicrotasks();
    });

    expect(host.textContent).toContain("feat: add git graph viewer");
    expect(host.textContent).toContain("HEAD -> main");
    expect(host.querySelectorAll("svg.st-graph-svg").length).toBe(2);

    // 点击提交节点在下半区加载 GitCommitViewer
    const commitBtn = host.querySelector<HTMLButtonElement>("button.st-graph-trigger");
    expect(commitBtn).not.toBeNull();
    await act(async () => {
      commitBtn!.click();
      await flushMicrotasks();
    });

    expect(call).toHaveBeenCalledWith("GetProjectGitCommit", ["C:\\work\\demo-app", "a1b2c3d4e5f60001"]);
    expect(host.textContent).toContain("src/app.ts");
    expect(host.textContent).toContain("+12");
    expect(host.textContent).toContain("-3");
    expect(host.querySelector(".diff-view-line[data-kind='add']")?.textContent).toBe("+new line");
    expect(host.querySelector(".diff-view-line[data-kind='del']")?.textContent).toBe("-old line");
    expect(host.querySelector(".diff-view-line[data-kind='hunk']")?.textContent).toContain("@@");

    // 点击弹出按钮打开独立对比窗口
    const popoutBtn = host.querySelector<HTMLButtonElement>('button[aria-label*="在新窗口打开提交"]');
    expect(popoutBtn).not.toBeNull();
    await act(async () => {
      popoutBtn!.click();
      await flushMicrotasks();
    });
    expect(call).toHaveBeenCalledWith("OpenGitDiffWindow", [
      "C:\\work\\demo-app",
      "a1b2c3d4e5f60001",
      "feat: add git graph viewer",
    ]);
  });
});
