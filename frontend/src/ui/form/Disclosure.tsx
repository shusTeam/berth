import { useEffect, useRef, useState, type ReactNode } from "react";
import { Collapsible } from "@base-ui/react/collapsible";
import { MorphIcon } from "../buttons";
import { holdElementSteady } from "./holdElementSteady";

/** 折叠区：次要内容默认收起；支持平滑高度过渡、减少动态效果适配与点击视口锚定。 */
export function Disclosure({ title, meta, open: controlledOpen, defaultOpen = false, storageKey, onOpenChange, children }: {
  title: string;
  meta?: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  storageKey?: string;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(() => {
    if (storageKey && typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(`berth.fold.${storageKey}`);
      if (saved === "1") return true;
      if (saved === "0") return false;
    }
    return defaultOpen;
  });
  const open = controlledOpen ?? uncontrolledOpen;
  const [mounted, setMounted] = useState(open);
  const [hovered, setHovered] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  const handleToggle = (next: boolean) => {
    holdElementSteady(rootRef.current, () => {
      if (next) setMounted(true);
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next);
        if (storageKey && typeof localStorage !== "undefined") {
          localStorage.setItem(`berth.fold.${storageKey}`, next ? "1" : "0");
        }
      }
      onOpenChange?.(next);
    });
  };

  return (
    <Collapsible.Root ref={rootRef} className="ui-disclosure" open={open} onOpenChange={handleToggle}>
      <Collapsible.Trigger
        className="ui-disclosure-trigger ui-focus"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        <MorphIcon name={open ? "chevron-down" : "chevron-right"} hovered={hovered} />
        <span className="ui-disclosure-title">{title}</span>
        {meta ? <span className="ui-disclosure-meta">{meta}</span> : null}
      </Collapsible.Trigger>
      <div className="ui-collapse-grid" data-open={open ? "true" : "false"} aria-hidden={!open}>
        <div className="ui-collapse-grid-inner">
          {mounted ? <div className="ui-disclosure-panel">{children}</div> : null}
        </div>
      </div>
    </Collapsible.Root>
  );
}
