import { useEffect, type ReactNode } from "react";
import { berthApi, onDesktopEvent } from "../../api/client";
import type { Appearance } from "../../api/types";
import { applyLocalePref, LOCALE_STORAGE_KEY, normalizeLocalePref, syncLocaleFromStorage } from "../../i18n";
import type { ThemeMode } from "./workspace";
import { applyRenderModeSetting, fromBackendRenderTier, setBackendEffectiveRenderMode, useRenderMode } from "../tokens";

const THEME_STORAGE_KEY = "berth.theme.mode";
const APPEARANCE_CACHE_KEY = "berth.cache.v2.appearance";

type AppearanceLike = Partial<Appearance> & {
  accent_hex?: string;
  ui_scale?: number;
};

function readThemeMode(raw?: string | null): ThemeMode {
  const value = raw !== undefined ? raw : typeof localStorage !== "undefined" ? localStorage.getItem(THEME_STORAGE_KEY) : null;
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

function resolveEffectiveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function applyEffectiveTheme(effective: "light" | "dark"): void {
  const root = document.documentElement;
  const previous = root.getAttribute("data-theme");
  if (previous && previous !== effective) {
    root.setAttribute("data-theme-switching", "");
    root.setAttribute("data-theme", effective);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          root.removeAttribute("data-theme-switching");
        });
      });
    } else {
      root.removeAttribute("data-theme-switching");
    }
    return;
  }
  root.setAttribute("data-theme", effective);
}

