import type { ReactNode } from "react";

export function InspectorSection({
  title,
  meta,
  children,
}: {
  title: string;
  meta?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="ui-inspector-section">
      <h3 className="ui-inspector-section-title">
        <span>{title}</span>
        {meta ? <span className="ui-inspector-section-meta">{meta}</span> : null}
      </h3>
      {children}
    </section>
  );
}
