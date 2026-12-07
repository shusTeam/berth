import { type ReactNode } from "react";

export function SurfacePanel({
  title,
  meta,
  actions,
  flush,
  children,
}: {
  title?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  flush?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="ui-surface-panel">
      {title || meta || actions ? (
        <div className="ui-surface-head">
          <div className="ui-surface-head-main">
            {title ? <h2 className="ui-surface-title">{title}</h2> : null}
            {meta ? <span className="ui-surface-meta">{meta}</span> : null}
          </div>
          {actions ? <div className="ui-surface-actions">{actions}</div> : null}
        </div>
      ) : null}
      <div className="ui-surface-body" data-flush={flush ? "true" : undefined}>{children}</div>
    </section>
  );
}
