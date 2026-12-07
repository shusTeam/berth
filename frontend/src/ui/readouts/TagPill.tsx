import { Tooltip } from "../overlays";
import { type TagTone } from "./types";

/**
 * 静态身份、分类、配置属性与计数标签（无圆点、无故障叉，严格与实时运行状态 StatusBadge 区分）。
 */
export function TagPill({
  label,
  tone = "neutral",
  title,
}: {
  label: string;
  tone?: TagTone;
  title?: string;
}) {
  const pill = (
    <span className="ui-tag-pill" data-tone={tone}>
      {label}
    </span>
  );
  return title ? <Tooltip label={title}>{pill}</Tooltip> : pill;
}
