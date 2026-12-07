import type { ReactNode } from "react";

export function SettingsGroup({
  title,
  meta,
  actions,
  children,
}: {
  title: string;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="set-group">
      <header className="set-group-head">
        <h2>{title}</h2>
        {meta ? <span className="set-group-meta">{meta}</span> : null}
        {actions ? <div className="set-group-actions">{actions}</div> : null}
      </header>
      <div className="set-group-body">{children}</div>
    </section>
  );
}
