import { useEffect, useState } from "react";
import { MOTION_MS } from "../tokens";
import { isLowRender } from "../tokens";

export function prefersReducedMotion(): boolean {
  if (isLowRender()) return true;
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

/** 保持浮层在退场过渡期间挂载，退场动画结束后再卸载 DOM，彻底消除瞬时消失硬切。默认时长取 MOTION_MS.exit（对应 --motion-exit）。 */
export function usePresence(open: boolean, exitMs: number = MOTION_MS.exit): { mounted: boolean; stage: "enter" | "exit" } {
  const [mounted, setMounted] = useState(open);
  const [stage, setStage] = useState<"enter" | "exit">(open ? "enter" : "exit");

  useEffect(() => {
    if (open) {
      setMounted(true);
      setStage("enter");
      return undefined;
    }
    if (!mounted) return undefined;
    if (prefersReducedMotion()) {
      setMounted(false);
      return undefined;
    }
    setStage("exit");
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs, mounted]);

  return { mounted: open || mounted, stage: open ? "enter" : stage };
}
