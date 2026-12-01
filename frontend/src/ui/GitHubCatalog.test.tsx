/* @vitest-environment jsdom */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError } from "../api/client";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";
import { ProjectsWorkspace } from "../workspaces/FleetWorkspace";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function OpenRemoteTab() {
  const store = useBerthStore();
  const { navigate } = store;
  useEffect(() => {
    navigate({ workspace: "projects", projectsTab: "remote" });
  }, [navigate]);
  return null;
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("GitHub 远端仓库读取失败的表达", () => {
  it("后端分类码被识别并从展示文案中剥离", () => {
    const err = classifyError(new Error("[gh_unauthenticated] GitHub 未登录或授权已过期"));
    expect(err.code).toBe("gh_unauthenticated");
    expect(err.message).toBe("GitHub 未登录或授权已过期");
    const scopeErr = classifyError(new Error("[gh_missing_delete_scope] 当前 GitHub 授权缺少 delete_repo 删除权限"));
    expect(scopeErr.code).toBe("gh_missing_delete_scope");
    expect(scopeErr.kind).toBe("blocked");
    expect(classifyError(new Error("[gh_parse] 远端仓库数据解析失败")).kind).toBe("parse");
    expect(classifyError(new Error("[gh_timeout] 读取远端仓库超时")).kind).toBe("network");
  });

  it("刷新失败时保留旧列表并显示读取失败提示与授权入口，成功后提示消失", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("dark"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));

    let managedCalls = 0;
    let failNext = false;
    const call = vi.fn(async (method: string) => {
      switch (method) {
        case "ListManagedGitHubRepos": {
          managedCalls += 1;
          if (failNext) throw new Error("[gh_unauthenticated] GitHub 未登录或授权已过期，请先到账号授权重新登录");
          return [
            {
              name_with_owner: "waasabi/berth-demo",
              owner: "waasabi",
              name: "berth-demo",
              is_private: true,
              is_archived: false,
              stargazer_count: 1,
              fork_count: 0,
              description: "demo repo",
              updated_at: "2026-11-20T00:00:00Z",
              url: "https://github.com/waasabi/berth-demo",
            },
          ];
        }
        case "ListStarredGitHubRepos":
          return [];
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
          return [];
        default:
          return {};
      }
    });
    vi.stubGlobal("__berthBridgeCall", call);
    vi.stubGlobal("__berthBridgeOn", () => () => undefined);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <BerthStoreProvider>
            <OpenRemoteTab />
            <ProjectsWorkspace />
          </BerthStoreProvider>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
      expect(host.textContent).toContain("waasabi/berth-demo");
      expect(host.textContent).not.toContain("读取失败");

      failNext = true;
      const refresh = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "刷新",
      );
      expect(refresh).toBeTruthy();
      const before = managedCalls;
      await act(async () => {
        refresh?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(managedCalls).toBe(before + 1);
      expect(host.textContent).toContain("读取失败");
      expect(host.textContent).toContain("下面是上次的结果");
      expect(host.textContent).toContain("waasabi/berth-demo");
      expect(host.textContent).toContain("获取授权码");
      expect(host.textContent).not.toContain("前往账号授权");
      expect(host.textContent).toContain("重试");

      failNext = false;
      const retry = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "重试",
      );
      await act(async () => {
        retry?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });
      expect(host.textContent).not.toContain("下面是上次的结果");
      expect(host.textContent).toContain("waasabi/berth-demo");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("远端仓库缺少 delete_repo 权限时悬浮提示、可点击拉起授权，授权后不重刷列表即原地解锁按钮并完成删除", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("dark"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));

    let managedCalls = 0;
    let hasDeleteScope = false;
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const emit = (event: string, payload: unknown) => {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    };

    const call = vi.fn(async (method: string, args: unknown[] = []) => {
      switch (method) {
        case "InspectGitHubAuth":
          return {
            state: "authorized",
            username: "waasabi",
            repository: "waasabi/berth-state",
            has_delete_scope: hasDeleteScope,
          };
        case "StartGitHubDeviceFlow":
          expect(args[0]).toBe("delete_scope");
          return {
            active: true,
            purpose: "delete_scope",
            status: "waiting",
            user_code: "EFGH-5678",
            verification_uri: "https://github.com/login/device",
            started_at: "2026-11-29T10:00:00Z",
            expires_at: new Date(Date.now() + 15 * 60000).toISOString(),
          };
        case "ListManagedGitHubRepos":
          managedCalls += 1;
          return [
            {
              name_with_owner: "waasabi/berth-demo",
              owner: "waasabi",
              name: "berth-demo",
              is_private: true,
              is_archived: false,
              stargazer_count: 1,
              fork_count: 0,
              description: "demo repo",
              updated_at: "2026-11-20T00:00:00Z",
              url: "https://github.com/waasabi/berth-demo",
            },
          ];
        case "MutateRemoteGitHubRepo":
          return null;
        case "ListStarredGitHubRepos":
          return [];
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
          return [];
        default:
          return {};
      }
    });

    vi.stubGlobal("__berthBridgeCall", call);
    vi.stubGlobal("__berthBridgeOn", (event: string, cb: (payload: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(cb);
      listeners.set(event, set);
      return () => set.delete(cb);
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <BerthStoreProvider>
            <OpenRemoteTab />
            <ProjectsWorkspace />
          </BerthStoreProvider>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(managedCalls).toBe(1);
      const findDeleteBtn = () =>
        Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
          (btn) => btn.textContent?.trim() === "删除",
        );
      const delBtnBefore = findDeleteBtn();
      expect(delBtnBefore).toBeTruthy();
      expect(delBtnBefore?.disabled).toBe(false);
      expect(delBtnBefore?.className).toContain("btn-ghost");

      // 1) Hover 停顿后弹出缺少 delete_repo 权限的提示胶囊
      vi.useFakeTimers();
      await act(async () => {
        delBtnBefore?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      await act(async () => {
        vi.advanceTimersByTime(420);
      });
      vi.useRealTimers();
      const tooltip = document.body.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent).toContain("缺少 GitHub delete_repo 权限");

      // 2) 点击删除按钮拉起授权弹窗并启动 delete_scope 设备码授权
      await act(async () => {
        delBtnBefore?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });
      expect(document.body.textContent).toContain("追加远端仓库删除授权");
      const startAuthBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "获取授权码",
      );
      expect(startAuthBtn).toBeTruthy();
      await act(async () => {
        startAuthBtn?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });
      expect(document.body.textContent).toContain("EFGH-5678");

      // 3) 收到 auth:changed 授权完成事件：不重拉列表（managedCalls 仍为 1），行按钮原地解锁为 btn-danger，弹窗原地切入删除确认
      hasDeleteScope = true;
      await act(async () => {
        emit("auth:changed", {
          state: "authorized",
          username: "waasabi",
          repository: "waasabi/berth-state",
          has_delete_scope: true,
          device_flow: {
            active: false,
            purpose: "delete_scope",
            status: "authorized",
            started_at: "2026-11-29T10:00:00Z",
          },
        });
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(managedCalls).toBe(1);
      expect(findDeleteBtn()?.className).toContain("btn-danger");
      expect(document.body.textContent).toContain("输入仓库全名 waasabi/berth-demo 确认删除");
      expect(document.body.querySelector(".confirm-dialog-label")?.closest("label")).toBeNull();

      const copyBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button.copy-pill")).find(
        (btn) => btn.textContent?.includes("复制"),
      );
      expect(copyBtn).toBeTruthy();
      await act(async () => {
        copyBtn?.click();
        await flushMicrotasks();
      });
      expect(call).toHaveBeenCalledWith("CopyToClipboard", ["waasabi/berth-demo"]);

      // 4) 输入仓库全名并确认删除：局部移除仓库，全程不触发 ListManagedGitHubRepos 重刷
      const input = document.body.querySelector<HTMLInputElement>('input[placeholder="waasabi/berth-demo"]');
      expect(input).toBeTruthy();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "waasabi/berth-demo");
        input?.dispatchEvent(new Event("input", { bubbles: true }));
        input?.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const confirmBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.trim() === "永久删除远端仓库",
      );
      expect(confirmBtn?.disabled).toBe(false);
      await act(async () => {
        confirmBtn?.click();
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(call).toHaveBeenCalledWith("MutateRemoteGitHubRepo", [
        "waasabi/berth-demo",
        "delete",
        "waasabi/berth-demo",
        true,
      ]);
      expect(managedCalls).toBe(1);
      expect(host.textContent).not.toContain("waasabi/berth-demo");
    } finally {
      vi.useRealTimers();
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
