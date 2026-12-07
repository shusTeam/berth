import { Tooltip } from "../overlays";
import { type BadgeTone } from "./types";

export function StatusBadge({
  tone,
  label,
  tooltip,
}: {
  tone: BadgeTone;
  label: string;
  tooltip?: string;
}) {
  const badge = (
    <span className="ui-status-badge" data-tone={tone}>
      <span className="ui-status-badge-dot" data-tone={tone} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
  return tooltip ? <Tooltip label={tooltip}>{badge}</Tooltip> : badge;
}
