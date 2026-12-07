import type { CSSProperties, ReactNode } from "react";

export function GallerySection({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section style={{ padding: "25px 25px 31px", borderBottom: "1px solid var(--mat-border-hairline)" }}>
      <div style={{ marginBottom: 17 }}>
        <h2 style={{ margin: 0, fontSize: 19, lineHeight: 1.25 }}>{title}</h2>
        {note ? <p style={{ margin: "5px 0 0", color: "var(--color-muted)", fontSize: 13 }}>{note}</p> : null}
      </div>
      <div style={{ display: "grid", gap: 17 }}>{children}</div>
    </section>
  );
}

export function GalleryRow({ label, children, align = "center" }: { label: string; children: ReactNode; align?: CSSProperties["alignItems"] }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "109px minmax(0, 1fr)", gap: 13, alignItems: align }}>
      <span style={{ color: "var(--color-muted)", fontSize: 12 }}>{label}</span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 9, alignItems: "center", minWidth: 0 }}>{children}</div>
    </div>
  );
}

export function GalleryStack({ children }: { children: ReactNode }) {
  return <div style={{ display: "grid", gap: 9, minWidth: 0, flex: 1 }}>{children}</div>;
}
