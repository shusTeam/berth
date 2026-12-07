import { MorphIcon, type IconName } from "../buttons";
import { type BadgeTone } from "../readouts";

export type IconTileTone = "neutral" | "teal" | "indigo" | "blue" | "orange" | "ok" | "warn" | "danger" | "accent";

/** 统一圆角图标 / 项目 Logo 槽：支持语义色图标或缓存项目 Logo + 状态小点。 */
export function IconTile({
  icon,
  iconSrc,
  tone = "neutral",
  dotTone,
  hovered,
}: {
  icon?: IconName;
  iconSrc?: string;
  tone?: IconTileTone;
  dotTone?: BadgeTone;
  hovered?: boolean;
}) {
  return (
    <span
      className="ui-icon-tile"
      data-tone={iconSrc ? undefined : tone}
      data-has-logo={iconSrc ? "true" : undefined}
      aria-hidden="true"
    >
      {iconSrc ? (
        <img className="ui-icon-tile-logo" src={iconSrc} alt="" decoding="async" />
      ) : icon ? (
        <MorphIcon name={icon} hovered={hovered} />
      ) : null}
      {dotTone ? <span className="ui-icon-tile-dot" data-tone={dotTone} /> : null}
    </span>
  );
}
