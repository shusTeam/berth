import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MOTION_MS } from "../tokens";
import { moveWithin } from "../form";
import { MorphIcon, type IconName, Pressable } from "../buttons";
import { isLowRender } from "../tokens";
import { useDialogFocus } from "./useDialogFocus";
import { prefersReducedMotion } from "./usePresence";

export interface MenuAnchorPoint {
  left: number;
  top: number;
  bottom: number;
}

export interface AnchoredMenuItem {
  label: string;
  /** 左侧 15px MorphIcon；选中态优先显示勾选。 */
  icon?: IconName;
  shortcut?: string;
  /** 右侧计数或补充说明。 */
  count?: number | string;
  /** 传入即按单选菜单项渲染（menuitemradio），true 为当前选中。 */
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  action: () => void;
}

export function menuAnchor(event: MouseEvent<HTMLElement>): MenuAnchorPoint {
  const bounds = event.currentTarget.getBoundingClientRect();
  if (event.type === "contextmenu" && (event.clientX || event.clientY)) {
    return { left: event.clientX, top: event.clientY, bottom: event.clientY };
  }
  return { left: bounds.left, top: bounds.top, bottom: bounds.bottom + 3 };
}

export function AnchoredMenu({
  anchor,
  onClose,
  label,
  heading,
  items,
}: {
  anchor: MenuAnchorPoint;
  onClose: () => void;
  label: string;
  /** 菜单头，例如「已选 2 台主机」。 */
  heading?: ReactNode;
  items: AnchoredMenuItem[];
}) {
  const [leaving, setLeaving] = useState(false);
  const exitTimer = useRef(0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // 所有关闭路径（Esc、点外部、滚动、失焦、选中）都先播退场动画，结束后再通知父级卸载；低功耗档直接关闭。
  const requestClose = useCallback(() => {
    if (exitTimer.current) return;
    if (prefersReducedMotion() || isLowRender()) {
      closeRef.current();
      return;
    }
    setLeaving(true);
    exitTimer.current = window.setTimeout(() => closeRef.current(), MOTION_MS.exit);
  }, []);
  useEffect(
    () => () => {
      if (exitTimer.current) window.clearTimeout(exitTimer.current);
    },
    [],
  );
  const ref = useDialogFocus(true, requestClose);
  const [position, setPosition] = useState({ left: anchor.left, top: anchor.bottom });

  useLayoutEffect(() => {
    const bounds = ref.current?.getBoundingClientRect();
    if (bounds) {
      setPosition({
        left: Math.max(7, Math.min(anchor.left, window.innerWidth - bounds.width - 7)),
        top: Math.max(
          7,
          anchor.bottom + bounds.height <= window.innerHeight - 7
            ? anchor.bottom
            : anchor.top - bounds.height - 3,
        ),
      });
    }
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !ref.current?.contains(event.target)) {
        requestClose();
      }
    };
    const onBlur = () => requestClose();
    // 捕获阶段监听任意滚动容器；菜单自身滚动不关闭。
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return;
      requestClose();
    };
    document.addEventListener("pointerdown", dismiss);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onBlur);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onBlur);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [anchor, ref, requestClose]);

  const hasLeading = items.some((item) => item.icon || item.checked !== undefined);

  return createPortal(
    <div
      ref={(node) => {
        ref.current = node;
      }}
      tabIndex={-1}
      role="menu"
      aria-label={label}
      className="ui-menu"
      data-stage={leaving ? "exit" : "enter"}
      style={position}
      onKeyDown={(event) => moveWithin(event, "button:not(:disabled)")}
      onContextMenu={(event) => event.preventDefault()}
    >
      {heading ? <div className="ui-menu-heading">{heading}</div> : null}
      {items.map((item) => (
        <Fragment key={item.label}>
          {item.dividerBefore ? <div className="ui-menu-separator" aria-hidden="true" /> : null}
          <Pressable
            role={item.checked === undefined ? "menuitem" : "menuitemradio"}
            aria-checked={item.checked}
            data-active={item.checked ? "true" : undefined}
            disabled={item.disabled}
            data-danger={item.danger ? "true" : undefined}
            className="ui-menu-item"
            onClick={(event) => {
              event.stopPropagation();
              if (item.disabled) return;
              requestClose();
              item.action();
            }}
          >
            {hasLeading ? (
              <span className="ui-menu-item-icon" aria-hidden="true">
                {item.checked ? <MorphIcon name="check" /> : item.icon ? <MorphIcon name={item.icon} /> : null}
              </span>
            ) : null}
            <span className="ui-menu-item-label">{item.label}</span>
            {item.count !== undefined && item.count !== "" ? (
              <span className="ui-menu-item-count tabular-nums">{item.count}</span>
            ) : null}
            {item.shortcut ? <kbd className="ui-menu-item-shortcut">{item.shortcut}</kbd> : null}
          </Pressable>
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
