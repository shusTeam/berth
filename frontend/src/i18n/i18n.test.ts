/* @vitest-environment jsdom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyLocalePref,
  getEffectiveLocale,
  getLocalePref,
  LOCALE_STORAGE_KEY,
  normalizeLocalePref,
  resolveEffectiveLocale,
  t,
  useI18n,
} from "./index";
import { EN_MESSAGES, ZH_MESSAGES, type MessageKey } from "./messages";

function extractPlaceholders(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    out.add(m[1]);
  }
  return Array.from(out).sort();
}

describe("frontend i18n catalogs & store", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    applyLocalePref("zh-CN", { persist: false });
  });

  it("maintains full key parity, non-empty values, and matching placeholders between zh-CN and en-US", () => {
    const zhKeys = Object.keys(ZH_MESSAGES) as MessageKey[];
    const enKeys = Object.keys(EN_MESSAGES) as MessageKey[];
    expect(zhKeys.length).toBeGreaterThan(100);
    expect(new Set(enKeys)).toEqual(new Set(zhKeys));

    for (const key of zhKeys) {
      const zhVal = ZH_MESSAGES[key];
      const enVal = EN_MESSAGES[key];
      expect(zhVal.trim().length, `empty zh value for ${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `empty en value for ${key}`).toBeGreaterThan(0);
      expect(extractPlaceholders(enVal), `placeholder mismatch for ${key}`).toEqual(
        extractPlaceholders(zhVal),
      );
    }
  });

  it("resolves 'system' from navigator language and switches cleanly between zh-CN and en-US", () => {
    expect(normalizeLocalePref("zh")).toBe("zh-CN");
    expect(normalizeLocalePref("en")).toBe("en-US");
    expect(normalizeLocalePref("unknown")).toBe("system");

    vi.stubGlobal("navigator", { language: "zh-CN", languages: ["zh-CN"] });
    expect(resolveEffectiveLocale("system")).toBe("zh-CN");
    vi.stubGlobal("navigator", { language: "en-US", languages: ["en-US"] });
    expect(resolveEffectiveLocale("system")).toBe("en-US");

    expect(getEffectiveLocale()).toBe("zh-CN");
    expect(t("updater.window.title")).toBe("Berth 软件更新");

    applyLocalePref("en-US");
    expect(getLocalePref()).toBe("en-US");
    expect(getEffectiveLocale()).toBe("en-US");
    expect(document.documentElement.lang).toBe("en-US");
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en-US");
    expect(t("updater.window.title")).toBe("Berth Software Update");

    applyLocalePref("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(t("updater.window.title")).toBe("Berth 软件更新");
  });

  it("triggers reactive React re-renders via useI18n without a context provider", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    function Probe() {
      const { locale, t: translate } = useI18n();
      return createElement(
        "div",
        null,
        createElement("span", { "data-testid": "loc" }, locale),
        createElement("span", { "data-testid": "txt" }, translate("updater.action.downloadVerify")),
      );
    }

    try {
      await act(async () => {
        root.render(createElement(Probe));
      });
      expect(host.querySelector('[data-testid="loc"]')?.textContent).toBe("zh-CN");
      expect(host.querySelector('[data-testid="txt"]')?.textContent).toBe("下载并校验");

      await act(async () => {
        applyLocalePref("en-US");
      });
      expect(host.querySelector('[data-testid="loc"]')?.textContent).toBe("en-US");
      expect(host.querySelector('[data-testid="txt"]')?.textContent).toBe("Download & Verify");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
