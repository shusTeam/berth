import { type ReactNode } from "react";

export { Toolbar, ToolbarDivider, ToolbarSpacer } from "./Toolbar";

/** 贴边通栏视图容器：toolbar 固定在顶部，body 是唯一滚动区。 */
export function EdgeView({
  toolbar,
  children,
}: {
  toolbar?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="ui-edge-view">
      {toolbar}
      <div className="ui-edge-view-body">{children}</div>
    </div>
  );
}

/** 为列表/表格提供 ↑ / ↓ 方向键选中切换、Enter 确认与 Escape 收起检查器。 */
export function useListKeyboardNav<T>(
  items: readonly T[],
  getId: (item: T) => string,
  selectedId: string | null,
  onSelect: (item: T) => void,
  onActivate?: (item: T) => void,
  onEscape?: () => void,
) {
  return (event: import("react").KeyboardEvent<HTMLElement>) => {
    if (items.length === 0) return;
    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    if (
      targetEl?.closest(
        'input, textarea, select, button, a, summary, [role="button"], [role="menuitem"], [role="switch"], [contenteditable="true"]',
      )
    ) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const idx = selectedId ? items.findIndex((it) => getId(it) === selectedId) : -1;
      const nextIdx =
        event.key === "ArrowDown"
          ? idx < items.length - 1
            ? idx + 1
            : 0
          : idx > 0
            ? idx - 1
            : items.length - 1;
      const target = items[nextIdx];
      if (target) onSelect(target);
      return;
    }
    if (event.key === "Enter" && selectedId && onActivate) {
      const target = items.find((it) => getId(it) === selectedId);
      if (target) {
        event.preventDefault();
        onActivate(target);
      }
      return;
    }
    if (event.key === "Escape" && onEscape) {
      onEscape();
    }
  };
}
