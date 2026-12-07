import type { ReactNode } from "react";

export function InspectorHeader({
  title,
  tag,
  subtitle,
  leading,
  actions,
}: {
  title: string;
  tag?: ReactNode;
  subtitle?: string;
  leading?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="ui-inspector-header">
      {leading ? <span className="ui-inspector-header-leading">{leading}</span> : null}
      <div className="ui-inspector-header-text">
        <strong className="ui-inspector-header-title">{title}</strong>
        {tag ? <span className="ui-inspector-header-tag">{tag}</span> : null}
        {subtitle ? <span className="ui-inspector-header-subtitle">{subtitle}</span> : null}
      </div>
      {actions ? <div className="ui-inspector-header-actions">{actions}</div> : null}
    </header>
  );
}
