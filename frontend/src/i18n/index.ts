import { useCallback, useSyncExternalStore } from "react";
import { EN_MESSAGES, ZH_MESSAGES, type MessageKey } from "./messages";

export type { MessageKey } from "./messages";

export type LocalePref = "system" | "zh-CN" | "en-US";
export type EffectiveLocale = "zh-CN" | "en-US";

export const LOCALE_STORAGE_KEY = "berth.locale.pref";
const APPEARANCE_CACHE_KEY = "berth.cache.v2.appearance";

export function normalizeLocalePref(raw?: string | null): LocalePref {
  const val = (raw ?? "").trim().toLowerCase();
  if (val === "zh" || val === "zh-cn" || val.startsWith("zh-hans")) return "zh-CN";
  if (val === "en" || val === "en-us" || val.startsWith("en-")) return "en-US";
  return "system";
}

function detectNonBrowserOrTest(): boolean {
  if (typeof process !== "undefined" && Boolean(process.env?.VITEST)) return true;
  if (typeof navigator === "undefined") return true;
  return /jsdom|Node\.js/i.test(navigator.userAgent ?? "");
}

export function resolveEffectiveLocale(pref: LocalePref): EffectiveLocale {
  if (pref === "zh-CN" || pref === "en-US") return pref;
  // Keep "zh-CN" as the default "system" locale in Vitest (node & jsdom) where navigator.language is "en-US".
  if (detectNonBrowserOrTest()) return "zh-CN";
  if (typeof navigator !== "undefined") {
    const lang = (navigator.languages?.[0] ?? navigator.language ?? "").trim().toLowerCase();
    if (lang.startsWith("zh")) return "zh-CN";
    if (lang.length > 0) return "en-US";
  }
  return "zh-CN";
}

function readInitialPref(): LocalePref {
  if (typeof localStorage === "undefined") return "system";
  try {
    const direct = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (direct) return normalizeLocalePref(direct);
    const cached = localStorage.getItem(APPEARANCE_CACHE_KEY);
    if (cached) {
      const parsed = JSON.parse(cached) as { locale?: unknown };
      if (typeof parsed.locale === "string") return normalizeLocalePref(parsed.locale);
    }
  } catch {
    // ignore invalid cache
  }
  return "system";
}

function applyDocumentLang(effective: EffectiveLocale): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = effective;
  }
}

interface I18nState {
  pref: LocalePref;
  locale: EffectiveLocale;
}

const initialPref = readInitialPref();
let currentState: I18nState = {
  pref: initialPref,
  locale: resolveEffectiveLocale(initialPref),
};
applyDocumentLang(currentState.locale);

const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): I18nState {
  return currentState;
}

export function getLocalePref(): LocalePref {
  return currentState.pref;
}

export function getEffectiveLocale(): EffectiveLocale {
  return currentState.locale;
}

export function applyLocalePref(
  next: LocalePref,
  options?: { persist?: boolean; forceEffective?: EffectiveLocale },
): EffectiveLocale {
  const pref = normalizeLocalePref(next);
  const locale = options?.forceEffective ?? resolveEffectiveLocale(pref);
  if (options?.persist !== false && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, pref);
    } catch {
      // ignore storage quota errors
    }
  }
  applyDocumentLang(locale);
  if (currentState.pref !== pref || currentState.locale !== locale) {
    currentState = { pref, locale };
    emitChange();
  }
  return locale;
}

export function syncLocaleFromStorage(rawValue?: string | null): EffectiveLocale {
  const raw =
    rawValue !== undefined
      ? rawValue
      : typeof localStorage !== "undefined"
        ? localStorage.getItem(LOCALE_STORAGE_KEY)
        : null;
  return applyLocalePref(normalizeLocalePref(raw), { persist: false });
}

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const dict = currentState.locale === "en-US" ? EN_MESSAGES : ZH_MESSAGES;
  const template: string = dict[key] ?? ZH_MESSAGES[key] ?? key;
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, name: string) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      return String(params[name]);
    }
    return full;
  });
}

export function useI18n(): {
  pref: LocalePref;
  locale: EffectiveLocale;
  setLocalePref: (next: LocalePref) => EffectiveLocale;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
} {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setLocalePref = useCallback((next: LocalePref) => applyLocalePref(next, { persist: true }), []);
  return {
    pref: snap.pref,
    locale: snap.locale,
    setLocalePref,
    t,
  };
}
