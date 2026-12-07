import type { ReactNode } from "react";
import { MorphIcon, Pressable } from "../buttons";

export function InspectorLinkRow({
  label,
  value,
  onClick,
}: {
  label: string;
  value?: ReactNode;
  onClick: () => void;
}) {
  return (
    <Pressable className="ui-inspector-link" onClick={onClick}>
      <span className="ui-inspector-link-label">{label}</span>
      {value ? <span className="ui-inspector-link-value">{value}</span> : <span />}
      <span className="ui-inspector-link-chevron" aria-hidden="true">
        <MorphIcon name="chevron-right" />
      </span>
    </Pressable>
  );
}
