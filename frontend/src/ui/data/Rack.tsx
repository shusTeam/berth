import type { HTMLAttributes, ReactNode } from "react";
import type { RowContextMenuRowProps } from "./useRowContextMenu";

type RackRowProps = Partial<RowContextMenuRowProps & HTMLAttributes<HTMLDivElement>>;

/** 机柜分组：标题行复用单元格 grid 模板，让图标与状态列、名称与名称列对齐。 */
export function RackCabinet({
  icon,
  title,
  count,
  warn,
  columns,
  children,
}: {
  icon?: ReactNode;
  title: ReactNode;
  count?: ReactNode;
  warn?: ReactNode;
  columns: string;
  children: ReactNode;
}) {
  return (
    <section className="ui-rack">
      <div className="ui-rack-head" style={{ gridTemplateColumns: columns }}>
        <span className="ui-rack-head-icon" aria-hidden="true">{icon}</span>
        <span className="ui-rack-head-title">
          <span className="ui-rack-head-name">{title}</span>
          {count !== undefined ? <span className="ui-rack-head-count tabular-nums">{count}</span> : null}
          {warn ? <span className="ui-rack-head-warn">{warn}</span> : null}
        </span>
      </div>
      <div className="ui-rack-cabinet">{children}</div>
    </section>
  );
}

/** 机柜单元行：一行一个对象，列宽由调用方与 ColumnHeader / RackCabinet 共用。 */
export function RackUnit({
  columns,
  children,
  selected,
  tone,
  actions,
  rowProps,
}: {
  columns: string;
  children: ReactNode;
  selected?: boolean;
  tone?: "off";
  actions?: ReactNode;
  rowProps?: RackRowProps;
}) {
  const { className: rowClassName, ...restRowProps } = rowProps ?? {};
  return (
    <div
      className={["ui-rack-unit", rowClassName].filter(Boolean).join(" ")}
      style={{ gridTemplateColumns: columns }}
      data-selected={selected ? "true" : undefined}
      data-tone={tone}
      {...restRowProps}
    >
      {children}
      {actions ? (
        <div
          className="ui-rack-unit-actions"
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {actions}
        </div>
      ) : null}
    </div>
  );
}
