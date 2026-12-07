import { useMemo, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { MorphIcon, Pressable } from "../buttons";
import { EmptyState } from "../overlays";
import type { AnchoredMenuItem } from "../overlays";
import { useListKeyboardNav } from "./Edge";
import { useRowContextMenu } from "./useRowContextMenu";
import type { ColumnSpec } from "./ColumnHeader";

export interface DataTableColumn<T> extends ColumnSpec {
  render: (row: T) => ReactNode;
  sortValue?: (row: T) => string | number;
  mono?: boolean;
}

export interface DataTableGroup {
  key: string;
  label: ReactNode;
  meta?: ReactNode;
  warn?: ReactNode;
  rowIds: string[];
  defaultCollapsed?: boolean;
}

export interface DataTableSort {
  key: string;
  dir: "asc" | "desc";
}

export interface DataTableTreeOptions<T> {
  getDepth: (row: T) => number;
  hasChildren: (row: T) => boolean;
  isExpanded: (row: T) => boolean;
  onToggleExpand: (row: T) => void;
  columnKey?: string;
}

interface TableSection<T> {
  group?: DataTableGroup;
  rows: T[];
  collapsed: boolean;
}

function compareValues(a: string | number, b: string | number) {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

/** 全站统一贴边数据表：同一 grid 模板贯穿列头、分组头与数据行，支持多选、右键、排序与键盘导航。 */
export function DataTable<T>({
  columns,
  rows,
  getRowId,
  groups,
  selectedIds,
  onSelectionChange,
  selectionMode = "multi",
  onActivate,
  rowActions,
  contextMenu,
  rowTone,
  sort,
  onSortChange,
  loading,
  error,
  empty,
  compact = false,
  stickyHeader = true,
  tree,
  ariaLabel,
}: {
  columns: DataTableColumn<T>[];
  rows: T[];
  getRowId: (row: T) => string;
  groups?: DataTableGroup[];
  selectedIds?: string[];
  onSelectionChange?: (ids: string[]) => void;
  selectionMode?: "single" | "multi";
  onActivate?: (row: T) => void;
  rowActions?: (row: T) => ReactNode;
  contextMenu?: (rows: T[]) => AnchoredMenuItem[];
  rowTone?: (row: T) => "off" | undefined;
  sort?: DataTableSort;
  onSortChange?: (sort: DataTableSort) => void;
  loading?: boolean;
  error?: ReactNode;
  empty?: ReactNode;
  compact?: boolean;
  stickyHeader?: boolean;
  tree?: DataTableTreeOptions<T>;
  ariaLabel?: string;
}) {
  const { t } = useI18n();
  const resolvedAriaLabel = ariaLabel ?? t("common.v2.data.tableAria");
  const [uncontrolledSort, setUncontrolledSort] = useState<DataTableSort | undefined>(sort);
  const [collapsedState, setCollapsedState] = useState<Record<string, boolean>>({});
  const activeSort = sort ?? uncontrolledSort;
  const template = columns.map((column) => column.width).join(" ");

  const sortedRows = useMemo(() => {
    if (!activeSort) return rows;
    const column = columns.find((item) => item.key === activeSort.key);
    if (!column?.sortValue) return rows;
    const direction = activeSort.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => direction * compareValues(column.sortValue!(a), column.sortValue!(b)));
  }, [rows, columns, activeSort]);

  const sections = useMemo<TableSection<T>[]>(() => {
    if (!groups?.length) return [{ rows: sortedRows, collapsed: false }];
    const rowsById = new Map(sortedRows.map((row) => [getRowId(row), row]));
    const sortedIndex = new Map(sortedRows.map((row, index) => [getRowId(row), index]));
    const used = new Set<string>();
    const grouped: TableSection<T>[] = groups.map((group) => {
      const ids = group.rowIds
        .filter((id) => rowsById.has(id))
        .sort((a, b) => (sortedIndex.get(a) ?? 0) - (sortedIndex.get(b) ?? 0));
      ids.forEach((id) => used.add(id));
      const collapsed = collapsedState[group.key] ?? group.defaultCollapsed ?? false;
      return {
        group,
        collapsed,
        rows: ids.map((id) => rowsById.get(id)).filter((row): row is T => Boolean(row)),
      };
    });
    const ungroupedRows = sortedRows.filter((row) => !used.has(getRowId(row)));
    if (ungroupedRows.length) grouped.push({ rows: ungroupedRows, collapsed: false });
    return grouped;
  }, [sortedRows, groups, getRowId, collapsedState]);

  const visibleRows = useMemo(
    () => sections.flatMap((section) => (section.collapsed ? [] : section.rows)),
    [sections],
  );

  const rowSelection = useRowContextMenu({
    rows: visibleRows,
    getRowId,
    selectedIds,
    onSelectionChange,
    selectionMode,
    onActivate,
    contextMenu,
    menuLabel: t("common.v2.data.rowMenuLabel", { table: resolvedAriaLabel }),
  });

  const keyboardNav = useListKeyboardNav(
    visibleRows,
    getRowId,
    rowSelection.selectedIds[rowSelection.selectedIds.length - 1] ?? null,
    (row) => rowSelection.selectOnly(row),
    onActivate,
    () => rowSelection.clearSelection(),
  );

  const changeSort = (column: DataTableColumn<T>) => {
    if (!column.sortValue) return;
    const next: DataTableSort = activeSort?.key === column.key
      ? { key: column.key, dir: activeSort.dir === "asc" ? "desc" : "asc" }
      : { key: column.key, dir: "asc" };
    if (sort === undefined) setUncontrolledSort(next);
    onSortChange?.(next);
  };

  const treeColKey = tree ? (tree.columnKey ?? columns[0]?.key) : undefined;

  const handleGridKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (tree && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      if (
        !targetEl?.closest(
          'input, textarea, select, button, a, summary, [role="button"], [role="menuitem"], [role="switch"], [contenteditable="true"]',
        )
      ) {
        const activeId = rowSelection.selectedIds[rowSelection.selectedIds.length - 1] ?? null;
        const activeRow = activeId ? visibleRows.find((r) => getRowId(r) === activeId) : undefined;
        if (activeRow && tree.hasChildren(activeRow)) {
          const expanded = tree.isExpanded(activeRow);
          if ((event.key === "ArrowRight" && !expanded) || (event.key === "ArrowLeft" && expanded)) {
            event.preventDefault();
            tree.onToggleExpand(activeRow);
            return;
          }
        }
      }
    }
    keyboardNav(event);
  };

  const renderRow = (row: T) => {
    const rowProps = rowSelection.getRowProps(row);
    return (
      <div
        key={getRowId(row)}
        role="row"
        className="ui-table-row"
        style={{ gridTemplateColumns: template }}
        data-tone={rowTone?.(row)}
        {...rowProps}
      >
        {columns.map((column) => {
          const isTreeCol = Boolean(tree && column.key === treeColKey);
          if (!isTreeCol || !tree) {
            return (
              <div
                key={column.key}
                role="gridcell"
                className="ui-table-cell"
                data-align={column.align === "right" ? "right" : undefined}
                data-mono={column.mono ? "true" : undefined}
              >
                {column.render(row)}
              </div>
            );
          }
          const depth = Math.max(0, tree.getDepth(row));
          const expandable = tree.hasChildren(row);
          const expanded = expandable && tree.isExpanded(row);
          return (
            <div
              key={column.key}
              role="gridcell"
              className="ui-table-cell"
              data-align={column.align === "right" ? "right" : undefined}
              data-mono={column.mono ? "true" : undefined}
            >
              <div className="ui-table-tree-cell" style={{ "--tree-depth": depth } as CSSProperties}>
                {expandable ? (
                  <Pressable
                    className="ui-table-tree-toggle"
                    aria-label={expanded ? t("common.v2.data.collapseGroup") : t("common.v2.data.expandGroup")}
                    aria-expanded={expanded}
                    onClick={(event) => {
                      event.stopPropagation();
                      tree.onToggleExpand(row);
                    }}
                    onDoubleClick={(event) => event.stopPropagation()}
                  >
                    <MorphIcon name={expanded ? "chevron-down" : "chevron-right"} />
                  </Pressable>
                ) : (
                  <span className="ui-table-tree-spacer" aria-hidden="true" />
                )}
                <div className="ui-table-tree-content">{column.render(row)}</div>
              </div>
            </div>
          );
        })}
        {rowActions ? (
          <div
            className="ui-table-row-actions"
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {rowActions(row)}
          </div>
        ) : null}
      </div>
    );
  };

  const renderSkeletonRows = () => {
    const widths = [53, 41, 61, 47, 57];
    return Array.from({ length: 5 }).map((_, rowIndex) => (
      <div key={rowIndex} role="row" className="ui-table-row ui-table-row-skeleton" style={{ gridTemplateColumns: template }} aria-hidden="true">
        {columns.map((column, columnIndex) => (
          <div key={column.key} role="gridcell" className="ui-table-cell" data-align={column.align === "right" ? "right" : undefined}>
            <span className="ui-table-skeleton-bar" style={{ width: `${widths[(rowIndex + columnIndex) % widths.length]}%` }} />
          </div>
        ))}
      </div>
    ));
  };

  const hasRows = visibleRows.length > 0;
  const showEmpty = !loading && !error && !hasRows;

  return (
    <div
      className="ui-table"
      data-compact={compact ? "true" : undefined}
      role="grid"
      aria-label={resolvedAriaLabel}
      aria-busy={loading || undefined}
      aria-rowcount={rows.length + 1}
      tabIndex={0}
      onKeyDown={handleGridKeyDown}
    >
      <div
        role="row"
        className="ui-table-head"
        data-sticky={stickyHeader ? "true" : undefined}
        style={{ gridTemplateColumns: template }}
      >
        {columns.map((column) => {
          const sortable = Boolean(column.sortValue);
          const active = activeSort?.key === column.key;
          return (
            <div
              key={column.key}
              role="columnheader"
              aria-sort={active ? (activeSort?.dir === "asc" ? "ascending" : "descending") : sortable ? "none" : undefined}
              className="ui-table-head-cell"
              data-align={column.align === "right" ? "right" : undefined}
              data-sortable={sortable ? "true" : undefined}
              tabIndex={sortable ? 0 : undefined}
              onClick={sortable ? () => changeSort(column) : undefined}
              onKeyDown={sortable ? (event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  event.stopPropagation();
                  changeSort(column);
                }
              } : undefined}
            >
              <span className="ui-table-head-label">{column.header}</span>
              {active ? <span className="ui-table-sort-arrow" aria-hidden="true">{activeSort?.dir === "asc" ? "↑" : "↓"}</span> : null}
            </div>
          );
        })}
      </div>

      {loading ? renderSkeletonRows() : null}

      {!loading && error ? <div className="ui-table-state" role="alert">{error}</div> : null}

      {!loading && !error && sections.map((section, sectionIndex) => {
        if (!section.group) {
          return <div key={`ungrouped-${sectionIndex}`} role="rowgroup">{section.rows.map(renderRow)}</div>;
        }
        const group = section.group;
        const open = !section.collapsed;
        return (
          <div key={group.key} role="rowgroup" aria-label={typeof group.label === "string" ? group.label : undefined}>
            <div role="row" className="ui-table-group-head" style={{ gridTemplateColumns: template }}>
              <div className="ui-table-group-cell ui-table-group-title">
                <span className="ui-table-group-name">{group.label}</span>
                <span className="ui-table-group-count tabular-nums">{group.rowIds.length}</span>
                {group.meta ? <span className="ui-table-group-meta">{group.meta}</span> : null}
                {group.warn ? <span className="ui-table-group-warn">{group.warn}</span> : null}
                <Pressable
                  className="ui-table-group-toggle"
                  aria-label={open ? t("common.v2.data.collapseGroup") : t("common.v2.data.expandGroup")}
                  aria-expanded={open}
                  onClick={() => setCollapsedState((prev) => ({ ...prev, [group.key]: open }))}
                >
                  <MorphIcon name={open ? "chevron-down" : "chevron-right"} />
                </Pressable>
              </div>
            </div>
            {open ? section.rows.map(renderRow) : null}
          </div>
        );
      })}

      {showEmpty ? <div className="ui-table-state">{empty ?? <EmptyState summary={t("common.v2.data.empty")} />}</div> : null}
      {rowSelection.menuElement}
    </div>
  );
}
