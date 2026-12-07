import type { ReactNode } from "react";

export function InspectorBody({ children }: { children: ReactNode }) {
  return <div className="ui-inspector-body">{children}</div>;
}
