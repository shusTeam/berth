import { useState, type ReactNode } from "react";
import { InlineCollapse } from "./InlineCollapse";
import { MorphIcon, Pressable } from "../buttons";

export function CollapsibleGroup({
  title,
  count,
  summary,
  defaultOpen = true,
  storageKey,
  actions,
  children,
}: {
  title: string;
  count: number;
  summary?: ReactNode;
  defaultOpen?: boolean;
  storageKey?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<boolean>(() => {
    if (storageKey && typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(`berth.fold.${storageKey}`);
      if (saved === "1") return true;
      if (saved === "0") return false;
    }
    return defaultOpen;
  });
  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (storageKey && typeof localStorage !== "undefined") {
        localStorage.setItem(`berth.fold.${storageKey}`, next ? "1" : "0");
      }
      return next;
    });
  };
  return (
    <section className="ui-collapsible-group">
      <div className="ui-collapsible-group-head">
        <Pressable
          className="ui-collapsible-group-toggle"
          aria-expanded={open}
          onClick={toggle}
        >
          <MorphIcon name={open ? "chevron-down" : "chevron-right"} />
          <b>{title}</b>
          <span className="ui-collapsible-group-count tabular-nums">{count}</span>
          {!open && summary ? <span className="ui-collapsible-group-hint">{summary}</span> : null}
        </Pressable>
        <span className="ui-collapsible-group-spacer" />
        {actions ? <div className="ui-collapsible-group-actions">{actions}</div> : null}
      </div>
      <InlineCollapse open={open}>
        <div className="ui-collapsible-group-body">{children}</div>
      </InlineCollapse>
    </section>
  );
}
