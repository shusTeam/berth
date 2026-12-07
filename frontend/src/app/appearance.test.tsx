/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Appearance } from "../api/types";
import { applyLocalePref, useI18n, type LocalePref } from "../i18n";
import { FeedbackProvider } from "../state/feedback";
import { createStrictDesktopMock } from "../test/strictBridgeMock";
import { appearanceDefaults } from "../features/appearance/AppearanceControls";
import { WindowThemeSync } from "../ui/shell/WindowThemeSync";
import { readAppearanceCache, useAppearance } from "./appearance";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function stubMatchMedia() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    media: "",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

describe("useAppearance 并发外观保存与语言切换合并保护", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.documentElement.removeAttribute("data-compact-rows");
    document.documentElement.style.removeProperty("--ui-type-scale");
    applyLocalePref("zh-CN", { persist: false });
  });

  it("延迟的前一笔 SaveAppearance 与后续排队的保存不会把已切换的语言覆盖回去", async () => {
    stubMatchMedia();
    let serverState: Appearance = { ...appearanceDefaults, locale: "system" };
    const savedPayloads: Array<Record<string, unknown>> = [];
    let releaseFirstSave: (() => void) | null = null;
    let firstSave = true;

    const mock = createStrictDesktopMock({
      handlers: {
        GetAppearance: () => ({ ...serverState }),
        SetWindowTheme: () => undefined,
        SaveAppearance: async (args) => {
          const incoming = { ...(args[0] as Record<string, unknown>) };
          savedPayloads.push(incoming);
          if (firstSave) {
            firstSave = false;
            await new Promise<void>((resolve) => {
              releaseFirstSave = resolve;
            });
          }
          const incomingLocale =
            typeof incoming.locale === "string" && incoming.locale.trim()
              ? (incoming.locale as LocalePref)
              : serverState.locale;
          serverState = {
            ...serverState,
            ...(incoming as Partial<Appearance>),
            locale: incomingLocale,
          };
          mock.emit("appearance:changed", { ...serverState });
          return undefined;
        },
        SetLocale: async (args) => {
          const pref = args[0] as LocalePref;
          serverState = { ...serverState, locale: pref };
          mock.emit("appearance:changed", { ...serverState });
          mock.emit("locale:changed", { pref, effective: pref === "en-US" ? "en-US" : "zh-CN" });
          return undefined;
        },
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    let api: ReturnType<typeof useAppearance> | null = null;
    let currentPref: LocalePref = "system";
    function Harness() {
      api = useAppearance();
      const i18n = useI18n();
      currentPref = i18n.pref;
      return (
        <WindowThemeSync>
          <span data-testid="probe">{`${api.appearance.text_size}:${Boolean(api.appearance.compact_rows)}:${api.appearance.locale}:${currentPref}`}</span>
        </WindowThemeSync>
      );
    }

    await act(async () => {
      root.render(
        <FeedbackProvider>
          <Harness />
        </FeedbackProvider>,
      );
      await flushMicrotasks();
    });

    await act(async () => {
      api!.changeAppearance({ text_size: 110 });
      api!.changeAppearance({ compact_rows: true });
      api!.changeLocale("en-US");
      await flushMicrotasks();
    });

    expect(serverState.locale).toBe("en-US");
    expect(currentPref).toBe("en-US");

    // Release delayed first SaveAppearance so queued SaveAppearance #2 executes after SetLocale.
    expect(releaseFirstSave).not.toBeNull();
    await act(async () => {
      releaseFirstSave?.();
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(savedPayloads.length).toBe(2);
    for (const payload of savedPayloads) {
      expect(Object.prototype.hasOwnProperty.call(payload, "locale")).toBe(false);
    }

    expect(serverState.text_size).toBe(110);
    expect(serverState.compact_rows).toBe(true);
    expect(serverState.locale).toBe("en-US");
    expect(api!.appearance.text_size).toBe(110);
    expect(api!.appearance.compact_rows).toBe(true);
    expect(api!.appearance.locale).toBe("en-US");
    expect(currentPref).toBe("en-US");
    expect(readAppearanceCache()?.locale).toBe("en-US");
    expect(readAppearanceCache()?.text_size).toBe(110);
    expect(readAppearanceCache()?.compact_rows).toBe(true);
    expect(document.documentElement.getAttribute("data-compact-rows")).toBe("true");
  });

  it("视觉保存失败仅回滚视觉字段，保留刚切换成功的语言", async () => {
    stubMatchMedia();
    let serverState: Appearance = { ...appearanceDefaults, text_size: 100, locale: "system" };
    let rejectSave: ((err: Error) => void) | null = null;

    const mock = createStrictDesktopMock({
      handlers: {
        GetAppearance: () => ({ ...serverState }),
        SetWindowTheme: () => undefined,
        SaveAppearance: () =>
          new Promise<void>((_resolve, reject) => {
            rejectSave = reject;
          }),
        SetLocale: async (args) => {
          const pref = args[0] as LocalePref;
          serverState = { ...serverState, locale: pref };
          mock.emit("appearance:changed", { ...serverState });
          mock.emit("locale:changed", { pref, effective: "en-US" });
          return undefined;
        },
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    let api: ReturnType<typeof useAppearance> | null = null;
    let currentPref: LocalePref = "system";
    function Harness() {
      api = useAppearance();
      currentPref = useI18n().pref;
      return <WindowThemeSync />;
    }

    await act(async () => {
      root.render(
        <FeedbackProvider>
          <Harness />
        </FeedbackProvider>,
      );
      await flushMicrotasks();
    });

    await act(async () => {
      api!.changeAppearance({ text_size: 120 });
      api!.changeLocale("en-US");
      await flushMicrotasks();
    });

    expect(currentPref).toBe("en-US");
    await act(async () => {
      rejectSave?.(new Error("disk write failed"));
      await flushMicrotasks();
    });

    expect(api!.appearance.text_size).toBe(100);
    expect(api!.appearance.locale).toBe("en-US");
    expect(currentPref).toBe("en-US");
    expect(readAppearanceCache()?.locale).toBe("en-US");
    expect(api!.appearanceError).not.toBeNull();
  });
});
