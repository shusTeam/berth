import { useEffect, useMemo, useRef, useState } from "react";
import { MorphIcon } from "../../ui/buttons";
import { TextField } from "../../ui/form";
import { EmptyState, OverlayDialog } from "../../ui/overlays";
import { StatusBadge } from "../../ui/readouts";
import { filterSpotlightItems, getCommandGroupLabel, type SpotlightItem } from "./spotlightItems";
import { useI18n } from "../../i18n";

export interface CommandPaletteState {
  open: boolean;
  /** 每次「打开」动作递增：即使面板已打开也触发查询与选中复位（与原 App.tsx 行为一致）。 */
  openNonce: number;
  openPalette: () => void;
  closePalette: () => void;
  togglePalette: () => void;
}

/** Ctrl+K 命令面板的开关状态（打开时复位查询与选中是由组件内部 effect 保证）。 */
export function useCommandPaletteState(): CommandPaletteState {
  const [open, setOpen] = useState(false);
  const [openNonce, setOpenNonce] = useState(0);
  return {
    open,
    openNonce,
    openPalette: () => {
      setOpenNonce((n) => n + 1);
      setOpen(true);
    },
    closePalette: () => setOpen(false),
    togglePalette: () =>
      setOpen((prev) => {
        if (!prev) setOpenNonce((n) => n + 1);
        return !prev;
      }),
  };
}

/**
 * 命令面板浮层：内部自持查询串、选中下标、键盘导航与滚动跟随；
 * allItems 由 App 在面板打开时用 buildSpotlightItems 构建（关闭时传空数组）。
 */
export function CommandPalette({
  open,
  openNonce,
  onClose,
  allItems,
  modPrefix,
}: {
  open: boolean;
  openNonce: number;
  onClose: () => void;
  allItems: SpotlightItem[];
  modPrefix: string;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setIndex(0);
    }
  }, [open, openNonce]);

  const items = useMemo(() => (open ? filterSpotlightItems(allItems, query) : []), [allItems, query, open]);

  const clampedIndex = items.length > 0 ? Math.min(index, items.length - 1) : 0;

  useEffect(() => {
    setIndex(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) return undefined;
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const activeNode = listRef.current?.querySelector<HTMLElement>(`[data-palette-index="${clampedIndex}"]`);
    activeNode?.scrollIntoView?.({ block: "nearest" });
  }, [clampedIndex, open]);

  const executeItem = (item: SpotlightItem | undefined) => {
    if (!item) return;
    onClose();
    setQuery("");
    item.action();
  };

  return (
    <OverlayDialog open={open} label={t("settings.palette.dialogLabel")} dialogClassName="command-palette-dialog" onCancel={onClose}>
      <div
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setIndex((prev) => (items.length > 0 ? (prev + 1) % items.length : 0));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setIndex((prev) => (items.length > 0 ? (prev - 1 + items.length) % items.length : 0));
          } else if (e.key === "Enter") {
            e.preventDefault();
            executeItem(items[clampedIndex]);
          }
        }}
      >
        <div className="command-palette-input-wrap">
          <MorphIcon name="search" />
          <TextField
            ref={inputRef}
            type="text"
            className="command-palette-input"
            aria-label={t("settings.palette.inputAria")}
            placeholder={t("settings.palette.inputPlaceholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd className="kbd-hint">Esc</kbd>
        </div>

        <div ref={listRef} className="command-palette-list" role="listbox" aria-label={t("settings.palette.listAria")}>
          {items.length === 0 ? (
            <EmptyState
              summary={t("settings.palette.empty", { query })}
              actionLabel={query ? t("settings.common.clearSearch") : undefined}
              onAction={query ? () => setQuery("") : undefined}
            />
          ) : (
            items.map((it, idx) => {
              const showGroup = idx === 0 || items[idx - 1].group !== it.group;
              const isActive = idx === clampedIndex;
              return (
                <div key={it.id}>
                  {showGroup ? <div className="command-palette-group">{getCommandGroupLabel(it.group)}</div> : null}
                  <div
                    role="option"
                    aria-selected={isActive}
                    data-palette-index={idx}
                    data-active={isActive ? "true" : undefined}
                    className="command-palette-item"
                    onMouseEnter={() => setIndex(idx)}
                    onClick={() => executeItem(it)}
                  >
                    <StatusBadge tone={it.tone} label={it.badge} />
                    <div className="command-palette-main">
                      <div className="command-palette-title">{it.title}</div>
                      <div className="command-palette-sub">{it.subtitle}</div>
                    </div>
                    <div className="command-palette-right">
                      {it.shortcut ? <kbd className="menu-kbd">{it.shortcut}</kbd> : null}
                      {isActive ? <span className="command-palette-action">↵ {it.actionHint ?? t("settings.palette.hintExec")}</span> : null}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="command-palette-foot">
          <div className="command-palette-hints">
            <span className="command-palette-hint-item">
              <kbd className="menu-kbd">↑↓</kbd> {t("settings.palette.footSelect")}
            </span>
            <span className="command-palette-hint-item">
              <kbd className="menu-kbd">↵</kbd> {t("settings.palette.footRun")}
            </span>
            <span className="command-palette-hint-item">
              <kbd className="menu-kbd">{modPrefix}1–9</kbd> {t("settings.palette.footJump")}
            </span>
          </div>
          <span className="tabular-nums">{t("settings.palette.footCount", { count: items.length })}</span>
        </div>
      </div>
    </OverlayDialog>
  );
}
