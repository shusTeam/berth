/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceFlowSession } from "../api/types";
import { GitHubDeviceAuth } from "./GitHubDeviceAuth";

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function buttons(host: HTMLElement): HTMLButtonElement[] {
  return Array.from(host.querySelectorAll<HTMLButtonElement>("button"));
}

function buttonByText(host: HTMLElement, text: string): HTMLButtonElement | undefined {
  return buttons(host).find((b) => b.textContent?.trim() === text);
}

async function mount(props: Partial<React.ComponentProps<typeof GitHubDeviceAuth>>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onStart = props.onStart ?? vi.fn(async () => undefined);
  const onCancel = props.onCancel ?? vi.fn(async () => undefined);
  const render = async (session?: DeviceFlowSession | null, extra: Partial<React.ComponentProps<typeof GitHubDeviceAuth>> = {}) => {
    await act(async () => {
      root.render(
        <GitHubDeviceAuth
          purpose="login"
          idleText="尚未授权，获取授权码后在浏览器完成登录"
          startLabel="获取授权码"
          {...props}
          {...extra}
          session={session}
          onStart={onStart}
          onCancel={onCancel}
        />,
      );
      await flush();
    });
  };
  const unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  };
  return { host, render, unmount, onStart, onCancel };
}

const waiting: DeviceFlowSession = {
  active: true,
  purpose: "login",
  status: "waiting",
  user_code: "ABCD-1234",
  verification_uri: "https://github.com/login/device",
  started_at: "2026-11-25T00:00:00Z",
  expires_at: new Date(Date.now() + 15 * 60000).toISOString(),
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GitHubDeviceAuth 四种状态", () => {
  it("未开始：一句结论加开始授权按钮，点击调用 onStart", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { host, render, unmount, onStart } = await mount({});
    await render(null);
    expect(host.textContent).toContain("尚未授权，获取授权码后在浏览器完成登录");
    const start = buttonByText(host, "获取授权码");
    expect(start).toBeTruthy();
    await act(async () => {
      start?.click();
      await flush();
    });
    expect(onStart).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it("等待中：大字验证码、复制、打开链接、有效期与取消，拿到验证码先调后端复制", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const bridge = vi.fn(async () => null);
    vi.stubGlobal("__berthBridgeCall", bridge);
    vi.stubGlobal("__berthBridgeOn", () => () => undefined);
    const { host, render, unmount, onCancel } = await mount({});
    await render(waiting);

    expect(host.textContent).toContain("在浏览器中输入以下代码");
    expect(host.textContent).toContain("ABCD-1234");
    expect(host.textContent).toContain("等待在浏览器完成授权");
    expect(host.textContent).toContain("分钟有效");
    expect(host.textContent).toContain("https://github.com/login/device");
    expect(host.querySelector(".verify-code-text")?.textContent).toBe("ABCD-1234");
    expect(buttonByText(host, "取消")).toBeTruthy();

    const copyCalls = bridge.mock.calls.filter((c) => (c as unknown[])[0] === "CopyToClipboard");
    expect(copyCalls.length).toBe(1);
    expect((copyCalls[0] as unknown[])[1]).toEqual(["ABCD-1234"]);
    expect(host.querySelector('button[aria-label="已复制"]')).toBeTruthy();

    await act(async () => {
      buttonByText(host, "取消")?.click();
      await flush();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it("后端复制失败时退回浏览器剪贴板", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("__berthBridgeCall", vi.fn(async () => {
      throw new Error("剪贴板被占用");
    }));
    vi.stubGlobal("__berthBridgeOn", () => () => undefined);
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { render, unmount } = await mount({});
    await render(waiting);
    expect(writeText).toHaveBeenCalledWith("ABCD-1234");
    await unmount();
  });

  it("失败或过期：原位一行原因，加重新获取验证码与取消", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { host, render, unmount, onStart } = await mount({});
    await render({
      active: false,
      purpose: "login",
      status: "expired",
      error: "验证码已过期（15 分钟内未完成授权），请重新获取验证码",
    });
    expect(host.textContent).toContain("验证码已过期");
    expect(host.textContent).not.toContain("在浏览器中输入以下代码");
    expect(buttonByText(host, "取消")).toBeTruthy();
    const retry = buttonByText(host, "重新获取验证码");
    expect(retry).toBeTruthy();
    await act(async () => {
      retry?.click();
      await flush();
    });
    expect(onStart).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it("用途不一致的会话不显示，授权成功只回调一次", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("__berthBridgeCall", vi.fn(async () => null));
    vi.stubGlobal("__berthBridgeOn", () => () => undefined);
    const onAuthorized = vi.fn();
    const { host, render, unmount } = await mount({ onAuthorized });

    await render({ ...waiting, purpose: "delete_scope" });
    expect(host.textContent).not.toContain("ABCD-1234");
    expect(host.textContent).toContain("尚未授权");

    await render(waiting);
    expect(host.textContent).toContain("ABCD-1234");
    await render({ ...waiting, active: false, status: "authorized" });
    await render({ ...waiting, active: false, status: "authorized" });
    expect(onAuthorized).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("在浏览器中输入以下代码");
    await unmount();
  });
});
