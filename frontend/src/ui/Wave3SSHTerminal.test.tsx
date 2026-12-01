/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const xtermMock = vi.hoisted(() => {
  const instances: Array<{
    cols: number;
    rows: number;
    options: Record<string, unknown>;
    write: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    open: ReturnType<typeof vi.fn>;
    loadAddon: ReturnType<typeof vi.fn>;
    hasSelection: ReturnType<typeof vi.fn>;
    getSelection: ReturnType<typeof vi.fn>;
    clearSelection: ReturnType<typeof vi.fn>;
    attachCustomKeyEventHandler: ReturnType<typeof vi.fn>;
    emitData: (data: string) => void;
  }> = [];

  class MockTerminal {
    cols = 100;
    rows = 30;
    options: Record<string, unknown>;
    write = vi.fn();
    dispose = vi.fn();
    focus = vi.fn();
    open = vi.fn();
    loadAddon = vi.fn();
    hasSelection = vi.fn(() => false);
    getSelection = vi.fn(() => "");
    clearSelection = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    private dataHandlers: Array<(data: string) => void> = [];

    constructor(opts: Record<string, unknown> = {}) {
      this.options = opts;
      instances.push(this);
    }

    onData(cb: (data: string) => void) {
      this.dataHandlers.push(cb);
      return {
        dispose: () => {
          this.dataHandlers = this.dataHandlers.filter((h) => h !== cb);
        },
      };
    }

    emitData(data: string) {
      for (const h of this.dataHandlers) h(data);
    }
  }

  class MockFitAddon {
    fit = vi.fn();
    dispose = vi.fn();
    activate = vi.fn();
  }

  return { instances, MockTerminal, MockFitAddon };
});

vi.mock("@xterm/xterm", () => ({
  Terminal: xtermMock.MockTerminal,
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: xtermMock.MockFitAddon,
}));

import { berthApi } from "../api/client";
import type { SSHExecResult, SSHHostOpsSnapshot, SSHHostView } from "../api/types";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";
import { HostsWorkspace, parseSSHCommandInput } from "../workspaces/SSHWorkspace";
import { SSHHardeningPanel } from "../workspaces/SSHHardeningPanel";
import { describeHostSecurity, formatChineseUptime } from "../workspaces/sshFormatting";
import { HostStatusRings } from "../charts/HostStatusRings";
import SSHTerminal, { closePersistentPaneSession } from "./SSHTerminal";
import { clearPersistentPaneSessions } from "./sshSessionRegistry";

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

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setupBridgeMock(overrides?: {
  hosts?: SSHHostView[];
  onCall?: (method: string, args: ReadonlyArray<string | number | boolean | object | null>) => unknown;
}) {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const hosts = overrides?.hosts ?? [
    {
      id: "dev-box",
      name: "dev-box",
      host: "10.0.0.12",
      port: 22,
      user: "deploy",
      auth_mode: "key",
      key_path: "~/.ssh/id_ed25519",
      env_tag: "dev",
      require_confirm: false,
      has_secret: false,
    },
  ];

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
      case "GetPlugins":
      case "GetProjectActionRuns":
      case "ListPendingApprovals":
      case "GetRemoteRecipes":
      case "GetIgnoredProcessPatterns":
        return [];
      case "ListSSHHosts":
        return hosts;
      case "GetSSHPoolStats":
        return {
          active_connections: 1,
          max_connections: 6,
          active_channels: 0,
          reuses: 2,
          reconnects: 0,
          prod_approved: false,
          approval_remain_sec: 0,
        };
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

  const on = (name: string, cb: (data: unknown) => void) => {
    const set = listeners.get(name) ?? new Set<(data: unknown) => void>();
    set.add(cb);
    listeners.set(name, set);
    return () => {
      set.delete(cb);
    };
  };

  const emit = (name: string, data: unknown) => {
    for (const cb of listeners.get(name) ?? []) cb(data);
  };

  vi.stubGlobal("__berthBridgeCall", call);
  vi.stubGlobal("__berthBridgeOn", on);
  return { call, emit };
}

