import { useState } from "react";
import { MorphIcon, type IconName, Pressable } from "../buttons";

/** 工具栏开关按钮：未按下为 ghost，按下后用 warn/accent 浅底表达过滤态。 */
export function ToolbarToggle({
  pressed,
  onPressedChange,
  icon,
  label,
  count,
  tone = "warn",
  disabled,
}: {
  pressed: boolean;
  onPressedChange: (next: boolean) => void;
  icon?: IconName;
  label: string;
  count?: number | string;
  tone?: "warn" | "accent";
  disabled?: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      className="ui-toolbar-toggle"
      data-tone={tone}
      aria-pressed={pressed}
      disabled={disabled}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={() => onPressedChange(!pressed)}
    >
      {icon ? <MorphIcon name={icon} hovered={hovered && !disabled} /> : null}
      <span>{label}</span>
      {count !== undefined && count !== "" ? <span className="ui-toolbar-toggle-count">{count}</span> : null}
    </Pressable>
  );
}
