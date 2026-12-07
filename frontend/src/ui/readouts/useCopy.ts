import { useCallback, useEffect, useRef, useState } from "react";
import { berthApi } from "../../api/client";
import { t } from "../../i18n";
import { FEEDBACK_MS } from "../tokens";

export function getCopyFailedText(): string {
  return t("common.copyFailed");
}

/** 复制到剪贴板的唯一实现：先走后端系统剪贴板，失败再退回浏览器剪贴板；两条都失败返回 false。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await berthApi.copyToClipboard(text);
    return true;
  } catch {
    // 后端剪贴板不可用时退回浏览器剪贴板
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** 带「已复制 / 复制失败」短暂状态的复制钩子，供行内复制控件使用。 */
export function useCopy() {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, []);

  const copy = useCallback(async (text: string) => {
    const ok = await copyText(text);
    setState(ok ? "copied" : "failed");
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), ok ? FEEDBACK_MS.copied : FEEDBACK_MS.toast);
    return ok;
  }, []);

  return { copied: state === "copied", failed: state === "failed", copy };
}
