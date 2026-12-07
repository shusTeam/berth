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
  details?: string[];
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
  const detailsKey = options?.details?.filter(Boolean).join("\n") ?? "";
  const detailLines = detailsKey ? detailsKey.split("\n") : [];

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
    const vh = window.innerHeight || 800;

    if (placement === "right") {
      const topY = Math.max(47, Math.min(vh - 47, Math.round(rect.top + rect.height / 2)));
      setStyle({
        top: `${topY}px`,
        left: `${Math.round(rect.right + 9)}px`,
        transform: "translateY(-50%)",
      });
      return;
    }

    const minTopSpace = detailLines.length > 0 ? 135 : 85;
    const placeBelow =
      placement === "bottom" || (placement !== "top" && rect.top < minTopSpace);
    const nearRight = vw - rect.right < 165;
    const nearLeft = rect.left < 115;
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
  }, [showTip, label, shortcut, placement, detailsKey, detailLines.length]);

  const rawLines = (label ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
  const titleLine = rawLines[0] ?? "";
  const extraLines = [...rawLines.slice(1), ...detailLines];
  const isMultiline = extraLines.length > 0;

  const node: ReactNode =
    showTip && style && typeof document !== "undefined"
      ? createPortal(
          <span
            className="ui-tooltip"
            data-multiline={isMultiline ? "true" : undefined}
            role="tooltip"
            style={style}
          >
            {isMultiline ? (
              <>
                <span className="ui-tooltip-head">
                  <span className="ui-tooltip-label">{titleLine}</span>
                  {shortcut ? <kbd className="ui-tooltip-kbd">{shortcut}</kbd> : null}
                </span>
                {extraLines.map((line, i) => (
                  <span key={`${i}:${line}`} className="ui-tooltip-detail">
                    {line}
                  </span>
                ))}
              </>
            ) : (
              <>
                <span className="ui-tooltip-label">{titleLine}</span>
                {shortcut ? <kbd className="ui-tooltip-kbd">{shortcut}</kbd> : null}
              </>
            )}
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
  details,
  shortcut,
  placement,
  suppressed = false,
  className,
  children,
}: {
  label?: string;
  details?: string[];
  shortcut?: string;
  placement?: TooltipOptions["placement"];
  suppressed?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const tip = useTooltip<HTMLSpanElement>(label, suppressed || !label, { shortcut, placement, details });
  if (!label || suppressed) {
    return <>{children}</>;
  }
  return (
    <span ref={tip.ref} className={["ui-tooltip-anchor", className].filter(Boolean).join(" ")} {...tip.bind}>
      {children}
      {tip.node}
    </span>
  );
}
