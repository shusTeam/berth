/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SSHHostKeyDetail, SSHTestResult } from "../api/types";
import { SSHHostKeyPanel, isHostKeyFailure } from "./SSHHostKeyPanel";

const CURRENT = "SHA256:KvXDlau0currentcurrentcurrentcurrentcurrent0";
const RECORDED = "SHA256:yv6u6q3crecordedrecordedrecordedrecorded00";

function makeResult(failure: SSHTestResult["failure"], hostKey: Partial<SSHHostKeyDetail> = {}): SSHTestResult & { host_key: SSHHostKeyDetail } {
  return {
    host_id: "h1",
    reachable: false,
    latency_ms: 12,
    failure,
    host_key: {
      address: "38.246.245.38:22",
      key_type: "ssh-ed25519",
      fingerprint: CURRENT,
      recorded: failure === "host_key_changed" ? [{ type: "ssh-ed25519", fingerprint: RECORDED }] : [],
      plan_id: "a".repeat(24),
      plan_digest: "b".repeat(64),
      ...hostKey,
    },
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function render(result: SSHTestResult & { host_key: SSHHostKeyDetail }, onTrust = vi.fn()) {
  act(() => {
    root.render(<SSHHostKeyPanel hostName="caowo.fun" result={result} busy={false} onTrust={onTrust} />);
  });
  return onTrust;
}

// 确认弹窗通过 portal 挂到 body，按钮从整个文档里找。
function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.includes(text));
}

describe("SSH 主机密钥核对面板", () => {
  it("只有主机密钥类失败且带详情时才展示面板", () => {
    expect(isHostKeyFailure(makeResult("host_key_changed"))).toBe(true);
    expect(isHostKeyFailure({ host_id: "h1", reachable: false, latency_ms: 1, failure: "auth" })).toBe(false);
    expect(isHostKeyFailure({ host_id: "h1", reachable: false, latency_ms: 1, failure: "host_key_changed" })).toBe(false);
    expect(isHostKeyFailure(undefined)).toBe(false);
  });

  it("指纹变化：并排显示已记录与当前指纹，说明重装才会变化，并给出服务器核对命令", () => {
    render(makeResult("host_key_changed"));
    const text = host.textContent ?? "";
    expect(text).toContain(RECORDED);
    expect(text).toContain(CURRENT);
    expect(text).toContain("服务器重装");
    expect(text).toContain("ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub");
    expect(buttonByText("核对后信任新指纹")).toBeDefined();
  });

  it("信任需要两步：先点按钮出现风险确认，再确认才触发写入", () => {
    const onTrust = render(makeResult("host_key_changed"));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(buttonByText("信任并写入 known_hosts")).toBeUndefined();
    act(() => buttonByText("核对后信任新指纹")!.click());
    expect(onTrust).not.toHaveBeenCalled();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("信任并写入 known_hosts");
    expect(dialog?.textContent).toContain(CURRENT);
    act(() => buttonByText("信任并写入 known_hosts")!.click());
    expect(onTrust).toHaveBeenCalledTimes(1);
  });

  it("未知主机：显示没有记录，并按密钥类型给出对应的服务器公钥文件", () => {
    render(makeResult("host_key_unknown", { key_type: "ecdsa-sha2-nistp256" }));
    const text = host.textContent ?? "";
    expect(text).toContain("known_hosts 里没有这台主机的记录");
    expect(text).toContain("ssh_host_ecdsa_key.pub");
  });

  it("已吊销：不提供信任入口", () => {
    render(makeResult("host_key_revoked"));
    expect(buttonByText("核对后信任新指纹")).toBeUndefined();
    expect(host.textContent).toContain("@revoked");
  });

  it("缺少信任凭证时信任按钮不可用", () => {
    render(makeResult("host_key_changed", { plan_id: undefined, plan_digest: undefined }));
    expect(buttonByText("核对后信任新指纹")!.disabled).toBe(true);
  });
});
