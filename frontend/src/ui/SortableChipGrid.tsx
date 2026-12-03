import { useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { ActionButton } from "./primitives";

export interface SortableChipItem {
  key: string;
  label: string;
  valuePreview: string;
  icon?: ReactNode;
  badge?: string;
}

export interface SortableChipState {
  rows: [string[], string[]];
  hidden: string[];
}

/**
 * 公共拖拽排序与键盘无障碍编排组件（ADR 0033）：
 * 支持行内/跨行与「未显示」区拖放、插入竖线指示、方向键（←→↑↓）调序换行、多步撤销与重置。
 */
export function SortableChipGrid({
  items,
  rows,
  enabledKeys,
  selectedKey,
  showIcons = true,
  surfaceTone = "dark",
  onSelectKey,
  onChange,
  onReset,
  headerSlot,
  detailSlot,
}: {
  items: SortableChipItem[];
  rows: [string[], string[]];
  enabledKeys: string[];
  selectedKey?: string | null;
  showIcons?: boolean;
  surfaceTone?: "dark" | "light";
  onSelectKey?: (key: string | null) => void;
  onChange: (nextRows: [string[], string[]], nextEnabled: string[]) => void;
  onReset: () => void;
  headerSlot?: ReactNode;
  detailSlot?: ReactNode;
}) {
  const { t } = useI18n();
  const [undoStack, setUndoStack] = useState<SortableChipState[]>([]);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{ zone: "0" | "1" | "off"; index: number } | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const itemMap = new Map(items.map((it) => [it.key, it]));
  const enabledSet = new Set(enabledKeys);
  const visibleRow0 = rows[0].filter((k) => enabledSet.has(k) && itemMap.has(k));
  const visibleRow1 = rows[1].filter((k) => enabledSet.has(k) && itemMap.has(k));
  const hiddenKeys = items.map((it) => it.key).filter((k) => !enabledSet.has(k));

  const pushUndo = () => {
    setUndoStack((prev) => [
      ...prev.slice(-19),
      { rows: [[...visibleRow0], [...visibleRow1]], hidden: [...hiddenKeys] },
    ]);
  };

  const applyMove = (key: string, targetZone: "0" | "1" | "off", targetIndex: number) => {
    pushUndo();
    const r0 = visibleRow0.filter((k) => k !== key);
    const r1 = visibleRow1.filter((k) => k !== key);
    const nextOff = new Set(hiddenKeys.filter((k) => k !== key));

    if (targetZone === "off") {
      nextOff.add(key);
    } else if (targetZone === "0") {
      r0.splice(Math.max(0, Math.min(targetIndex, r0.length)), 0, key);
    } else {
      r1.splice(Math.max(0, Math.min(targetIndex, r1.length)), 0, key);
    }
    const nextEnabled = items.map((it) => it.key).filter((k) => !nextOff.has(k));
    const fullRow0 = [...r0];
    const fullRow1 = [...r1, ...Array.from(nextOff).filter((k) => !fullRow0.includes(k))];
    onChange([fullRow0, fullRow1], nextEnabled);
  };

  const handleUndo = () => {
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    setUndoStack((prev) => prev.slice(0, -1));
    const offSet = new Set(last.hidden);
    const nextEnabled = items.map((it) => it.key).filter((k) => !offSet.has(k));
    onChange([last.rows[0], [...last.rows[1], ...last.hidden]], nextEnabled);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, key: string, zone: "0" | "1" | "off", idx: number) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    if (zone === "off") {
      if (e.key === "ArrowUp") applyMove(key, "1", visibleRow1.length);
    } else {
      const list = zone === "0" ? visibleRow0 : visibleRow1;
      if (e.key === "ArrowLeft" && idx > 0) applyMove(key, zone, idx - 1);
      else if (e.key === "ArrowRight" && idx < list.length - 1) applyMove(key, zone, idx + 1);
      else if (e.key === "ArrowUp" && zone === "1") applyMove(key, "0", visibleRow0.length);
      else if (e.key === "ArrowDown") {
        if (zone === "0") applyMove(key, "1", visibleRow1.length);
        else applyMove(key, "off", hiddenKeys.length);
      }
    }
    requestAnimationFrame(() => {
      gridRef.current?.querySelector<HTMLElement>(`[data-chip-key="${key}"]`)?.focus();
    });
  };

  const onZoneDragOver = (e: DragEvent<HTMLDivElement>, zone: "0" | "1" | "off", list: string[]) => {
    if (!dragKey) return;
    e.preventDefault();
    const chips = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-chip-key]"));
    let insertAt = list.length;
    for (let i = 0; i < chips.length; i++) {
      const rect = chips[i].getBoundingClientRect();
      if (e.clientY < rect.top) {
        insertAt = i;
        break;
      }
      if (e.clientY >= rect.top && e.clientY <= rect.bottom && e.clientX < rect.left + rect.width / 2) {
        insertAt = i;
        break;
      }
    }
    setDropHint({ zone, index: insertAt });
  };

  const renderZone = (zone: "0" | "1" | "off", label: string, keys: string[]) => (
    <div
      key={zone}
      className="sortable-zone"
      data-zone={zone}
      data-over={dropHint?.zone === zone ? "true" : undefined}
      role="list"
      aria-label={label}
      onDragOver={(e) => onZoneDragOver(e, zone, keys)}
      onDragLeave={() => setDropHint((cur) => (cur?.zone === zone ? null : cur))}
      onDrop={(e) => {
        e.preventDefault();
        if (dragKey) applyMove(dragKey, zone, dropHint?.zone === zone ? dropHint.index : keys.length);
        setDragKey(null);
        setDropHint(null);
      }}
    >
      <span className="sortable-zone-label">{label}</span>
      {keys.map((key, idx) => {
        const meta = itemMap.get(key);
        if (!meta) return null;
        const selected = selectedKey === key;
        return (
          <span key={key} className="sortable-chip-slot" role="listitem">
            {dropHint?.zone === zone && dropHint.index === idx ? <span className="sortable-insert-bar" aria-hidden="true" /> : null}
            <button
              type="button"
              data-chip-key={key}
              draggable
              aria-pressed={selected}
              className="sortable-chip ctrl-focus"
              data-selected={selected ? "true" : undefined}
              data-dragging={dragKey === key ? "true" : undefined}
              onDragStart={(e) => {
                setDragKey(key);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", key);
              }}
              onDragEnd={() => {
                setDragKey(null);
                setDropHint(null);
              }}
              onClick={() => onSelectKey?.(selected ? null : key)}
              onKeyDown={(e) => handleKeyDown(e, key, zone, idx)}
            >
              {showIcons && meta.icon ? <span className="sortable-chip-icon">{meta.icon}</span> : null}
              <span>{meta.label}</span>
              <span className="sortable-chip-val tabular-nums">{meta.valuePreview}</span>
              {meta.badge ? <span className="slot-role-pill">{meta.badge}</span> : null}
            </button>
          </span>
        );
      })}
      {dropHint?.zone === zone && dropHint.index >= keys.length ? <span className="sortable-insert-bar" aria-hidden="true" /> : null}
      {zone === "off" && keys.length === 0 ? (
        <span className="collection-note">{t("common.chipGrid.hiddenEmptyHint")}</span>
      ) : null}
    </div>
  );

  return (
    <div ref={gridRef} className="sortable-editor-root">
      <div className="toolbar-row sortable-editor-head">
        {headerSlot}
        <span className="toolbar-spacer" />
        <ActionButton size="sm" disabled={undoStack.length === 0} onClick={handleUndo}>
          {t("common.chipGrid.undo")}
        </ActionButton>
        <ActionButton size="sm" onClick={() => { pushUndo(); onReset(); }}>
          {t("common.chipGrid.reset")}
        </ActionButton>
      </div>
      <div className="collection-note">
        {t("common.chipGrid.help")}
      </div>
      <div className="sortable-preview-box" data-tone={surfaceTone}>
        {renderZone("0", t("common.chipGrid.row1"), visibleRow0)}
        {renderZone("1", t("common.chipGrid.row2"), visibleRow1)}
      </div>
      {renderZone("off", t("common.chipGrid.hidden"), hiddenKeys)}
      {detailSlot}
    </div>
  );
}
