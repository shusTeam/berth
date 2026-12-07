import { useEffect, useState, type ReactNode } from "react";

export type InlineCollapseVariant = "plain" | "sunken";

/** 内联平滑折叠容器：支持普通与 sunken（去圆角、--mat-sunken 底、上下发丝线）两档变体。 */
export function InlineCollapse({
  open,
  variant = "plain",
  children,
}: {
  open: boolean;
  variant?: InlineCollapseVariant;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  return (
    <div
      className="ui-collapse-grid"
      data-open={open ? "true" : "false"}
      data-variant={variant === "sunken" ? "sunken" : undefined}
      aria-hidden={!open}
      inert={!open || undefined}
    >
      <div className="ui-collapse-grid-inner">
        {mounted ? children : null}
      </div>
    </div>
  );
}