function computeAccentContrast(hex: string): string {
  const channels = [1, 3, 5].map((offset) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  return luminance > 0.179 ? "#000" : "#fff";
}

function unwrapAppearance(raw: unknown): AppearanceLike | null {
  let candidate: unknown = raw;
  if (typeof candidate === "string") {
    if (!candidate.trim()) return null;
    try {
      const parsed: unknown = JSON.parse(candidate);
      candidate = parsed;
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object") return null;
  const record = candidate as Record<string, unknown>;
  if (record.value && typeof record.value === "object") return record.value as AppearanceLike;
  if (record.d && typeof record.d === "object") return record.d as AppearanceLike;
  return record as AppearanceLike;
}

function applyAppearanceToDocument(ap: AppearanceLike | null): void {
  const root = document.documentElement;
  const style = root.style;
  const accent = typeof ap?.accent === "string" ? ap.accent : typeof ap?.accent_hex === "string" ? ap.accent_hex : "";
  if (/^#[0-9a-fA-F]{6}$/.test(accent)) {
    style.setProperty("--user-accent", accent);
    style.setProperty("--user-accent-contrast", computeAccentContrast(accent));
  } else {
    style.removeProperty("--user-accent");
    style.removeProperty("--user-accent-contrast");
  }

  const scale =
    typeof ap?.ui_scale === "number" && ap.ui_scale > 0
      ? ap.ui_scale
      : typeof ap?.text_size === "number" && ap.text_size > 0
        ? ap.text_size / 100
        : 0;
  if (scale > 0) {
    style.setProperty("--ui-type-scale", String(scale));
  } else {
    style.removeProperty("--ui-type-scale");
  }

  if (ap?.compact_rows) {
    root.setAttribute("data-compact-rows", "true");
  } else {
    root.removeAttribute("data-compact-rows");
  }

  if (typeof ap?.locale === "string" && ap.locale.trim()) {
    applyLocalePref(normalizeLocalePref(ap.locale), { persist: true });
  }
  if (typeof ap?.render_tier === "string") {
    const mapped = fromBackendRenderTier(ap.render_tier);
    if (mapped) applyRenderModeSetting(mapped);
  }
  if (ap?.effective_render_tier === "low" || ap?.effective_render_tier === "high") {
    setBackendEffectiveRenderMode(ap.effective_render_tier === "low" ? "low" : "standard");
  }
}

export function WindowThemeSync({ isPrimary = false, children }: { isPrimary?: boolean; children?: ReactNode }) {
  useRenderMode();
  useEffect(() => {
    let active = true;

    const syncThemeFromStorage = (rawMode?: string | null) => {
      const effective = resolveEffectiveTheme(readThemeMode(rawMode));
      applyEffectiveTheme(effective);
      if (isPrimary && typeof berthApi?.setWindowTheme === "function") {
        void berthApi.setWindowTheme(effective).catch(() => undefined);
      }
    };

    const syncAppearanceFromStorage = (rawAppearance?: string | null) => {
      const raw =
        rawAppearance !== undefined
          ? rawAppearance
          : typeof localStorage !== "undefined"
            ? localStorage.getItem(APPEARANCE_CACHE_KEY)
            : null;
      if (raw !== null) {
        applyAppearanceToDocument(unwrapAppearance(raw));
      }
    };

    syncThemeFromStorage();
    syncAppearanceFromStorage();
    if (typeof localStorage !== "undefined" && localStorage.getItem(LOCALE_STORAGE_KEY) !== null) {
      syncLocaleFromStorage();
    }

    if (!isPrimary && typeof berthApi?.getAppearance === "function") {
      void berthApi
        .getAppearance()
        .then((prefs) => {
          if (active && prefs) {
            applyAppearanceToDocument(prefs);
          }
        })
        .catch(() => undefined);
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === THEME_STORAGE_KEY) {
        syncThemeFromStorage(event.key === THEME_STORAGE_KEY ? event.newValue : undefined);
      }
      if (event.key === null || event.key === LOCALE_STORAGE_KEY) {
        syncLocaleFromStorage(event.key === LOCALE_STORAGE_KEY ? event.newValue : null);
      }
      if (event.key === null || event.key === APPEARANCE_CACHE_KEY) {
        if (event.key === APPEARANCE_CACHE_KEY && event.newValue === null) {
          applyAppearanceToDocument(null);
        } else {
          syncAppearanceFromStorage(event.key === APPEARANCE_CACHE_KEY ? event.newValue : undefined);
        }
      }
    };
    window.addEventListener("storage", onStorage);

    const mql = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const onMediaChange = () => syncThemeFromStorage();
    mql?.addEventListener?.("change", onMediaChange);

    const offs: Array<() => void> = [];
    if (typeof onDesktopEvent === "function") {
      offs.push(
        onDesktopEvent<unknown>("theme:changed", (payload) => {
          const rawTheme =
            typeof payload === "string"
              ? payload
              : payload && typeof payload === "object" && "theme" in payload
                ? (payload as { theme?: unknown }).theme
                : undefined;
          if (rawTheme === "light" || rawTheme === "dark") {
            applyEffectiveTheme(rawTheme);
          } else if (rawTheme === "system") {
            applyEffectiveTheme(resolveEffectiveTheme("system"));
          } else {
            applyEffectiveTheme(resolveEffectiveTheme(readThemeMode()));
          }
        }),
      );
      offs.push(
        onDesktopEvent<unknown>("appearance:changed", (payload) => {
          applyAppearanceToDocument(unwrapAppearance(payload));
        }),
      );
      offs.push(
        onDesktopEvent<unknown>("locale:changed", (payload) => {
          if (typeof payload === "string") {
            applyLocalePref(normalizeLocalePref(payload), { persist: true });
          } else if (payload && typeof payload === "object") {
            const rec = payload as { pref?: unknown; effective?: unknown };
            const pref = typeof rec.pref === "string" ? normalizeLocalePref(rec.pref) : "system";
            const forceEffective =
              rec.effective === "zh-CN" || rec.effective === "en-US" ? rec.effective : undefined;
            applyLocalePref(pref, { persist: true, forceEffective });
          }
        }),
      );
      offs.push(
        onDesktopEvent<{ render_tier?: string; effective?: string }>("appearance:render_tier", (payload) => {
          const mapped = fromBackendRenderTier(payload?.render_tier);
          if (mapped) applyRenderModeSetting(mapped);
          if (payload?.effective === "low" || payload?.effective === "high") {
            setBackendEffectiveRenderMode(payload.effective === "low" ? "low" : "standard");
          }
        }),
      );
    }

    return () => {
      active = false;
      window.removeEventListener("storage", onStorage);
      mql?.removeEventListener?.("change", onMediaChange);
      for (const off of offs) off();
    };
  }, [isPrimary]);

  return children ?? null;
}
