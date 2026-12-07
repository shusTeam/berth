import { afterEach, beforeEach } from "vitest";
import { applyLocalePref } from "../i18n";
import { clearPendingCache } from "../state/cache";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  applyLocalePref("zh-CN", { persist: false });
  if (typeof window === "undefined") return;

  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
  }

  if (typeof globalThis.ResizeObserver !== "function") {
    class FallbackResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: FallbackResizeObserver,
    });
  }

  if (typeof globalThis.IntersectionObserver !== "function") {
    class FallbackIntersectionObserver {
      readonly root = null;
      readonly rootMargin = "0px";
      readonly thresholds = [0];
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    Object.defineProperty(globalThis, "IntersectionObserver", {
      configurable: true,
      writable: true,
      value: FallbackIntersectionObserver,
    });
  }
});

afterEach(() => {
  clearPendingCache();
  if (typeof localStorage !== "undefined") {
    localStorage.clear();
  }
});
