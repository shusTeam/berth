import { type ReactNode } from "react";
import { MorphIcon } from "./MorphIcon";
import { type IconName } from "./morphIconPaths";
import { Tooltip, useTooltip } from "../overlays";
import { MacSpinner } from "./MacSpinner";

export function ActionButton({
  children,
  icon,
  variant = "secondary",
  size = "md",
  disabled,
  disabledReason,
  busy,
  onClick,
  title,
  details,
  shortcut,
  expanded,
  compactLabel,
}: {
  children: ReactNode;
  icon?: IconName;
  variant?: "primary" | "secondary" | "danger" | "danger-solid" | "ghost";
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  /** 当按钮因安全护栏或前置条件置灰时，悬停展示拦截原因。 */
  disabledReason?: string;
  busy?: boolean;
  onClick?: () => void;
  title?: string;
  details?: string[];
  shortcut?: string;
  expanded?: boolean;
  /** 在窄容器断点（narrow <=761px / compact <=641px）下隐藏文字仅显示图标与悬浮提示。 */
  compactLabel?: "narrow" | "compact";
}) {
  const childText = typeof children === "string" ? children : undefined;
  const fallbackTip = compactLabel ? childText : undefined;
  const effectiveTip = disabled ? (disabledReason ?? title ?? fallbackTip) : (title ?? fallbackTip);
  const tip = useTooltip<HTMLButtonElement>(effectiveTip, Boolean(disabled), { shortcut, details });
  const cls = [
    "ui-btn",
    "ui-focus",
    `ui-btn--${variant}`,
    size === "lg" ? "ui-btn--lg" : "",
    compactLabel ? `ui-btn--compact-${compactLabel}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const btnEl = (
    <button
      ref={disabled ? undefined : tip.ref}
      type="button"
      className={cls}
      aria-label={compactLabel ? (childText ?? title) : undefined}
      disabled={disabled}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      aria-expanded={expanded}
      {...(disabled ? {} : tip.bind)}
      onClick={() => {
        if (!busy && onClick) onClick();
      }}
    >
      {busy ? (
        <MacSpinner className="ui-btn-spinner" />
      ) : icon ? (
        <MorphIcon name={icon} hovered={!disabled && tip.engaged} />
      ) : null}
      <span className="ui-btn-label">{children}</span>
    </button>
  );

  if (disabled && effectiveTip) {
    return (
      <Tooltip label={effectiveTip} shortcut={shortcut} className="ui-btn-disabled-tip-wrap">
        {btnEl}
      </Tooltip>
    );
  }

  return (
    <>
      {btnEl}
      {tip.node}
    </>
  );
}
