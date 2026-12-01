/* @vitest-environment jsdom */
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";
import { ProjectsWorkspace } from "../workspaces/FleetWorkspace";
import { HostWindowApp } from "../workspaces/HostWindowApp";
import { ProjectWindowApp } from "../workspaces/ProjectWindowApp";
import { MachineWorkspace } from "../workspaces/RuntimeWorkspace";
import { SSHBackupMigrationView } from "../workspaces/SSHBackupMigrationView";
import { HostsWorkspace } from "../workspaces/SSHWorkspace";
import { SpaceWorkspace } from "../workspaces/StorageWorkspace";

vi.mock("../charts/SwiftChart", async () => {
  const actual = await vi.importActual<typeof import("../charts/SwiftChart")>("../charts/SwiftChart");
  return {
    ...actual,
    SwiftChart: ({ ariaLabel }: { ariaLabel: string }) => <div role="img" aria-label={ariaLabel} />,
  };
});

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("独立窗口全家桶、工作区联动与单实体收回闭环", () => {
  let host: HTMLDivElement;
  let root: Root;
  let listeners: Map<string, Set<(payload: unknown) => void>>;
  let rpcMock: ReturnType<typeof vi.fn>;
  let latestStore: ReturnType<typeof useBerthStore> | null = null;

  function StoreProbe() {
    const store = useBerthStore();
    useEffect(() => {
      latestStore = store;
    }, [store]);
    return null;
  }

  beforeEach(() => {
    localStorage.clear();
    latestStore = null;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    window.history.replaceState(null, "", "/?toolSession=21");
    listeners = new Map();

    rpcMock = vi.fn(async (method: string) => {
      switch (method) {
        case "GetToolWindowState":
          return { pinned: false, maximised: false };
        case "ListSSHHosts":
          return [
            {
              id: "hk-1",
              name: "香港生产节点",
              host: "203.0.113.10",
              port: 22,
              user: "root",
              auth_mode: "key",
              project_id: "berth",
              env_tag: "prod",
              require_confirm: true,
              has_secret: true,
            },
            {
              id: "sg-2",
              name: "新加坡备份节点",
              host: "198.51.100.22",
              port: 22,
              user: "ubuntu",
              auth_mode: "key",
              env_tag: "staging",
              require_confirm: false,
              has_secret: true,
            },
          ];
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
                service_count: 1,
                running_count: 1,
                git: {
                  is_git_repo: true,
                  branch: "main",
                  dirty_count: 1,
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
            scan_roots: ["C:\\develop"],
          };
        case "InspectProject":
          return {
            directory: "C:\\workspace\\berth",
            suggested_id: "berth",
            name: "Berth 桌面端",
            git: {
              is_git_repo: true,
              branch: "main",
              dirty_count: 0,
              untracked_count: 0,
              ahead_count: 0,
              behind_count: 0,
              unpushed_count: 0,
            },
            manifests: ["go.mod", "frontend/package.json"],
          };
        case "CheckProjectGate":
          return {
            project_id: "berth",
            project_name: "Berth 桌面端",
            contract_configured: true,
            strict_mode: false,
            status: "ok",
            preview_url: "http://localhost:5173",
            allowed_ports: [5173],
            bound_resources: [],
            violations: [],
          };
        case "GetProjectExtensions":
          return { actions: {}, attribution: {}, backup_sources: {} };
        case "GetRuntimeWorkspace":
          return {
            managed_services: [],
            unregistered: [],
            port_bands: [],
            port_listeners: [
              {
                port: 5173,
                band_id: "web",
                kind: "managed",
                owner_label: "Berth 前端",
                project_id: "berth",
                service_name: "web",
                pid: 4321,
              },
            ],
            conflict_ports: [],
            gate_violations: [],
            running_count: 1,
            sampled_at: "2026-11-30T06:00:00Z",
          };
        case "GetDockerContainers":
          return {
            available: true,
            containers: [
              {
                id: "c1",
                name: "berth-postgres",
                image: "postgres:16",
                image_name: "postgres",
                status: "Up 2 hours",
                running: true,
              },
            ],
            images: [],
            volumes: [],
            notes: [],
          };
        case "GetStorageWorkspace":
          return {
            placement: {
              status: "ok",
              message: "",
              hot_root: "D:\\dev-cache",
              hot_free_gb: 200,
              min_free_gb: 50,
              ask: [],
              remind: [],
              pending_restart: [],
              disks: [],
              flows: [],
              items: [],
              checked_at: "2026-11-30T06:00:00Z",
              cached: false,
            },
            tool_caches: [],
            toolchains: [],
            artifacts: [],
            docker: { available: true, containers: [], images: [], volumes: [], notes: [] },
            tasks: [],
            preflight: { blocked: false, checks: [], software_list: [] },
          };
        case "GetActivityPolicy":
          return {
            popup_by_kind: {},
            close_behavior: "tray",
            pin_tool_windows: false,
            remember_geometry: true,
            middle_click_new_window: true,
          };
        case "GenerateProjectReleaseTemplate":
          return 'schema = 1\ntitle = "远端发版"\n';
        case "ConsumePendingDockBack":
          return null;
        case "GetSSHWorkspaceState":
          return { schema: 1, tabs: [], side_open: false, persistent_tunnels: [] };
        case "GetVolumeOverview":
        case "GetPlugins":
        case "GetServiceStates":
        case "GetProjectActionRuns":
        case "ListPendingApprovals":
        case "GetRemoteRecipes":
        case "GetIgnoredProcessPatterns":
        case "DiscoverSSHConfigHosts":
        case "GetDetectedAgents":
        case "ListManagedGitHubRepos":
        case "ListStarredGitHubRepos":
        case "ListSSHBackupJobs":
        case "ListSSHMigrationPlans":
        case "ListSSHManagedKeys":
        case "ListSSHTunnels":
        case "ListProjectCandidates":
          return [];
        case "GetExtPlugins":
          return { market_url: "", use_mirror: true, plugins: [] };
        case "GetOpenersOverview":
          return { openers: [], preference: { defaults: {}, project_overrides: {} } };
        default:
          return {};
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
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    window.history.replaceState(null, "", "/");
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it("HostWindowApp 支持复用导航事件、快捷打开 SFTP/终端独立窗，并可一键收回至主窗口右侧栏", async () => {
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <HostWindowApp hostId="hk-1" initialTab="overview" initialTitle="香港生产节点" />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });

    expect(host.textContent).toContain("香港生产节点");

    // 触发 host-window:navigate 事件切换到网络与隧道页签
    await act(async () => {
      for (const cb of listeners.get("host-window:navigate") ?? []) {
        cb({ host_id: "hk-1", tab: "network" });
      }
      await flushMicrotasks();
    });

    const dockBackBtn = host.querySelector<HTMLButtonElement>('button[aria-label="收回至主窗口右侧操作栏"]');
    expect(dockBackBtn).toBeTruthy();
    await act(async () => {
      dockBackBtn!.click();
      await flushMicrotasks();
    });
    expect(rpcMock).toHaveBeenCalledWith("DockToolWindowToMain", [
      "21",
      {
        workspace: "hosts",
        entity_type: "host",
        entity_id: "hk-1",
        tab: "network",
        title: "香港生产节点",
      },
    ]);
  });

  it("ProjectWindowApp 补齐远程主机发版模板生成、清理底层 TOML 字段名，并支持嵌入右侧操作栏模式", async () => {
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <ProjectWindowApp projectId="berth" initialTab="release" initialTitle="Berth 桌面端" />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });

    // 独立窗模式含收回按钮与远程主机发版生成能力
    expect(host.querySelector('button[aria-label="收回至主窗口右侧操作栏"]')).toBeTruthy();
    expect(host.textContent).toContain("部署目标主机");
    const genBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("生成发版配置"),
    );
    expect(genBtn).toBeTruthy();
    await act(async () => {
      genBtn!.click();
      await flushMicrotasks();
    });
    expect(rpcMock).toHaveBeenCalledWith("GenerateProjectReleaseTemplate", [
      "berth",
      "systemd_binary",
      ["hk-1"],
    ]);

    // 切到配置页签，确保不再暴露 preview_url / fixed_ports / disallow_port_drift 原始键名
    const cfgTab = Array.from(host.querySelectorAll<HTMLElement>('[role="tab"]')).find(
      (el) => el.textContent?.trim() === "配置",
    )!;
    expect(cfgTab).toBeTruthy();
    await act(async () => {
      cfgTab.click();
      await flushMicrotasks();
    });
    expect(host.textContent).toContain("本地预览地址");
    expect(host.textContent).not.toContain("preview_url");
    expect(host.textContent).not.toContain("fixed_ports");
    expect(host.textContent).not.toContain("disallow_port_drift");

    // 嵌入右侧操作栏模式不重复渲染独立窗标题栏
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <ProjectWindowApp projectId="berth" initialTab="services" embedded />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });
    expect(host.querySelector('button[aria-label="收回至主窗口右侧操作栏"]')).toBeNull();
  });

  it("远程主机宫格点击联动右侧操作栏（绝不撑断网格列），中键与新窗图标打开单机独立窗口", async () => {
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <StoreProbe />
          <HostsWorkspace />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      await latestStore!.refreshSSH();
      await flushMicrotasks();
    });

    const gridTab = Array.from(host.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) =>
      el.textContent?.includes("宫格"),
    );
    expect(gridTab).toBeTruthy();
    await act(async () => {
      gridTab!.click();
      await flushMicrotasks();
    });

    const tile = host.querySelector<HTMLElement>(".ssh-instrument-tile");
    const tileMainBtn = tile?.querySelector<HTMLButtonElement>(".ssh-tile-main");
    expect(tileMainBtn).toBeTruthy();
    await act(async () => {
      tileMainBtn!.click();
      await flushMicrotasks();
    });
    expect(latestStore?.rightDockFocus?.entityType).toBe("host");
    expect(latestStore?.rightDockFocus?.entityId).toBe("hk-1");
    // 宫格内不得插入跨全列的内联展开块
    const gridChildren = Array.from(host.querySelectorAll<HTMLElement>(".ssh-vault-grid > *"));
    expect(gridChildren.length).toBeGreaterThan(0);
    expect(gridChildren.every((el) => el.style.gridColumn !== "1 / -1")).toBe(true);

    // 中键点击宫格直接拉起单机全栈独立窗口
    await act(async () => {
      tileMainBtn!.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true }));
      await flushMicrotasks();
    });
    expect(rpcMock).toHaveBeenCalledWith(
      "OpenToolWindow",
      expect.arrayContaining(["host-hk-1", "远程主机 · 香港生产节点", 1241, 821, true]),
    );
  });

  it("项目列表操作栏按钮聚焦右侧栏，空间/备份/端口/Docker 独立窗模式各自干净挂载", async () => {
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <StoreProbe />
          <ProjectsWorkspace />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      await latestStore!.refreshFleet(true);
      await flushMicrotasks();
    });

    const cardTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button.fold-card-trigger")).find(
      (b) => b.textContent?.includes("Berth 桌面端"),
    );
    expect(cardTrigger).toBeTruthy();
    await act(async () => {
      cardTrigger!.click();
      await flushMicrotasks();
    });
    expect(latestStore?.rightDockFocus?.entityType).toBe("project");
    expect(latestStore?.rightDockFocus?.entityId).toBe("berth");

    // 验证空间、备份与迁移、监听端口、Docker 四个独立窗主体组件无报错挂载并隐藏重复的「在新窗口打开」按钮
    await act(async () => {
      root.render(
        <BerthStoreProvider>
          <SpaceWorkspace detached initialTab="recycle" />
          <SSHBackupMigrationView detached initialHostId="hk-1" />
          <MachineWorkspace standaloneTab="ports" />
          <MachineWorkspace standaloneTab="docker" />
        </BerthStoreProvider>,
      );
      await flushMicrotasks();
    });
    expect(host.querySelector('button[aria-label="在新窗口打开空间与回收探索"]')).toBeNull();
    expect(host.querySelector('button[aria-label="在新窗口打开备份与迁移"]')).toBeNull();
    expect(host.querySelector('button[aria-label="在新窗口打开监听端口"]')).toBeNull();
    expect(host.querySelector('button[aria-label="在新窗口打开本机 Docker 引擎"]')).toBeNull();
  });
});
