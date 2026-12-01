/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WindowThemeSync } from "./WindowThemeSync";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("WindowThemeSync 跨窗口主题与外观同步", () => {
  afterEach(() => {
    localStorage.clear();
    const root = document.documentElement;
    root.removeAttribute("data-theme");
    root.removeAttribute("data-theme-switching");
    root.removeAttribute("data-compact-rows");
    root.style.removeProperty("--user-accent");
    root.style.removeProperty("--user-accent-contrast");
    root.style.removeProperty("--ui-type-scale");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("副窗监听 storage 与 theme:changed / appearance:changed 事件同步主题、强调色、字号与紧凑行高且不主动调用 SetWindowTheme", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("dark"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    const listeners = new Map<string, Set<(data: unknown) => void>>();
    const emit = (name: string, data: unknown) => {
      for (const cb of listeners.get(name) ?? []) cb(data);
    };

    const call = vi.fn(async (method: string) => {
      if (method === "GetAppearance") {
        return { accent: "#2563eb", text_size: 110, compact_rows: true };
      }
      return undefined;
    });
    vi.stubGlobal("__berthBridgeCall", call);
    vi.stubGlobal("__berthBridgeOn", (name: string, cb: (data: unknown) => void) => {
      const set = listeners.get(name) ?? new Set();
      set.add(cb);
      listeners.set(name, set);
      return () => set.delete(cb);
    });

    localStorage.setItem("berth.theme.mode", "light");
    localStorage.setItem(
      "berth.cache.v2.appearance",
      JSON.stringify({ accent: "#2563eb", text_size: 110, compact_rows: true }),
    );

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<WindowThemeSync />);
      });
      await act(async () => {
        await flushMicrotasks();
      });

      const docRoot = document.documentElement;
      expect(docRoot.getAttribute("data-theme")).toBe("light");
      expect(docRoot.style.getPropertyValue("--user-accent")).toBe("#2563eb");
      expect(docRoot.style.getPropertyValue("--ui-type-scale")).toBe("1.1");
      expect(docRoot.getAttribute("data-compact-rows")).toBe("true");
      expect(call.mock.calls.some(([method]) => method === "SetWindowTheme")).toBe(false);

      // 1. 跨窗口 localStorage storage 事件同步暗色主题与紧凑行高关闭
      await act(async () => {
        localStorage.setItem("berth.theme.mode", "dark");
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "berth.theme.mode",
            newValue: "dark",
          }),
        );
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "berth.cache.v2.appearance",
            newValue: JSON.stringify({ accent: "#0d9488", text_size: 120, compact_rows: false }),
          }),
        );
      });

      expect(docRoot.getAttribute("data-theme")).toBe("dark");
      expect(docRoot.style.getPropertyValue("--user-accent")).toBe("#0d9488");
      expect(docRoot.style.getPropertyValue("--ui-type-scale")).toBe("1.2");
      expect(docRoot.getAttribute("data-compact-rows")).toBeNull();

      // 2. Wails 桌面事件 theme:changed & appearance:changed 实时同步
      await act(async () => {
        emit("theme:changed", { theme: "light" });
        emit("appearance:changed", { accent: "#ce2c31", text_size: 90, compact_rows: true });
      });

      expect(docRoot.getAttribute("data-theme")).toBe("light");
      expect(docRoot.getAttribute("data-theme-switching")).toBeNull();
      expect(docRoot.style.getPropertyValue("--user-accent")).toBe("#ce2c31");
      expect(docRoot.style.getPropertyValue("--ui-type-scale")).toBe("0.9");
      expect(docRoot.getAttribute("data-compact-rows")).toBe("true");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("主窗 isPrimary 为 true 时主动调用 SetWindowTheme", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));

    const call = vi.fn(async (_method: string, _args?: readonly unknown[]) => undefined);
    vi.stubGlobal("__berthBridgeCall", call);
    vi.stubGlobal("__berthBridgeOn", () => () => undefined);

    localStorage.setItem("berth.theme.mode", "dark");

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<WindowThemeSync isPrimary />);
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(call.mock.calls.some(([method, args]) => method === "SetWindowTheme" && args?.[0] === "dark")).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
