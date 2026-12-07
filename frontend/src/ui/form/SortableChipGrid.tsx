import { useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { ActionButton, Pressable } from "../buttons";
import { Tooltip } from "../overlays";
import { useI18n } from "../../i18n";

export interface SortableChipItem {
  key: string;
  label: string;
  valuePreview: string;
  icon?: ReactNode;
  badge?: string;
  group?: "hardware" | "dev";
  unavailableHint?: string;
}

export interface SortableChipState {
  rows: [string[], string[]];
  order: string[];
  hidden: string[];
}

type ZoneID = "0" | "1" | "bar" | "off";

/**
 * 公共拖拽排序与键盘无障碍编排组件（ADR 0033）：
 * 支持双行网格（Windows）与单行横向顺序（macOS）两种模式，
 * 包含拖放、插入竖线指示、方向键调序/隐显、多步撤销与重置。
 */
export function SortableChipGrid({
  items,
  rows,
  order,
  enabledKeys,
  selectedKey,
  showIcons = true,
  surfaceTone = "dark",
  mode = "two-row",
  showLogoPreview = false,
  logoPreview,
  bannerNote,
  onSelectKey,
  onChange,
  onOrderChange,
  onReset,
  headerSlot,
  detailSlot,
}: {
  items: SortableChipItem[];
  rows: [string[], string[]];
  order?: string[];
  enabledKeys: string[];
  selectedKey?: string | null;
  showIcons?: boolean;
  surfaceTone?: "dark" | "light";
  mode?: "two-row" | "single-row";
  showLogoPreview?: boolean;
  logoPreview?: ReactNode;
  bannerNote?: string;
  onSelectKey?: (key: string | null) => void;
  onChange: (nextRows: [string[], string[]], nextEnabled: string[]) => void;
  onOrderChange?: (nextOrder: string[], nextEnabled: string[]) => void;
  onReset: () => void;
  headerSlot?: ReactNode;
  detailSlot?: ReactNode;
}) {
  const { t } = useI18n();
  const [undoStack, setUndoStack] = useState<SortableChipState[]>([]);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{ zone: ZoneID; index: number } | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const itemMap = new Map(items.map((it) => [it.key, it]));
  const enabledSet = new Set(enabledKeys);
  const visibleRow0 = rows[0].filter((k) => enabledSet.has(k) && itemMap.has(k));
  const visibleRow1 = rows[1].filter((k) => enabledSet.has(k) && itemMap.has(k));

  const rawOrder = order && order.length > 0 ? order : [...rows[0], ...rows[1]];
  const visibleOrder: string[] = [];
  const seenVisible = new Set<string>();
  for (const k of rawOrder) {
    if (enabledSet.has(k) && itemMap.has(k) && !seenVisible.has(k)) {
      seenVisible.add(k);
      visibleOrder.push(k);
    }
  }
  for (const it of items) {
    if (enabledSet.has(it.key) && !seenVisible.has(it.key)) {
      seenVisible.add(it.key);
      visibleOrder.push(it.key);
    }
  }

  const hiddenKeys = items.map((it) => it.key).filter((k) => !enabledSet.has(k));

  const pushUndo = () => {
    setUndoStack((prev) => [
      ...prev.slice(-19),
      { rows: [[...visibleRow0], [...visibleRow1]], order: [...visibleOrder], hidden: [...hiddenKeys] },
    ]);
  };

  const applyMove = (key: string, targetZone: ZoneID, targetIndex: number) => {
    pushUndo();
    if (mode === "single-row") {
      const nextBar = visibleOrder.filter((k) => k !== key);
      const nextOff = new Set(hiddenKeys.filter((k) => k !== key));
      if (targetZone === "off") {
        nextOff.add(key);
      } else {
        nextBar.splice(Math.max(0, Math.min(targetIndex, nextBar.length)), 0, key);
      }
      const hiddenTail = items.map((it) => it.key).filter((k) => nextOff.has(k));
      onOrderChange?.([...nextBar, ...hiddenTail], nextBar);
      return;
    }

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
    if (mode === "single-row") {
      const tail = last.hidden.filter((k) => !last.order.includes(k));
      onOrderChange?.([...last.order, ...tail], [...last.order]);
      return;
    }
    const offSet = new Set(last.hidden);
    const nextEnabled = items.map((it) => it.key).filter((k) => !offSet.has(k));
    onChange([last.rows[0], [...last.rows[1], ...last.hidden]], nextEnabled);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, key: string, zone: ZoneID, idx: number) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    if (mode === "single-row") {
      if (zone === "off") {
        if (e.key === "ArrowUp") applyMove(key, "bar", visibleOrder.length);
      } else {
        if (e.key === "ArrowLeft" && idx > 0) applyMove(key, "bar", idx - 1);
        else if (e.key === "ArrowRight" && idx < visibleOrder.length - 1) applyMove(key, "bar", idx + 1);
        else if (e.key === "ArrowDown") applyMove(key, "off", hiddenKeys.length);
      }
    } else {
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
    }
    requestAnimationFrame(() => {
      gridRef.current?.querySelector<HTMLElement>(`[data-chip-key="${key}"]`)?.focus();
    });
  };

  const onZoneDragOver = (e: DragEvent<HTMLDivElement>, zone: ZoneID, list: string[]) => {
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

  const renderZone = (zone: ZoneID, label: string, keys: string[]) => (
    <div
      key={zone}
      className="ui-sortable-zone"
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
      <span className="ui-sortable-zone-label">{label}</span>
      {zone === "bar" && showLogoPreview ? (
        <span className="ui-sortable-logo-pill" aria-hidden="true">
          {logoPreview ?? "Berth"}
        </span>
      ) : null}
      {keys.map((key, idx) => {
        const meta = itemMap.get(key);
        if (!meta) return null;
        const prevMeta = idx > 0 ? itemMap.get(keys[idx - 1]) : undefined;
        const groupSwitch =
          zone === "bar" &&
          Boolean(prevMeta?.group && meta.group && prevMeta.group !== meta.group);
        const selected = selectedKey === key;
        const btn = (
          <Pressable
            data-chip-key={key}
            draggable
            aria-pressed={selected}
            className="ui-sortable-chip"
            data-selected={selected ? "true" : undefined}
            data-dragging={dragKey === key ? "true" : undefined}
            data-unavailable={meta.unavailableHint ? "true" : undefined}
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
            {showIcons && meta.icon ? <span className="ui-sortable-chip-icon">{meta.icon}</span> : null}
            <span>{meta.label}</span>
            <span className="ui-sortable-chip-val tabular-nums">{meta.valuePreview}</span>
            {meta.badge ? <span className="ui-sortable-badge">{meta.badge}</span> : null}
          </Pressable>
        );
        return (
          <span key={key} className="ui-sortable-chip-slot" role="listitem">
            {groupSwitch ? <span className="ui-sortable-group-divider" aria-hidden="true" /> : null}
            {dropHint?.zone === zone && dropHint.index === idx ? <span className="ui-sortable-insert-bar" aria-hidden="true" /> : null}
            {meta.unavailableHint ? <Tooltip label={meta.unavailableHint}>{btn}</Tooltip> : btn}
          </span>
        );
      })}
      {dropHint?.zone === zone && dropHint.index >= keys.length ? <span className="ui-sortable-insert-bar" aria-hidden="true" /> : null}
      {zone === "bar" && keys.length === 0 ? (
        <span className="ui-sortable-note">{t("common.v2.chipGrid.barEmptyHint")}</span>
      ) : null}
      {zone === "off" && keys.length === 0 ? (
        <span className="ui-sortable-note">{t("common.chipGrid.hiddenEmptyHint")}</span>
      ) : null}
    </div>
  );

  return (
    <div ref={gridRef} className="ui-sortable-editor-root">
      <div className="ui-sortable-editor-head">
        {headerSlot}
        <span className="ui-sortable-head-spacer" />
        <ActionButton size="sm" disabled={undoStack.length === 0} onClick={handleUndo}>
          {t("common.chipGrid.undo")}
        </ActionButton>
        <ActionButton size="sm" onClick={() => { pushUndo(); onReset(); }}>
          {t("common.chipGrid.reset")}
        </ActionButton>
      </div>
      <div className="ui-sortable-note">
        {mode === "single-row"
          ? t("common.v2.chipGrid.helpSingleRow")
          : t("common.v2.chipGrid.helpTwoRow")}
      </div>
      {bannerNote ? <div className="ui-sortable-note">{bannerNote}</div> : null}
      <div className="ui-sortable-preview-box" data-tone={surfaceTone}>
        {mode === "single-row" ? (
          renderZone("bar", t("settings.monitor.menuBar"), visibleOrder)
        ) : (
          <>
            {renderZone("0", t("common.chipGrid.row1"), visibleRow0)}
            {renderZone("1", t("common.chipGrid.row2"), visibleRow1)}
          </>
        )}
      </div>
      {renderZone("off", t("common.chipGrid.hidden"), hiddenKeys)}
      {detailSlot}
    </div>
  );
}
