import type { ReactNode } from "react";
import { useI18n } from "../../i18n";

export interface ColumnSpec {
  key: string;
  header: ReactNode;
  width: string;
  align?: "left" | "right";
}

/** 非表格列表顶部的轻量列头；与 RackUnit / DataTable 使用同一 grid 模板保证列边完全对齐。 */
export function ColumnHeader({
  columns,
  template,
  ariaLabel,
}: {
  columns: ColumnSpec[];
  /** 需要随容器查询整体切换模板时传入；缺省仍由各列 width 拼接。 */
  template?: string;
  ariaLabel?: string;
}) {
  const { t } = useI18n();
  return (
    <div
      className="ui-column-header"
      role="row"
      aria-label={ariaLabel ?? t("common.v2.data.columnHeaderAria")}
      style={{ gridTemplateColumns: template ?? columns.map((column) => column.width).join(" ") }}
    >
      {columns.map((column) => (
        <span
          key={column.key}
          role="columnheader"
          className="ui-column-header-cell"
          data-align={column.align === "right" ? "right" : undefined}
        >
          {column.header}
        </span>
      ))}
    </div>
  );
}
