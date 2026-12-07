import { useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { AnchoredMenu, menuAnchor, type AnchoredMenuItem, type MenuAnchorPoint } from "../overlays";

export interface RowContextMenuRowProps {
  onClick: (event: MouseEvent<HTMLElement>) => void;
  onDoubleClick: (event: MouseEvent<HTMLElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  onMouseDown: (event: MouseEvent<HTMLElement>) => void;
  "aria-selected": boolean;
  "data-selected"?: "true";
}

export interface UseRowContextMenuOptions<T> {
  rows: readonly T[];
  getRowId: (row: T) => string;
  selectedIds?: string[];
  onSelectionChange?: (ids: string[]) => void;
  selectionMode?: "single" | "multi";
  onActivate?: (row: T) => void;
  contextMenu?: (rows: T[]) => AnchoredMenuItem[];
  menuLabel?: string;
}

function isInteractiveTarget(target: EventTarget | null) {
  return target instanceof Element
    ? target.closest('button, a, input, select, textarea, summary, [role="button"], [role="menuitem"], [contenteditable="true"], [data-row-no-select]')
    : null;
}

function uniqueIds(ids: readonly string[]) {
  return Array.from(new Set(ids));
}

/** 列表行选择、双击激活与右键菜单的统一交互状态机；表格与非表格行共用。 */
export function useRowContextMenu<T>({
  rows,
  getRowId,
  selectedIds: controlledIds,
  onSelectionChange,
  selectionMode = "multi",
  onActivate,
  contextMenu,
  menuLabel,
}: UseRowContextMenuOptions<T>) {
  const { t } = useI18n();
  const resolvedMenuLabel = menuLabel ?? t("common.v2.data.rowActionsAria");
  const [uncontrolledIds, setUncontrolledIds] = useState<string[]>([]);
  const [menu, setMenu] = useState<{ anchor: MenuAnchorPoint; ids: string[] } | null>(null);
  const anchorIdRef = useRef<string | null>(null);
  const selectedIds = controlledIds ?? uncontrolledIds;
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const orderedIds = useMemo(() => rows.map((row) => getRowId(row)), [rows, getRowId]);
  const rowsById = useMemo(() => {
    const map = new Map<string, T>();
    rows.forEach((row) => map.set(getRowId(row), row));
    return map;
  }, [rows, getRowId]);

  const commitSelection = (ids: readonly string[]) => {
    const next = uniqueIds(ids);
    if (controlledIds === undefined) setUncontrolledIds(next);
    onSelectionChange?.(next);
  };

  const selectOnly = (row: T) => {
    const id = getRowId(row);
    anchorIdRef.current = id;
    commitSelection([id]);
  };

  const clearSelection = () => {
    anchorIdRef.current = null;
    commitSelection([]);
  };

  const selectWithMouse = (row: T, event: MouseEvent<HTMLElement>) => {
    const id = getRowId(row);
    if (selectionMode === "multi" && event.shiftKey) {
      const anchorId = anchorIdRef.current ?? selectedIds[selectedIds.length - 1] ?? id;
      const anchorIndex = orderedIds.indexOf(anchorId);
      const rowIndex = orderedIds.indexOf(id);
      if (anchorIndex >= 0 && rowIndex >= 0) {
        const [from, to] = anchorIndex <= rowIndex ? [anchorIndex, rowIndex] : [rowIndex, anchorIndex];
        commitSelection(orderedIds.slice(from, to + 1));
        return;
      }
    }
    if (selectionMode === "multi" && (event.ctrlKey || event.metaKey)) {
      anchorIdRef.current = id;
      commitSelection(selectedSet.has(id) ? selectedIds.filter((item) => item !== id) : [...selectedIds, id]);
      return;
    }
    selectOnly(row);
  };

  const getRowProps = (row: T): RowContextMenuRowProps => {
    const id = getRowId(row);
    const selected = selectedSet.has(id);
    return {
      onMouseDown: (event) => {
        if (event.shiftKey) event.preventDefault();
      },
      onClick: (event) => {
        if (isInteractiveTarget(event.target)) return;
        selectWithMouse(row, event);
      },
      onDoubleClick: (event) => {
        if (isInteractiveTarget(event.target)) return;
        if (!selected) selectOnly(row);
        onActivate?.(row);
      },
      onContextMenu: (event) => {
        if (!contextMenu) return;
        event.preventDefault();
        const nextIds = selectedSet.has(id) ? selectedIds.filter((item) => rowsById.has(item)) : [id];
        if (!selectedSet.has(id)) {
          anchorIdRef.current = id;
          commitSelection(nextIds);
        }
        setMenu({ anchor: menuAnchor(event), ids: nextIds.length ? nextIds : [id] });
      },
      "aria-selected": selected,
      "data-selected": selected ? "true" : undefined,
    };
  };

  let menuElement: ReactNode = null;
  if (menu && contextMenu) {
    const menuRows = menu.ids.map((id) => rowsById.get(id)).filter((row): row is T => Boolean(row));
    if (menuRows.length) {
      const items: AnchoredMenuItem[] = contextMenu(menuRows);
      menuElement = (
        <AnchoredMenu
          anchor={menu.anchor}
          onClose={() => setMenu(null)}
          label={resolvedMenuLabel}
          heading={t("common.v2.data.selectedCount", { count: menuRows.length })}
          items={items}
        />
      );
    }
  }

  return {
    selectedIds,
    selectedSet,
    selectOnly,
    clearSelection,
    getRowProps,
    menuElement,
    closeMenu: () => setMenu(null),
  };
}
