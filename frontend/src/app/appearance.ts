import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../api/client";
import type { Appearance } from "../api/types";
import { applyLocalePref, normalizeLocalePref, useI18n, type LocalePref } from "../i18n";

import { useFeedback } from "../state/feedback";
import { appearanceDefaults } from "../features/appearance/AppearanceControls";
import { applyRenderModeSetting, fromBackendRenderTier, setBackendEffectiveRenderMode } from "../ui/tokens";
import type { ThemeMode } from "../ui/shell";

const THEME_STORAGE_KEY = "berth.theme.mode";
const APPEARANCE_CACHE_KEY = "berth.cache.v2.appearance";

export function readAppearanceCache(): Appearance | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(APPEARANCE_CACHE_KEY);
    return raw ? { ...appearanceDefaults, ...(JSON.parse(raw) as Partial<Appearance>) } : null;
  } catch {
    return null;
  }
}

export function writeAppearanceCache(prefs: Appearance): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...prefs, wallpaper: "" }));
  } catch {
    // ignore
  }
}

export function resolveEffectiveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

/**
 * 外观与主题解析 hook：外观缓存水合、保存队列与失败回滚、壁纸上传、
 * 明暗主题应用到根元素并同步原生标题栏。行为与原 App.tsx 内联实现一致。
 */
