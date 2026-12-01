import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

const TOOLTIP_HOVER_DELAY_MS = 320;

export interface TooltipOptions {
  shortcut?: string;
  placement?: "auto" | "bottom" | "top" | "right";
}

/**
 * 公共悬浮胶囊提示：挂到 document.body，永不被卡片或顶栏 overflow 裁切。
 * 支持「亮色主说明 + 暗灰快捷键/副提示」双色胶囊排布；鼠标悬停 320ms 展示，点击瞬间收起防残影。
 */
export function useTooltip<E extends HTMLElement>(
  label: string | undefined,
  suppressed = false,
  options?: TooltipOptions,
) {
  const ref = useRef<E>(null);
  const [hovered, setHovered] = useState(false);
  const [hoverArmed, setHoverArmed] = useState(false);
  const [focused, setFocused] = useState(false);
  const [style, setStyle] = useState<CSSProperties | null>(null);
  const hoverTimer = useRef(0);
  const shortcut = options?.shortcut;
  const placement = options?.placement ?? "auto";

  useEffect(() => {
    if (!hovered || suppressed || !label) {
      if (hoverTimer.current) {
        window.clearTimeout(hoverTimer.current);
        hoverTimer.current = 0;
      }
      setHoverArmed(false);
      return;
    }
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = 0;
      setHoverArmed(true);
    }, TOOLTIP_HOVER_DELAY_MS);
    return () => {
      if (hoverTimer.current) {
        window.clearTimeout(hoverTimer.current);
        hoverTimer.current = 0;
      }
    };
  }, [hovered, suppressed, label]);

  const engaged = hovered || focused;
  const showTip = Boolean(label) && !suppressed && (hoverArmed || focused);

  useLayoutEffect(() => {
    if (!showTip || !ref.current || typeof document === "undefined") {
      setStyle(null);
      return;
    }
    const rect = ref.current.getBoundingClientRect();
    const vw = window.innerWidth || 1200;

    if (placement === "right") {
      setStyle({
        top: `${Math.round(rect.top + rect.height / 2)}px`,
        left: `${Math.round(rect.right + 9)}px`,
        transform: "translateY(-50%)",
      });
      return;
    }

    const placeBelow =
      placement === "bottom" || (placement !== "top" && rect.top < 85);
    const nearRight = vw - rect.right < 145;
    const nearLeft = rect.left < 95;
    const next: CSSProperties = placeBelow
      ? { top: `${Math.round(rect.bottom + 7)}px` }
      : { top: `${Math.round(rect.top - 7)}px`, transform: "translateY(-100%)" };

    if (nearRight) {
      next.right = `${Math.max(9, Math.round(vw - rect.right))}px`;
    } else if (nearLeft) {
      next.left = `${Math.max(9, Math.round(rect.left))}px`;
    } else {
      next.left = `${Math.round(rect.left + rect.width / 2)}px`;
      next.transform = placeBelow ? "translateX(-50%)" : "translate(-50%, -100%)";
    }
    setStyle(next);
  }, [showTip, label, shortcut, placement]);

  const node: ReactNode =
    showTip && style && typeof document !== "undefined"
      ? createPortal(
          <span className="icon-tooltip" role="tooltip" style={style}>
            <span className="icon-tooltip-label">{label}</span>
            {shortcut ? <kbd className="icon-tooltip-kbd">{shortcut}</kbd> : null}
          </span>,
          document.body,
        )
      : null;

  return {
    ref,
    engaged,
    showTip,
    node,
    bind: {
      onMouseEnter: () => setHovered(true),
      onMouseLeave: () => {
        setHovered(false);
        setHoverArmed(false);
      },
      onPointerDown: () => {
        setHovered(false);
        setHoverArmed(false);
      },
      onFocus: (event: FocusEvent<E>) => setFocused(event.currentTarget.matches(":focus-visible")),
      onBlur: () => setFocused(false),
    },
  };
}

/**
 * 声明式悬浮提示包裹器：用于被省略号截断的路径/分支名、状态标签或安全禁用说明，取代原生 HTML title。
 */
export function Tooltip({
  label,
  shortcut,
  placement,
  suppressed = false,
  className,
  children,
}: {
  label?: string;
  shortcut?: string;
  placement?: TooltipOptions["placement"];
  suppressed?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const tip = useTooltip<HTMLSpanElement>(label, suppressed || !label, { shortcut, placement });
  if (!label || suppressed) {
    return <>{children}</>;
  }
  return (
    <span ref={tip.ref} className={["tooltip-anchor", className].filter(Boolean).join(" ")} {...tip.bind}>
      {children}
      {tip.node}
    </span>
  );
}