function setInputValue(el: HTMLInputElement, value: string) {
  const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  proto?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Wave 3 SSH 终端与结构化远端运维", () => {
  beforeEach(() => {
    xtermMock.instances.length = 0;
    clearPersistentPaneSessions();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    if (typeof window.PointerEvent === "undefined") {
      vi.stubGlobal("PointerEvent", MouseEvent);
    }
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

  it("berthApi 新增 SSH 终端与远端运维方法参数透传与返回规范化", async () => {
    const { call } = setupBridgeMock({
      onCall: (method) => {
        if (method === "StartSSHTerminal") {
          return { session_id: "sess-1", host_id: "dev-box", host_label: "dev-box" };
        }
        if (method === "InspectSSHHostOps") {
          return { host_id: "dev-box", sampled_at: "2026-11-28T18:10:00Z" };
        }
        if (method === "ControlSSHHostUnit") {
          return {
            host_id: "dev-box",
            host_label: "dev-box",
            command: "systemctl restart nginx.service",
            exit_code: 0,
            output: "ok",
            duration_ms: 45,
          };
        }
        return {};
      },
    });

    const session = await berthApi.startSSHTerminal("dev-box", 120, 40, true);
    expect(session).toEqual({ session_id: "sess-1", host_id: "dev-box", host_label: "dev-box" });
    expect(call).toHaveBeenCalledWith("StartSSHTerminal", ["dev-box", 120, 40, true]);

    await berthApi.writeSSHTerminal("sess-1", "ls -la\n");
    expect(call).toHaveBeenCalledWith("WriteSSHTerminal", ["sess-1", "ls -la\n"]);

    await berthApi.resizeSSHTerminal("sess-1", 132, 42);
    expect(call).toHaveBeenCalledWith("ResizeSSHTerminal", ["sess-1", 132, 42]);

    await berthApi.closeSSHTerminal("sess-1");
    expect(call).toHaveBeenCalledWith("CloseSSHTerminal", ["sess-1"]);

    await berthApi.openSSHTerminalWindow("dev-box");
    expect(call).toHaveBeenCalledWith("OpenSSHTerminalWindow", ["dev-box"]);

    const ops = await berthApi.inspectSSHHostOps("dev-box");
    expect(ops).toEqual({
      host_id: "dev-box",
      sampled_at: "2026-11-28T18:10:00Z",
      services: [],
      containers: [],
      ports: [],
    });

    const ctrlRes = await berthApi.controlSSHHostUnit("dev-box", "systemd", "restart", "nginx.service", true);
    expect(ctrlRes.exit_code).toBe(0);
    expect(call).toHaveBeenCalledWith("ControlSSHHostUnit", ["dev-box", "systemd", "restart", "nginx.service", true]);
  });

  it("SSHTerminal 完整绑定 StartSSHTerminal -> ssh-term:data -> WriteSSHTerminal -> ssh-term:exit -> CloseSSHTerminal", async () => {
    const { call, emit } = setupBridgeMock({
      onCall: (method) => {
        if (method === "StartSSHTerminal") {
          return { session_id: "term-9", host_id: "dev-box", host_label: "dev-box" };
        }
        return {};
      },
    });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<SSHTerminal hostId="dev-box" hostName="dev-box" onPopout={() => undefined} />);
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(call).toHaveBeenCalledWith("StartSSHTerminal", ["dev-box", 100, 30, true]);
      expect(container.textContent).toContain("常驻在线");
      expect(xtermMock.instances).toHaveLength(1);
      const term = xtermMock.instances[0];

      await act(async () => {
        emit("ssh-term:data", { session_id: "term-9", data: "welcome\r\n" });
      });
      expect(term.write).toHaveBeenCalledWith("welcome\r\n");

      await act(async () => {
        term.emitData("uname -a\n");
      });
      expect(call).toHaveBeenCalledWith("WriteSSHTerminal", ["term-9", "uname -a\n"]);

      await act(async () => {
        emit("ssh-term:exit", { session_id: "term-9" });
      });
      expect(container.textContent).toContain("已结束");

      await act(async () => {
        root.unmount();
      });
      expect(term.dispose).toHaveBeenCalledTimes(1);
    } finally {
      container.remove();
    }
  });

  it("SSHTerminal 点击断开会话按钮时显式调用 CloseSSHTerminal，而普通组件卸载保持远端常驻", async () => {
    const { call } = setupBridgeMock({
      onCall: (method) => {
        if (method === "StartSSHTerminal") {
          return { session_id: "term-alive", host_id: "dev-box", host_label: "dev-box" };
        }
        return {};
      },
    });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<SSHTerminal hostId="dev-box" />);
      });
      await act(async () => {
        await flushMicrotasks();
      });
      const disconnectBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.includes("断开会话"),
      );
      expect(disconnectBtn).toBeTruthy();
      await act(async () => {
        disconnectBtn?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("CloseSSHTerminal", ["term-alive"]);
      await act(async () => {
        root.unmount();
      });
    } finally {
      container.remove();
    }
  });

  it("SSHWorkspace 支持快速命令就地输出、免探针结构化运维启停/日志、以及中键弹出终端窗口", async () => {
    const opsSnapshot: SSHHostOpsSnapshot = {
      host_id: "dev-box",
      sampled_at: "2026-11-28T18:15:00Z",
      services: [
        { unit: "nginx.service", load: "loaded", active: "active", sub: "running", description: "Nginx HTTP Server" },
      ],
      containers: [
        {
          id: "c123",
          name: "api-gateway",
          image: "nginx:alpine",
          state: "running",
          status: "Up 2 hours",
          ports: "0.0.0.0:8080->80/tcp",
        },
      ],
      ports: [
        { proto: "tcp", local_addr: "0.0.0.0", port: 8080, process: "docker-proxy" },
      ],
    };

    const { call } = setupBridgeMock({
      onCall: (method, args) => {
        if (method === "ProbeSSHHost") {
          return {
            host_id: "dev-box",
            reachable: true,
            latency_ms: 12,
            os: "Ubuntu 24.04",
            cpu_pct: 10,
            mem_pct: 32,
            disk_pct: 40,
            capabilities: ["systemd", "docker"],
            connected: true,
            sampled_at: "2026-11-28T18:15:00Z",
          };
        }
        if (method === "InspectSSHHostOps") return opsSnapshot;
        if (method === "ExecSSHHost") {
          const cmd = String(args[1] ?? "");
          const res: SSHExecResult = {
            host_id: "dev-box",
            host_label: "dev-box",
            command: cmd,
            exit_code: 0,
            output: cmd.includes("journalctl") ? "Nov 28 nginx started" : "Linux dev-box 6.8.0",
            duration_ms: 28,
          };
          return res;
        }
        if (method === "ControlSSHHostUnit") {
          return {
            host_id: "dev-box",
            host_label: "dev-box",
            command: `systemctl ${args[2]} ${args[3]}`,
            exit_code: 0,
            output: "",
            duration_ms: 60,
          };
        }
        if (method === "StartSSHTerminal") {
          return { session_id: "embed-1", host_id: "dev-box", host_label: "dev-box" };
        }
        return undefined;
      },
    });

    const hostEl = document.createElement("div");
    document.body.append(hostEl);
    const root = createRoot(hostEl);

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

      const termHeaderBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "终端",
      );
      expect(termHeaderBtn).toBeTruthy();

      // 中键点击主机卡片右上角「终端」按钮弹出独立窗口
      await act(async () => {
        termHeaderBtn?.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
      });
      expect(call).toHaveBeenCalledWith("OpenSSHTerminalWindow", ["dev-box"]);

      // 展开主机卡片
      const summaryBtn = hostEl.querySelector<HTMLElement>(".fold-card-trigger");
      expect(summaryBtn).toBeTruthy();
      await act(async () => {
        summaryBtn?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });

      // 切换到「命令与终端」页签，测试快速命令就地输出
      const termTab = Array.from(hostEl.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        (el) => el.textContent?.trim() === "命令与终端",
      );
      expect(termTab).toBeTruthy();
      await act(async () => {
        termTab?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });

      const cmdInput = hostEl.querySelector<HTMLInputElement>('input[aria-label="远程执行命令"]');
      expect(cmdInput).toBeTruthy();
      await act(async () => {
        setInputValue(cmdInput!, "uname -a");
      });

      const quickBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "快速执行",
      );
      await act(async () => {
        quickBtn?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(call).toHaveBeenCalledWith("ExecSSHHost", ["dev-box", "uname -a", true]);
      expect(hostEl.querySelector("pre.log-terminal")?.textContent).toContain("Linux dev-box 6.8.0");
      expect(hostEl.textContent).toContain("退出码 0");

      // 切换到「服务」页签，自动采集并渲染结构化服务表
      const servicesTab = Array.from(hostEl.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        (el) => el.textContent?.trim() === "服务",
      );
      await act(async () => {
        servicesTab?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(call).toHaveBeenCalledWith("InspectSSHHostOps", ["dev-box"]);
      expect(hostEl.textContent).toContain("nginx.service");

      const restartBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "重启",
      );
      await act(async () => {
        restartBtn?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("ControlSSHHostUnit", ["dev-box", "systemd", "restart", "nginx.service", true]);

      const logBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "查看日志",
      );
      await act(async () => {
        logBtn?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("ExecSSHHost", ["dev-box", "journalctl -u nginx.service -n 60 --no-pager", true]);
      expect(hostEl.querySelector("pre.log-terminal")?.textContent).toContain("Nov 28 nginx started");

      // 切换到「容器与编排」和「防火墙与端口」页签验证结构化表格
      const dockerTab = Array.from(hostEl.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        (el) => el.textContent?.trim() === "容器与编排",
      );
      await act(async () => {
        dockerTab?.click();
        await flushMicrotasks();
      });
      expect(hostEl.textContent).toContain("api-gateway");
      expect(hostEl.textContent).toContain("0.0.0.0:8080->80/tcp");

      const fwTab = Array.from(hostEl.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        (el) => el.textContent?.trim() === "防火墙与端口",
      );
      await act(async () => {
        fwTab?.click();
        await flushMicrotasks();
      });
      expect(hostEl.textContent).toContain("docker-proxy");
      expect(hostEl.textContent).toContain("8080");
    } finally {
      await act(async () => {
        root.unmount();
      });
      hostEl.remove();
    }
  });

  it("parseSSHCommandInput 解析 -J 跳板机，且 SSHWorkspace 支持实时探针推送、SFTP 文件编辑与配方回滚", async () => {
    const parsed = parseSSHCommandInput("ssh -J jump@bastion:2222 -p 2200 deploy@10.0.2.8 -i ~/.ssh/id_prod");
    expect(parsed).toEqual({
      host: "10.0.2.8",
      port: 2200,
      user: "deploy",
      key_path: "~/.ssh/id_prod",
      auth_mode: "key",
      proxy_jump: "jump@bastion:2222",
      name: "10.0.2.8",
    });

    const { call, emit } = setupBridgeMock({
      onCall: (method) => {
        if (method === "ListPendingApprovals") {
          return [
            {
              id: "apr-1",
              who: "cli",
              host_id: "dev-box",
              env_tag: "prod",
              command: "systemctl reload nginx",
              reason: "更新反代配置",
              created_at: "2026-11-29T13:00:00Z",
            },
          ];
        }
        if (method === "GetRemoteRecipes") {
          return [
            {
              id: "reload-nginx",
              title: "重载 Nginx",
              command: "nginx -t && systemctl reload nginx",
              rollback_command: "cp /etc/nginx/nginx.conf.berth-bak /etc/nginx/nginx.conf && systemctl reload nginx",
            },
          ];
        }
        if (method === "ListSSHRemoteDir") {
          return {
            host_id: "dev-box",
            path: "/etc/nginx",
            entries: [
              {
                name: "nginx.conf",
                path: "/etc/nginx/nginx.conf",
                size: 42,
                mode: "-rw-r--r--",
                mod_time: "2026-11-29T12:00:00Z",
                is_dir: false,
              },
            ],
          };
        }
        if (method === "ReadSSHRemoteFile") {
          return {
            host_id: "dev-box",
            path: "/etc/nginx/nginx.conf",
            size: 24,
            content: "worker_processes auto;\n",
            binary: false,
          };
        }
        if (method === "WriteSSHRemoteFile") {
          return {
            host_id: "dev-box",
            remote_path: "/etc/nginx/nginx.conf",
            bytes: 21,
            backup_path: "/etc/nginx/nginx.conf.berth-bak",
          };
        }
        if (method === "RollbackRemoteRecipe" || method === "ResolvePendingApproval") {
          return {
            run_id: "run-rb-1",
            project_id: "",
            action_id: "remote_recipe_rollback",
            worktree: { id: "main", path: "", main: true, locked: false, prunable: false, dirty: false, unpushed: 0, status_known: false },
            category: "remote",
            title: "回滚配方 · 重载 Nginx",
            source: "ui",
            status: "running",
            started_at: "2026-11-29T13:01:00Z",
          };
        }
        return undefined;
      },
    });

    const hostEl = document.createElement("div");
    document.body.append(hostEl);
    const root = createRoot(hostEl);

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

      // 待确认 Agent 审批面板就地显示并支持批准
      expect(hostEl.textContent).toContain("待确认远程执行请求");
      expect(hostEl.textContent).toContain("更新反代配置");
      const approveOnceBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "只批准这一次",
      );
      expect(approveOnceBtn).toBeTruthy();
      await act(async () => {
        approveOnceBtn?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("ResolvePendingApproval", ["apr-1", true, 0, true]);

      // 收到守护进程 ssh:probes 推送后立即更新 HostVitalMiniBars SVG 微型三联负载条
      await act(async () => {
        emit("ssh:probes", {
          "dev-box": {
            host_id: "dev-box",
            reachable: true,
            latency_ms: 15,
            os: "Debian 12",
            cpu_cores: 4,
            cpu_pct: 42,
            mem_pct: 68,
            disk_pct: 55,
            capabilities: ["systemd", "docker"],
            connected: true,
            sampled_at: "2026-11-29T13:02:00Z",
          },
        });
      });
      expect(hostEl.querySelector('[aria-label="CPU 42% · 内存 68% · 磁盘 55%"]')).toBeTruthy();

      // 展开卡片，切换到「文件与配置」页签浏览并备份保存配置
      const summaryBtn = hostEl.querySelector<HTMLElement>(".fold-card-trigger");
      await act(async () => {
        summaryBtn?.click();
        await flushMicrotasks();
      });

      const filesTab = Array.from(hostEl.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        (el) => el.textContent?.trim() === "文件与配置",
      );
      expect(filesTab).toBeTruthy();
      await act(async () => {
        filesTab?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("ListSSHRemoteDir", ["dev-box", "."]);
      expect(hostEl.textContent).toContain("nginx.conf");

      const editFileBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "编辑",
      );
      // 注意行头也有「编辑」按钮，选择表格操作区内的「编辑」按钮
      const tableEditBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("table button")).find(
        (b) => b.textContent?.trim() === "编辑",
      ) ?? editFileBtn;
      await act(async () => {
        tableEditBtn?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("ReadSSHRemoteFile", ["dev-box", "/etc/nginx/nginx.conf"]);

      const editor = hostEl.querySelector<HTMLTextAreaElement>('textarea[aria-label="远端文件内容编辑"]');
      expect(editor).toBeTruthy();
      await act(async () => {
        const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
        proto?.set?.call(editor!, "worker_processes 8;\n");
        editor!.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const saveFileBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "备份并保存",
      );
      await act(async () => {
        saveFileBtn?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("WriteSSHRemoteFile", [
        "dev-box",
        "/etc/nginx/nginx.conf",
        "worker_processes 8;\n",
        true,
        true,
      ]);

      // 切换到「运维配方」页签并触发一键回滚
      const recipesTab = Array.from(hostEl.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        (el) => el.textContent?.trim() === "运维配方",
      );
      await act(async () => {
        recipesTab?.click();
        await flushMicrotasks();
      });
      const rollbackBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("table button")).find(
        (b) => b.textContent?.trim() === "回滚",
      );
      expect(rollbackBtn).toBeTruthy();
      await act(async () => {
        rollbackBtn?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("RollbackRemoteRecipe", ["dev-box", "reload-nginx", {}, true]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      hostEl.remove();
    }
  });

  it("formatChineseUptime 与防锁死 SSHHardeningPanel 双端口安全组过渡及一键收口验证", async () => {
    expect(formatChineseUptime("up 3 weeks, 1 hour, 2 minutes")).toBe("21 天 1 小时");
    expect(formatChineseUptime("2 days, 45 minutes")).toBe("2 天");
    expect(formatChineseUptime("18 minutes")).toBe("18 分钟");

    const pwHost: SSHHostView = {
      id: "cvm-gz",
      name: "腾讯云广州",
      host: "154.40.58.28",
      port: 22,
      user: "root",
      auth_mode: "password",
      env_tag: "prod",
      require_confirm: true,
      has_secret: true,
    };
    expect(describeHostSecurity(pwHost).badgeLabel).toBe("密码登录");

    const { call } = setupBridgeMock({
      hosts: [pwHost],
      onCall: (method) => {
        if (method === "SuggestSSHHighPort") return 51822;
        if (method === "ApplySSHHardening") {
          return {
            host_id: "cvm-gz",
            stage: "waiting_firewall",
            key_deployed: true,
            key_verified: true,
            password_disabled: false,
            old_port: 22,
            active_port: 22,
            pending_port: 51822,
            firewall_hint: "请前往腾讯云安全组放行 TCP 51822",
            summary: "等待云安全组放行 TCP 51822",
            steps: ["已部署并独立验通 Ed25519 密钥"],
          };
        }
        if (method === "FinalizeSSHHardening") {
          return {
            host_id: "cvm-gz",
            stage: "completed",
            key_deployed: false,
            key_verified: true,
            password_disabled: true,
            old_port: 22,
            active_port: 51822,
            summary: "已安全切换至端口 51822 并启用仅密钥登录",
            steps: ["已收口切换至单端口 51822 并关闭密码登录"],
          };
        }
        return undefined;
      },
    });

    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);

    try {
      await act(async () => {
        root.render(
          <BerthStoreProvider>
            <SSHHardeningPanel host={pwHost} />
          </BerthStoreProvider>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(el.textContent).toContain("当前使用密码登录");

      // 勾选「迁移 SSH 至高位端口」，自动调用 SuggestSSHHighPort 填入 51822
      const portCheckbox = el.querySelector<HTMLElement>('[aria-label="迁移 SSH 至高位端口"]');
      expect(portCheckbox).toBeTruthy();
      await act(async () => {
        portCheckbox?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("SuggestSSHHighPort", ["cvm-gz"]);

      // 点击「开始防锁死加固」-> 返回 waiting_firewall，展示安全组放行指引与重试收口按钮
      const applyBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "开始防锁死加固",
      );
      expect(applyBtn).toBeTruthy();
      await act(async () => {
        applyBtn?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("ApplySSHHardening", [
        { host_id: "cvm-gz", disable_password: true, new_port: 51822 },
        true,
      ]);
      expect(el.textContent).toContain("双端口并存中");
      expect(el.textContent).toContain("51822");

      // 点击「已放行安全组 · 拨测并完成切换」-> 调用 FinalizeSSHHardening 完成端口切换
      const finalizeBtn = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.includes("拨测并完成切换"),
      );
      expect(finalizeBtn).toBeTruthy();
      await act(async () => {
        finalizeBtn?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("FinalizeSSHHardening", ["cvm-gz", 51822, true, true]);
      expect(el.textContent).toContain("已安全切换至端口 51822");
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
    }
  });

  it("远端 systemd 服务页签默认收敛为运行与异常，过滤 inactive/dead 与一次性启动单元且支持切换全部", async () => {
    const opsSnapshot: SSHHostOpsSnapshot = {
      host_id: "dev-box",
      sampled_at: "2026-11-29T15:30:00Z",
      services: [
        { unit: "docker.service", load: "loaded", active: "active", sub: "running", description: "Docker Application Container Engine" },
        { unit: "haproxy.service", load: "loaded", active: "failed", sub: "failed", description: "HAProxy Load Balancer" },
        { unit: "cloud-init-local.service", load: "loaded", active: "active", sub: "exited", description: "Cloud-init: Local Stage" },
        { unit: "initrd-cleanup.service", load: "loaded", active: "inactive", sub: "dead", description: "Cleaning Up Initrd" },
      ],
      containers: [],
      ports: [],
    };

    setupBridgeMock({
      onCall: (method) => {
        if (method === "InspectSSHHostOps") return opsSnapshot;
        return undefined;
      },
    });

    const hostEl = document.createElement("div");
    document.body.append(hostEl);
    const root = createRoot(hostEl);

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

      await act(async () => {
        hostEl.querySelector<HTMLElement>(".fold-card-trigger")?.click();
        await flushMicrotasks();
      });

      const svcTab = Array.from(hostEl.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        (el) => el.textContent?.trim() === "服务",
      );
      expect(svcTab).toBeTruthy();
      await act(async () => {
        svcTab?.click();
        await flushMicrotasks();
      });

      // 默认仅展示 running / failed（2 项），隐藏 exited / dead 噪声单元
      expect(hostEl.textContent).toContain("运行与异常 2");
      expect(hostEl.textContent).toContain("全部 4");
      expect(hostEl.textContent).toContain("docker.service");
      expect(hostEl.textContent).toContain("haproxy.service");
      expect(hostEl.textContent).not.toContain("initrd-cleanup.service");
      expect(hostEl.textContent).not.toContain("cloud-init-local.service");

      // 切换到「全部 4」后可查看全部单元
      const allTab = Array.from(hostEl.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        (el) => el.textContent?.trim() === "全部 4",
      );
      expect(allTab).toBeTruthy();
      await act(async () => {
        allTab?.click();
        await flushMicrotasks();
      });
      expect(hostEl.textContent).toContain("initrd-cleanup.service");
      expect(hostEl.textContent).toContain("cloud-init-local.service");
    } finally {
      await act(async () => {
        root.unmount();
      });
      hostEl.remove();
    }
  });

  it("HostStatusRings 渲染 1Panel 风格四圆环（负载·CPU·内存·磁盘）并支持多挂载点切换", async () => {
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);

    try {
      await act(async () => {
        root.render(
          <HostStatusRings
            hostName="prod-hk"
            probe={{
              host_id: "prod-hk",
              reachable: true,
              connected: true,
              latency_ms: 28,
              cpu_cores: 4,
              load1: 0.6,
              cpu_pct: 18,
              cpu_pct_float: 18.4,
              mem_pct: 45,
              mem_pct_float: 45.2,
              mem_used_mb: 3702,
              mem_total_mb: 8192,
              disk_pct: 31,
              disk_pct_float: 31.5,
              disk_used_gb: 12.6,
              disk_total_gb: 40,
              disks: [
                { mount: "/", pct: 31, pct_float: 31.5, used_gb: 12.6, total_gb: 40 },
                { mount: "/data", pct: 78, pct_float: 78.3, used_gb: 156.6, total_gb: 200 },
              ],
              capabilities: ["docker", "caddy"],
              sampled_at: "2026-11-30T08:00:00Z",
            }}
          />,
        );
      });

      expect(el.textContent).toContain("系统负载");
      expect(el.textContent).toContain("运行流畅");
      expect(el.textContent).toContain("CPU 使用率");
      expect(el.textContent).toContain("物理内存");
      expect(el.textContent).toContain("12.6 GB / 40.0 GB");
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
    }
  });

  it("SSHTerminal 卸载组件绝不误杀远端 PTY，重新挂载通过 AttachSSHTerminal 无损回放 64KB 缓冲，仅显式关闭标签才调用 CloseSSHTerminal", async () => {
    const { call } = setupBridgeMock({
      onCall: (method) => {
        if (method === "StartSSHTerminal") {
          return { session_id: "keep-alive-1", host_id: "dev-box", host_label: "dev-box" };
        }
        if (method === "AttachSSHTerminal") {
          return {
            session: { session_id: "keep-alive-1", host_id: "dev-box", host_label: "dev-box" },
            replay: "step 3/5 compiling...\r\n",
          };
        }
        return {};
      },
    });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<SSHTerminal hostId="dev-box" hostName="dev-box" sessionKey="wb:tab-1:primary" />);
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(call).toHaveBeenCalledWith("StartSSHTerminal", ["dev-box", 100, 30, true]);
      expect(call).not.toHaveBeenCalledWith("CloseSSHTerminal", expect.anything());

      // 模拟切换工作区导致组件卸载：不得调用 CloseSSHTerminal！
      await act(async () => {
        root.unmount();
      });
      expect(call).not.toHaveBeenCalledWith("CloseSSHTerminal", expect.anything());

      // 再次挂载同一 sessionKey：自动调用 AttachSSHTerminal 并回放历史输出
      const root2 = createRoot(container);
      await act(async () => {
        root2.render(<SSHTerminal hostId="dev-box" hostName="dev-box" sessionKey="wb:tab-1:primary" />);
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(call).toHaveBeenCalledWith("AttachSSHTerminal", ["keep-alive-1", 100, 30]);
      const secondTerm = xtermMock.instances[1];
      expect(secondTerm.write).toHaveBeenCalledWith("step 3/5 compiling...\r\n");

      await act(async () => {
        root2.unmount();
      });

      // 显式关闭标签页：此时才调用 CloseSSHTerminal
      await act(async () => {
        closePersistentPaneSession("wb:tab-1:primary");
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("CloseSSHTerminal", ["keep-alive-1"]);
    } finally {
      container.remove();
    }
  });

  it("HostsWorkspace 常驻展示全栈运维页签、展示 VPS 到期预警且编辑主机时完整保留 group 与 starred", async () => {
    let savedHostPayload: unknown = null;
    setupBridgeMock({
      hosts: [
        {
          id: "hk-vps",
          name: "hk-vps",
          group: "香港生产组",
          starred: true,
          host: "203.0.113.88",
          port: 22,
          user: "root",
          auth_mode: "key",
          key_path: "~/.ssh/id_ed25519",
          provider: "Bandwagon",
          expires_at: "2026-12-03",
          days_until_expiry: 3,
          billing_cycle: "yearly",
          renew_url: "https://bwh81.net",
          env_tag: "prod",
          require_confirm: true,
          has_secret: false,
        },
      ],
      onCall: (method, args) => {
        if (method === "SaveSSHHost") {
          savedHostPayload = args[0];
          return args[0];
        }
        return undefined;
      },
    });

    const hostEl = document.createElement("div");
    document.body.append(hostEl);
    const root = createRoot(hostEl);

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

      // 分组标题与 VPS 3 天到期告警正常渲染
      expect(hostEl.textContent).toContain("香港生产组");
      expect(hostEl.textContent).toContain("剩 3 天到期");

      // 选中主机卡片打开右侧操作区，再点击「编辑」并直接点击「保存」，验证不会抹掉 group / starred / provider / expires_at
      await act(async () => {
        hostEl.querySelector<HTMLElement>(".fold-card-trigger")?.click();
        await flushMicrotasks();
      });
      const editBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "编辑",
      );
      expect(editBtn).toBeTruthy();
      await act(async () => {
        editBtn?.click();
        await flushMicrotasks();
      });

      // 即使尚未探测 caps，容器与编排、站点与反代、进程、防火墙与端口、计划任务页签也全部常驻可见
      expect(hostEl.textContent).toContain("容器与编排");
      expect(hostEl.textContent).toContain("站点与反代");
      expect(hostEl.textContent).toContain("进程");
      expect(hostEl.textContent).toContain("防火墙与端口");
      expect(hostEl.textContent).toContain("计划任务");

      const saveBtn = Array.from(hostEl.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => b.textContent?.trim() === "保存",
      );
      expect(saveBtn).toBeTruthy();
      await act(async () => {
        saveBtn?.click();
        await flushMicrotasks();
      });

      expect(savedHostPayload).toMatchObject({
        id: "hk-vps",
        group: "香港生产组",
        starred: true,
        provider: "Bandwagon",
        expires_at: "2026-12-03",
        billing_cycle: "yearly",
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      hostEl.remove();
    }
  });

  it("renders explicit host status pill and labeled CPU/Mem/Disk telemetry in both list and grid views", async () => {
    const { emit } = setupBridgeMock({
      hosts: [
        {
          id: "online-node",
          name: "东京生产节点",
          host: "45.76.10.20",
          port: 22,
          user: "root",
          auth_mode: "key",
          env_tag: "prod",
          require_confirm: true,
          has_secret: false,
        },
        {
          id: "offline-node",
          name: "法兰克福备份机",
          host: "88.99.10.30",
          port: 22,
          user: "root",
          auth_mode: "key",
          env_tag: "staging",
          require_confirm: false,
          has_secret: false,
        },
      ],
    });

    const hostEl = document.createElement("div");
    document.body.append(hostEl);
    const root = createRoot(hostEl);

    try {
      await act(async () => {
        root.render(
          <BerthStoreProvider>
            <HostsWorkspace />
          </BerthStoreProvider>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });

      await act(async () => {
        emit("ssh:probes", {
          "online-node": {
            host_id: "online-node",
            reachable: true,
            latency_ms: 38,
            os: "Ubuntu 24.04",
            cpu_pct: 23,
            mem_pct: 54,
            disk_pct: 61,
            capabilities: ["docker"],
            connected: true,
            sampled_at: "2026-11-30T11:30:00Z",
          },
          "offline-node": {
            host_id: "offline-node",
            reachable: false,
            latency_ms: 0,
            cpu_pct: 0,
            mem_pct: 0,
            disk_pct: 0,
            failure: "auth",
            alert: "SSH 密钥被拒绝",
            capabilities: [],
            connected: false,
            sampled_at: "2026-11-30T11:30:00Z",
          },
        });
      });

      // 列表模式：融合分组容器 + 显式在线延迟/认证失败胶囊 + 直出百分比数字
      expect(hostEl.querySelector(".fold-card-group")).toBeTruthy();
      expect(hostEl.textContent).toContain("在线 · 38ms");
      expect(hostEl.textContent).toContain("认证失败");
      expect(hostEl.textContent).toContain("23%");
      expect(hostEl.textContent).toContain("54%");
      expect(hostEl.textContent).toContain("61%");

      // 切换到宫格视图：三段式主机仪器卡同样明确展示状态胶囊、三列负载与失败原因
      const gridTab = Array.from(hostEl.querySelectorAll<HTMLElement>('[role="tab"]')).find(
        (el) => el.textContent?.trim() === "宫格",
      );
      expect(gridTab).toBeTruthy();
      await act(async () => {
        gridTab?.click();
        await flushMicrotasks();
      });

      expect(hostEl.querySelectorAll(".ssh-instrument-tile").length).toBe(2);
      expect(hostEl.textContent).toContain("在线 · 38ms");
      expect(hostEl.textContent).toContain("认证失败");
      expect(hostEl.textContent).toContain("SSH 密钥被拒绝");
      expect(hostEl.textContent).toContain("23%");
      expect(hostEl.textContent).toContain("54%");
      expect(hostEl.textContent).toContain("61%");
    } finally {
      await act(async () => {
        root.unmount();
      });
      hostEl.remove();
    }
  });
});
