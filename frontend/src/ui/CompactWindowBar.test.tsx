/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CompactWindowBar } from "./primitives";

it("targets the current tool session and ignores window updates from other sessions", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  window.history.replaceState(null, "", "/?view=task-manager&toolSession=8");
  const call = vi.fn(async (method: string) => {
    if (method === "GetToolWindowState") return { pinned: true, maximised: false };
    if (method === "SetToolWindowPinned") return false;
    if (method === "ToggleToolWindowMaximise") return true;
    if (method === "CloseToolWindow") throw new Error("独立窗口已关闭");
  });
  let update: (value: unknown) => void = () => undefined;
  const off = vi.fn();
  vi.stubGlobal("__berthBridgeCall", call);
  vi.stubGlobal("__berthBridgeOn", (name: string, callback: typeof update) => {
    expect(name).toBe("tool-window:changed");
    update = callback;
    return off;
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const click = (label: string) => act(() => {
    const control = button(label);
    expect(control).toBeTruthy();
    control?.click();
  });

  try {
    await act(() => root.render(<CompactWindowBar title="迷你任务管理器" />));
    expect(button("关闭窗口")?.classList.contains("win-btn-close")).toBe(true);
    await act(() => update({ session: "9", pinned: false, maximised: true }));
    await click("取消窗口置顶");
    expect(button("窗口置顶")).toBeTruthy();
    await click("最大化窗口");
    expect(button("向下还原窗口")).toBeTruthy();
    await act(() => update({ session: "8", pinned: true, maximised: false }));
    expect(button("取消窗口置顶")).toBeTruthy();
    expect(button("最大化窗口")).toBeTruthy();
    await click("关闭窗口");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("独立窗口已关闭");
    expect(call.mock.calls).toEqual([
      ["GetToolWindowState", ["8"]],
      ["SetToolWindowPinned", ["8", false]],
      ["ToggleToolWindowMaximise", ["8"]],
      ["CloseToolWindow", ["8"]],
    ]);
  } finally {
    await act(() => root.unmount());
    host.remove();
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  }
  expect(off).toHaveBeenCalledOnce();
});

it("dockBackTarget 渲染收回主窗按钮并携带会话号与实体上下文调用 DockToolWindowToMain", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  window.history.replaceState(null, "", "/?view=host&id=hk-1&tab=docker&toolSession=12");
  const call = vi.fn(async (method: string) => {
    if (method === "GetToolWindowState") return { pinned: false, maximised: false };
    if (method === "DockToolWindowToMain") return undefined;
  });
  vi.stubGlobal("__berthBridgeCall", call);
  vi.stubGlobal("__berthBridgeOn", () => () => undefined);

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(() =>
      root.render(
        <CompactWindowBar
          title="香港生产节点"
          dockBackTarget={{
            workspace: "hosts",
            entity_type: "host",
            entity_id: "hk-1",
            tab: "docker",
            title: "香港生产节点",
          }}
        />,
      ),
    );
    const dockBtn = host.querySelector<HTMLButtonElement>('button[aria-label="收回至主窗口右侧操作栏"]');
    expect(dockBtn).toBeTruthy();
    await act(async () => {
      dockBtn?.click();
    });
    expect(call).toHaveBeenCalledWith("DockToolWindowToMain", [
      "12",
      {
        workspace: "hosts",
        entity_type: "host",
        entity_id: "hk-1",
        tab: "docker",
        title: "香港生产节点",
      },
    ]);
  } finally {
    await act(() => root.unmount());
    host.remove();
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  }
});
