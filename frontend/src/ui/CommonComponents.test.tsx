/* @vitest-environment jsdom */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthCard } from "./AuthCard";
import {
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  FilterChipBar,
  InlineConfirmRow,
  RelativeTime,
  SkeletonPanel,
  ToastPill,
} from "./primitives";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("公共授权、筛选和确认组件", () => {
  it.each(["idle", "pending", "success", "failed", "expired"] as const)("按 %s 状态呈现摘要和操作", (state) => {
    act(() => root.render(<AuthCard state={state} summary="当前状态" primary={<button>继续</button>} />));
    const card = host.querySelector(`[data-state="${state}"]`)!;
    expect(card.textContent).toContain("当前状态");
    expect(card.querySelector("button")?.textContent).toBe("继续");
    expect(Boolean(card.querySelector('[role="alert"]'))).toBe(state === "failed" || state === "expired");
  });

  it("仓库名匹配才确认，Esc 取消并返回原入口", () => {
    const confirm = vi.fn();
    const cancel = vi.fn();
    function Fixture() {
      const [open, setOpen] = useState(false);
      const [value, setValue] = useState("");
      return (
        <>
          <button onClick={() => setOpen(true)}>打开</button>
          <InlineConfirmRow
            open={open}
            message="远端删除后无法恢复"
            confirmLabel="删除"
            confirmation={{ label: "仓库全名", expected: "example/repo", value, onChange: setValue }}
            onConfirm={confirm}
            onCancel={() => { cancel(); setOpen(false); }}
          />
          <button onClick={() => setValue("example/repo")}>填写匹配值</button>
        </>
      );
    }
    act(() => root.render(<Fixture />));
    const trigger = host.querySelector("button")!;
    trigger.focus();
    act(() => trigger.click());
    const input = host.querySelector("input")!;
    const submit = host.querySelector<HTMLButtonElement>(".inline-confirm-actions button:last-child")!;
    expect(document.activeElement).toBe(input);
    expect(submit.disabled).toBe(true);
    act(() => submit.click());
    expect(confirm).not.toHaveBeenCalled();
    act(() => host.querySelector<HTMLButtonElement>(":scope > button:last-child")!.click());
    expect(submit.disabled).toBe(false);
    act(() => submit.click());
    expect(confirm).toHaveBeenCalledOnce();
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(cancel).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
  });

  it("更多筛选使用公共菜单，选中项和计数可访问", () => {
    const select = vi.fn();
    act(() => root.render(
      <FilterChipBar ariaLabel="仓库筛选" items={[{ value: "all", label: "全部" }]}
        moreItems={[{ value: "archived", label: "已归档", count: 0 }]} value="archived" onChange={select} />,
    ));
    act(() => host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
    const option = document.querySelector<HTMLButtonElement>('[role="menuitemradio"]')!;
    expect(option.getAttribute("aria-checked")).toBe("true");
    expect(option.textContent).toContain("0");
    act(() => option.click());
    expect(select).toHaveBeenCalledWith("archived");
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("内联确认以 alertdialog 呈现，危险确认用实心按钮", () => {
    act(() => root.render(
      <InlineConfirmRow open danger message="结束进程，无法撤回" confirmLabel="确认结束" onConfirm={() => undefined} onCancel={() => undefined} />,
    ));
    const row = host.querySelector('[role="alertdialog"]')!;
    expect(row).not.toBeNull();
    expect(row.querySelector(".inline-confirm-actions button:last-child")?.className).toContain("btn-danger-solid");
  });
});

describe("公共反馈、空态与时间组件", () => {
  it.each([
    ["ok", "完成"],
    ["info", "提示"],
  ] as const)("toast %s 色调显示对应徽章", (tone, badge) => {
    act(() => root.render(<ToastPill message="已保存" tone={tone} />));
    const pill = host.querySelector(".toast-pill")!;
    expect(pill.getAttribute("data-tone")).toBe(tone);
    expect(pill.textContent).toContain(badge);
    expect(pill.textContent).toContain("已保存");
  });

  it.each([
    ["business", "alert"],
    ["network", "alert"],
    ["info", "status"],
    ["success", "status"],
  ] as const)("FeedbackBanner %s 使用 %s 角色", (kind, role) => {
    act(() => root.render(<FeedbackBanner error={{ kind, message: "结果" }} onDismiss={() => undefined} />));
    const banner = host.querySelector(".feedback-banner")!;
    expect(banner.getAttribute("data-kind")).toBe(kind);
    expect(banner.getAttribute("role")).toBe(role);
  });

  it("SkeletonPanel 首次读取失败时说明原因并可重试，不停在骨架", () => {
    const retry = vi.fn();
    act(() => root.render(<SkeletonPanel rows={4} variant="cards" />));
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    expect(host.querySelector(".skeleton-shimmer")).not.toBeNull();

    act(() =>
      root.render(
        <SkeletonPanel rows={4} variant="cards" error={{ kind: "network", message: "守护进程未响应" }} onRetry={retry} />,
      ),
    );
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("守护进程未响应");
    expect(host.querySelector(".skeleton-shimmer")).toBeNull();
    act(() => alert.querySelector("button")!.click());
    expect(retry).toHaveBeenCalledOnce();
  });

  it("EmptyState 带图标和下一步入口", () => {
    const action = vi.fn();
    act(() => root.render(<EmptyState icon="folder" summary="暂无项目" actionLabel="导入项目" onAction={action} />));
    const empty = host.querySelector(".empty-state")!;
    expect(empty.querySelector(".icon-svg")).not.toBeNull();
    act(() => empty.querySelector("button")!.click());
    expect(action).toHaveBeenCalledOnce();
  });

  it("ConfirmDialog busy 时锁定取消", () => {
    act(() => root.render(
      <ConfirmDialog open busy title="归档" items={[]} consequence="可从备份恢复" confirmLabel="确认" onConfirm={() => undefined} onCancel={() => undefined} />,
    ));
    const cancel = [...document.querySelectorAll<HTMLButtonElement>(".dialog-actions button")].find((b) => b.textContent === "取消")!;
    expect(cancel.disabled).toBe(true);
  });

  it("ConfirmDialog 名称匹配才确认，退场期间 Esc 关闭后焦点回到触发控件", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.useFakeTimers();
    // jsdom 不做布局，getClientRects 恒为空；useDialogFocus 按它过滤可见控件，这里模拟成已渲染。
    const rectsSpy = vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
      () => [new DOMRect(0, 0, 1, 1)] as unknown as DOMRectList,
    );
    const confirm = vi.fn();
    function Fixture() {
      const [open, setOpen] = useState(false);
      const [value, setValue] = useState("");
      return (
        <>
          <button onClick={() => setOpen(true)}>删除主机</button>
          <ConfirmDialog
            open={open}
            danger
            title="删除远程主机"
            items={["prod-01"]}
            consequence={<strong>删除后无法恢复</strong>}
            confirmLabel="删除"
            confirmation={{ label: "主机名", expected: "prod-01", value, onChange: setValue }}
            onConfirm={confirm}
            onCancel={() => setOpen(false)}
          />
        </>
      );
    }
    try {
      act(() => root.render(<Fixture />));
      const trigger = host.querySelector("button")!;
      trigger.focus();
      act(() => trigger.click());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const input = dialog.querySelector("input")!;
      const submit = [...dialog.querySelectorAll<HTMLButtonElement>(".dialog-actions button")].at(-1)!;
      expect(dialog.querySelector("strong")?.textContent).toBe("删除后无法恢复");
      expect(document.activeElement).toBe(input);
      expect(submit.disabled).toBe(true);
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "prod-01");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(submit.disabled).toBe(false);
      act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      expect(confirm).toHaveBeenCalledOnce();
      act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      expect(document.querySelector('[role="dialog"]')?.getAttribute("data-stage")).toBe("exit");
      expect(document.activeElement).toBe(trigger);
      act(() => vi.advanceTimersByTime(1000));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      rectsSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("RelativeTime 保留机器可读时间，非法输入不写 dateTime", () => {
    const iso = new Date().toISOString();
    act(() => root.render(<RelativeTime iso={iso} />));
    const time = host.querySelector("time")!;
    expect(time.getAttribute("datetime")).toBe(iso);
    expect(time.textContent).toBe("刚刚");
    act(() => root.render(<RelativeTime iso="not-a-date" />));
    expect(host.querySelector("time")!.hasAttribute("datetime")).toBe(false);
  });
});