export function useAppearance() {
  const feedbackStore = useFeedback();
  const { pref: localePref, setLocalePref, t } = useI18n();
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
  });

  const cachedAppearance = useMemo(() => readAppearanceCache(), []);
  const [appearance, setAppearance] = useState<Appearance>(() => cachedAppearance ?? appearanceDefaults);
  const appearanceRef = useRef(appearance);
  const savedAppearance = useRef(appearance);
  const [appearanceError, setAppearanceError] = useState<StructuredUIError | null>(null);
  const appearanceSaves = useRef(Promise.resolve());
  const localeSaves = useRef(Promise.resolve());
  const visualSaveSeq = useRef(0);
  const localeSaveSeq = useRef(0);
  const latestLocaleRef = useRef<LocalePref>(localePref);
  const savedLocaleRef = useRef<LocalePref>(localePref);
  const dirtyAppearanceRef = useRef(false);
  const dirtyLocaleRef = useRef(false);

  useEffect(() => {
    let active = true;
    berthApi
      .getAppearance()
      .then((prefs) => {
        if (!active) return;
        const resolvedLocale = prefs.locale ? normalizeLocalePref(prefs.locale) : savedLocaleRef.current;
        if (!dirtyLocaleRef.current) {
          savedLocaleRef.current = resolvedLocale;
          latestLocaleRef.current = resolvedLocale;
          if (prefs.locale) {
            applyLocalePref(resolvedLocale, { persist: true });
          }
        }
        if (!dirtyAppearanceRef.current) {
          const merged = dirtyLocaleRef.current
            ? { ...prefs, locale: latestLocaleRef.current }
            : prefs;
          appearanceRef.current = merged;
          savedAppearance.current = { ...merged, locale: savedLocaleRef.current };
          setAppearance(merged);
          writeAppearanceCache(merged);
          const mappedRender = fromBackendRenderTier(merged.render_tier);
          if (mappedRender) applyRenderModeSetting(mappedRender);
          if (merged.effective_render_tier === "low" || merged.effective_render_tier === "high") {
            setBackendEffectiveRenderMode(merged.effective_render_tier === "low" ? "low" : "standard");
          }
        }
      })
      .catch(() => undefined);
    const stopRenderTier = onDesktopEvent<{ render_tier?: string; effective?: string }>(
      "appearance:render_tier",
      (ev) => {
        const mapped = fromBackendRenderTier(ev?.render_tier);
        if (mapped) {
          applyRenderModeSetting(mapped);
          const nextTier: Appearance["render_tier"] =
            ev?.render_tier === "low" || ev?.render_tier === "high" || ev?.render_tier === "auto"
              ? ev.render_tier
              : "";
          const updated: Appearance = { ...appearanceRef.current, render_tier: nextTier };
          appearanceRef.current = updated;
          setAppearance(updated);
          writeAppearanceCache(updated);
        }
        if (ev?.effective === "low" || ev?.effective === "high") {
          setBackendEffectiveRenderMode(ev.effective === "low" ? "low" : "standard");
        }
      },
    );
    return () => {
      active = false;
      stopRenderTier();
    };
  }, []);

  const changeLocale = useCallback(
    (next: LocalePref) => {
      dirtyLocaleRef.current = true;
      latestLocaleRef.current = next;
      const seq = ++localeSaveSeq.current;
      setLocalePref(next);
      const updated = { ...appearanceRef.current, locale: next };
      appearanceRef.current = updated;
      setAppearance(updated);
      writeAppearanceCache(updated);
      if (typeof berthApi.setLocale === "function") {
        localeSaves.current = localeSaves.current
          .then(async () => {
            const target = latestLocaleRef.current;
            await berthApi.setLocale(target);
            savedLocaleRef.current = target;
            savedAppearance.current = { ...savedAppearance.current, locale: target };
          })
          .catch((cause) => {
            if (seq === localeSaveSeq.current) {
              const fallback = savedLocaleRef.current;
              latestLocaleRef.current = fallback;
              setLocalePref(fallback);
              const restored = { ...appearanceRef.current, locale: fallback };
              appearanceRef.current = restored;
              setAppearance(restored);
              writeAppearanceCache(restored);
            }
            feedbackStore.setError(classifyError(cause as Error));
          });
      } else {
        savedLocaleRef.current = next;
        savedAppearance.current = { ...savedAppearance.current, locale: next };
      }
    },
    [feedbackStore, setLocalePref],
  );

  const changeAppearance = useCallback(
    (patch: Partial<Appearance>, persist = true) => {
      if (persist && patch.locale !== undefined) {
        const nextLocale = normalizeLocalePref(patch.locale);
        const visualPatch: Partial<Appearance> = { ...patch };
        delete visualPatch.locale;
        changeLocale(nextLocale);
        if (Object.keys(visualPatch).length === 0) return;
        patch = visualPatch;
      }

      const next = { ...appearanceRef.current, ...patch };
      appearanceRef.current = next;
      setAppearance(next);
      writeAppearanceCache(next);
      if (!persist) return;

      dirtyAppearanceRef.current = true;
      const seq = ++visualSaveSeq.current;
      appearanceSaves.current = appearanceSaves.current
        .then(async () => {
          // Read latest visual fields at send time and omit locale/render_tier so queued visual saves never overwrite newer SetLocale/SetWindowRenderTier calls.
          const payload: Appearance = { ...appearanceRef.current, wallpaper: "" };
          delete payload.locale;
          delete payload.render_tier;
          await berthApi.saveAppearance(payload);
          savedAppearance.current = {
            ...payload,
            locale: savedLocaleRef.current,
            wallpaper: appearanceRef.current.wallpaper,
          };
          setAppearanceError(null);
        })
        .catch((cause: Error) => {
          if (seq === visualSaveSeq.current) {
            const restored: Appearance = {
              ...savedAppearance.current,
              locale: appearanceRef.current.locale,
              wallpaper: appearanceRef.current.wallpaper,
            };
            appearanceRef.current = restored;
            setAppearance(restored);
            writeAppearanceCache(restored);
          }
          const err = classifyError(cause);
          err.message = t("settings.app.appearanceSaveFailed", { message: err.message });
          setAppearanceError(err);
        });
    },
    [changeLocale, t],
  );

  const changeWallpaper = useCallback(
    async (file: File | null) => {
      try {
        if (file && file.size > 16 * 1024 * 1024) throw new Error(t("settings.app.wallpaperTooLarge"));
        const encoded = file
          ? await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
              reader.onerror = () => reject(new Error(t("settings.app.wallpaperReadFailed")));
              reader.readAsDataURL(file);
            })
          : "";
        const wallpaper = await berthApi.setWallpaper(encoded);
        changeAppearance({ wallpaper }, false);
        setAppearanceError(null);
        feedbackStore.showToast(wallpaper ? t("settings.app.wallpaperUpdated") : t("settings.app.wallpaperRemoved"));
      } catch (cause) {
        setAppearanceError(classifyError(cause as Error));
      }
    },
    [changeAppearance, feedbackStore, t],
  );

  useEffect(() => {
    const root = document.documentElement;
    const style = root.style;
    if (appearance.accent) {
      style.setProperty("--user-accent", appearance.accent);
      const channels = [1, 3, 5].map((offset) => {
        const value = parseInt(appearance.accent.slice(offset, offset + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      style.setProperty("--user-accent-contrast", luminance > 0.179 ? "#000" : "#fff");
    } else {
      style.removeProperty("--user-accent");
      style.removeProperty("--user-accent-contrast");
    }
    style.setProperty("--ui-type-scale", String(appearance.text_size / 100));
    if (appearance.compact_rows) {
      root.setAttribute("data-compact-rows", "true");
    } else {
      root.removeAttribute("data-compact-rows");
    }
  }, [appearance.accent, appearance.text_size, appearance.compact_rows]);

  useEffect(() => {
    const apply = () => {
      const root = document.documentElement;
      const effective = resolveEffectiveTheme(themeMode);
      root.setAttribute("data-theme-switching", "");
      root.setAttribute("data-theme", effective);
      void berthApi.setWindowTheme(effective).catch(() => undefined);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          root.removeAttribute("data-theme-switching");
        });
      });
    };
    apply();
    localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    if (themeMode === "system" && typeof window.matchMedia === "function") {
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      mql.addEventListener("change", apply);
      return () => mql.removeEventListener("change", apply);
    }
    return undefined;
  }, [themeMode]);

  return {
    appearance,
    appearanceRef,
    appearanceError,
    setAppearanceError,
    changeAppearance,
    changeWallpaper,
    themeMode,
    setThemeMode,
    localePref,
    changeLocale,
  };
}
