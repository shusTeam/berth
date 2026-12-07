import { Children, isValidElement, useEffect, type ReactNode } from "react";
import { t as tr } from "../../i18n";

function countPrimaryActions(node: ReactNode): number {
  let count = 0;
  Children.forEach(node, (child) => {
    if (!isValidElement(child)) return;
    const props = child.props as { variant?: unknown; children?: ReactNode };
    if (props.variant === "primary") count += 1;
    if (props.children) count += countPrimaryActions(props.children);
  });
  return count;
}

export function InspectorActions({
  children,
  trailing,
  disabledReason,
}: {
  children: ReactNode;
  trailing?: ReactNode;
  disabledReason?: string;
}) {
  const primaryCount = countPrimaryActions(children);

  useEffect(() => {
    if (import.meta.env.DEV && primaryCount > 1) {
      console.warn(tr("common.v2.inspector.singlePrimaryWarn", { count: primaryCount }));
    }
  }, [primaryCount]);

  return (
    <div className="ui-inspector-actions">
      <div className="ui-inspector-actions-row">
        {children}
        {trailing ? (
          <>
            <span className="ui-inspector-actions-spacer" />
            {trailing}
          </>
        ) : null}
      </div>
      {disabledReason ? <div className="ui-inspector-actions-reason">{disabledReason}</div> : null}
    </div>
  );
}
