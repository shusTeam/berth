import { formatAbsoluteTime, formatRelativeTime } from "../../api/viewModels";
import { useTooltip } from "../overlays";

/** 相对时间统一入口：显示「x 分钟前」，悬停给出本地绝对时间。 */
export function RelativeTime({ iso }: { iso?: string }) {
  const absolute = formatAbsoluteTime(iso);
  const tip = useTooltip<HTMLTimeElement>(absolute || undefined);
  return (
    <time ref={tip.ref} className="relative-time tabular-nums" dateTime={absolute ? iso : undefined} {...tip.bind}>
      {formatRelativeTime(iso)}
      {tip.node}
    </time>
  );
}
