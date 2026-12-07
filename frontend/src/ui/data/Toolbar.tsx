import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { IconButton } from "../buttons";
import { AnchoredMenu, menuAnchor, type AnchoredMenuItem, type MenuAnchorPoint } from "../overlays";

function secondaryItems(container: HTMLElement | null) {
  if (!container) return [] as HTMLElement[];
  return Array.from(container.children).filter(
    (item): item is HTMLElement => item instanceof HTMLElement && item.dataset.toolbarOverflow === "secondary",
  );
}

/** 单行贴边工具栏；标了 data-toolbar-overflow="secondary" 的次要项会在宽度不足时收进「更多」。 */
export function Toolbar({
  children,
  ariaLabel,
}: {
  children: ReactNode;
  ariaLabel?: string;
}) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [menu, setMenu] = useState<{ anchor: MenuAnchorPoint; items: AnchoredMenuItem[] } | null>(null);
  const hasOverflowRef = useRef(false);

  const updateOverflow = useCallback(() => {
    const itemsEl = itemsRef.current;
    if (!itemsEl) return;
    const candidates = secondaryItems(itemsEl);
    candidates.forEach((item) => {
      item.style.display = "";
      delete item.dataset.toolbarCollapsed;
    });

    const rootEl = rootRef.current;
    if (!rootEl) return;
    const rootStyle = getComputedStyle(rootEl);
    const rootGap = Number.parseFloat(rootStyle.columnGap) || 0;
    const rootPaddingX = (Number.parseFloat(rootStyle.paddingLeft) || 0) + (Number.parseFloat(rootStyle.paddingRight) || 0);
    const contentWidth = rootEl.clientWidth - rootPaddingX;
    if (itemsEl.scrollWidth <= contentWidth + 1) {
      if (hasOverflowRef.current) {
        hasOverflowRef.current = false;
        setHasOverflow(false);
      }
      return;
    }

    // 「更多」按钮出现后会吃掉一格工具栏宽度；测量时必须预先保留这块空间，
    // 否则窄视口会在显示/隐藏更多按钮之间抖动或把 primary 挤出右缘。
    const moreWidth = moreRef.current?.getBoundingClientRect().width || 27;
    const availableWithMore = contentWidth - rootGap - moreWidth;
    for (const item of [...candidates].reverse()) {
      item.style.display = "none";
      item.dataset.toolbarCollapsed = "true";
      if (itemsEl.scrollWidth <= availableWithMore + 1) break;
    }
    const nextHasOverflow = candidates.some((item) => item.dataset.toolbarCollapsed === "true");
    if (nextHasOverflow !== hasOverflowRef.current) {
      hasOverflowRef.current = nextHasOverflow;
      setHasOverflow(nextHasOverflow);
    }
  }, []);

  useLayoutEffect(() => {
    updateOverflow();
  });

  useLayoutEffect(() => {
    const root = rootRef.current;
    const items = itemsRef.current;
    if (!root || !items || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => updateOverflow());
    observer.observe(root);
    observer.observe(items);
    return () => observer.disconnect();
  }, [updateOverflow]);

  const openOverflowMenu = (event: import("react").MouseEvent<HTMLButtonElement>) => {
    const hidden = secondaryItems(itemsRef.current).filter((item) => item.dataset.toolbarCollapsed === "true");
    const items = hidden.map((element, index): AnchoredMenuItem => {
      const disabled = element instanceof HTMLButtonElement && element.disabled || element.getAttribute("aria-disabled") === "true";
      return {
        label: element.dataset.toolbarLabel || element.textContent?.trim() || t("common.v2.toolbar.toolItem", { index: index + 1 }),
        disabled,
        action: () => {
          const button = element instanceof HTMLButtonElement ? element : element.querySelector<HTMLButtonElement>("button");
          (button ?? element).click();
        },
      };
    });
    if (items.length) setMenu({ anchor: menuAnchor(event), items });
  };

  return (
    <div ref={rootRef} className="ui-toolbar" role="toolbar" aria-label={ariaLabel ?? t("common.v2.toolbar.ariaLabel")}>
      <div ref={itemsRef} className="ui-toolbar-items">{children}</div>
      {hasOverflow ? (
        <div ref={moreRef} className="ui-toolbar-more">
          <IconButton icon="more" label={t("common.v2.toolbar.more")} expanded={Boolean(menu)} onClick={openOverflowMenu} />
        </div>
      ) : null}
      {menu ? (
        <AnchoredMenu
          anchor={menu.anchor}
          onClose={() => setMenu(null)}
          label={t("common.v2.toolbar.moreTools")}
          items={menu.items}
        />
      ) : null}
    </div>
  );
}


export function ToolbarSpacer() {
  return <span className="ui-toolbar-spacer" aria-hidden="true" />;
}

export function ToolbarDivider() {
  return <span className="ui-toolbar-divider" aria-hidden="true" />;
}
