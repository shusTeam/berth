import { MorphIcon } from "./MorphIcon";
import { type IconName } from "./morphIconPaths";
import { useTooltip, type TooltipOptions } from "../overlays";
import { MacSpinner } from "./MacSpinner";

export function IconButton({
  icon,
  label,
  shortcut,
  tooltipPlacement,
  disabled,
  busy,
  spinning,
  pressed,
  expanded,
  onClick,
}: {
  icon: IconName;
  label: string;
  shortcut?: string;
  tooltipPlacement?: TooltipOptions["placement"];
  disabled?: boolean;
  busy?: boolean;
  spinning?: boolean;
  pressed?: boolean;
  expanded?: boolean;
  onClick: (event: import("react").MouseEvent<HTMLButtonElement>) => void;
}) {
  const tip = useTooltip<HTMLButtonElement>(label, disabled, { shortcut, placement: tooltipPlacement });
  const rotateRefresh = icon === "refresh" && Boolean(busy || spinning);

  return (
    <>
      <button
        ref={tip.ref}
        type="button"
        className="ui-icon-btn ui-focus"
        data-active={pressed ? "true" : undefined}
        aria-label={label}
        aria-pressed={pressed}
        aria-expanded={expanded}
        disabled={disabled}
        aria-disabled={busy || undefined}
        aria-busy={busy || spinning || undefined}
        {...tip.bind}
        onClick={(event) => {
          if (!busy) onClick(event);
        }}
      >
        {busy && icon !== "refresh" ? (
          <MacSpinner className="ui-btn-spinner" />
        ) : (
          <span className="ui-icon-spin-wrap" data-spinning={rotateRefresh ? "true" : undefined}>
            <MorphIcon name={icon} hovered={tip.engaged && !rotateRefresh} />
          </span>
        )}
      </button>
      {tip.node}
    </>
  );
}
