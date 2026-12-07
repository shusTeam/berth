import { useCallback, useEffect, useState } from "react";

/**
 * 低功耗渲染档（ADR 0048）：逐设备存本机 localStorage，多窗口经 storage 事件同步。
 * - auto：使用电池（navigator.getBattery 存在且 charging === false）时落入低功耗，否则标准。
 * - 低功耗在 :root[data-render="low"] 关闭动画、模糊与非必要阴影，图标直接呈现终态，图表关闭动画。
 */
export type RenderModeSetting = "auto" | "standard" | "low";
export type RenderModeEffective = "standard" | "low";
export type BackendRenderTier = "auto" | "high" | "low";

export const RENDER_MODE_STORAGE_KEY = "berth.renderMode";
const RENDER_MODE_CHANGE_EVENT = "berth:render-mode-change";
let backendEffectiveOverride: RenderModeEffective | null = null;

export function toBackendRenderTier(setting: RenderModeSetting): BackendRenderTier {
  if (setting === "standard") return "high";
  return setting;
}

export function fromBackendRenderTier(tier: string | undefined): RenderModeSetting | null {
  if (tier === "high") return "standard";
  if (tier === "low" || tier === "auto") return tier;
  return null;
}

export function setBackendEffectiveRenderMode(eff: RenderModeEffective | null): void {
  backendEffectiveOverride = eff;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(RENDER_MODE_CHANGE_EVENT));
  }
}

export function applyRenderModeSetting(next: RenderModeSetting): void {
  if (next !== "auto") {
    backendEffectiveOverride = null;
  }
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(RENDER_MODE_STORAGE_KEY, next);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(RENDER_MODE_CHANGE_EVENT));
  }
}

type BatteryManagerLike = {
  charging: boolean;
  addEventListener?: (type: "chargingchange", listener: () => void) => void;
  removeEventListener?: (type: "chargingchange", listener: () => void) => void;
};

type NavigatorWithBattery = Navigator & {
  getBattery?: () => Promise<BatteryManagerLike>;
};

export function readRenderModeSetting(): RenderModeSetting {
  if (typeof localStorage === "undefined") return "auto";
  const raw = localStorage.getItem(RENDER_MODE_STORAGE_KEY);
  return raw === "standard" || raw === "low" ? raw : "auto";
}

export function resolveRenderMode(setting: RenderModeSetting, onBattery: boolean): RenderModeEffective {
  if (setting === "low") return "low";
  if (setting === "standard") return "standard";
  return onBattery ? "low" : "standard";
}

/** 供图表与图标同步判断当前是否低功耗档（读 DOM 即时值，非响应式）。 */
export function isLowRender(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.dataset.render === "low";
}

function detectBatterySupport(): boolean {
  return typeof navigator !== "undefined" && typeof (navigator as NavigatorWithBattery).getBattery === "function";
}

export function useRenderMode(): {
  setting: RenderModeSetting;
  effective: RenderModeEffective;
  setSetting: (next: RenderModeSetting) => void;
} {
  const [setting, setSettingState] = useState<RenderModeSetting>(() => readRenderModeSetting());
  const [backendEffective, setBackendEffective] = useState<RenderModeEffective | null>(() => backendEffectiveOverride);
  const [onBattery, setOnBattery] = useState<boolean>(false);

  useEffect(() => {
    if (!detectBatterySupport()) return undefined;
    let active = true;
    let battery: BatteryManagerLike | null = null;
    const syncCharging = () => {
      if (battery) setOnBattery(battery.charging === false);
    };
    void (navigator as NavigatorWithBattery)
      .getBattery?.()
      .then((b) => {
        if (!active) return;
        battery = b;
        syncCharging();
        b.addEventListener?.("chargingchange", syncCharging);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      battery?.removeEventListener?.("chargingchange", syncCharging);
    };
  }, []);

  useEffect(() => {
    const syncSetting = () => {
      setSettingState(readRenderModeSetting());
      setBackendEffective(backendEffectiveOverride);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === RENDER_MODE_STORAGE_KEY) {
        syncSetting();
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(RENDER_MODE_CHANGE_EVENT, syncSetting);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(RENDER_MODE_CHANGE_EVENT, syncSetting);
    };
  }, []);

  const effective =
    setting === "auto" && backendEffective !== null
      ? backendEffective
      : resolveRenderMode(setting, onBattery);

  useEffect(() => {
    document.documentElement.dataset.render = effective;
  }, [effective]);

  const setSetting = useCallback((next: RenderModeSetting) => {
    applyRenderModeSetting(next);
    setSettingState(next);
    if (next !== "auto") {
      setBackendEffective(null);
    }
  }, []);

  return { setting, effective, setSetting };
}
