import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { moveWithin } from "./rovingFocus";
import { MorphIcon, Pressable } from "../buttons";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "../overlays";

function useSlidingPill(
  containerRef: { current: HTMLElement | null },
  activeSelector: string,
  measureKey: string,
  scopeKey = "",
): { left: number; width: number; ready: boolean } | null {
  const [pill, setPill] = useState<{ left: number; width: number; ready: boolean } | null>(null);
  const lastScopeRef = useRef(scopeKey);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    const scopeChanged = lastScopeRef.current !== scopeKey;
    lastScopeRef.current = scopeKey;

    const measure = (allowAnimate: boolean) => {
      const target = container.querySelector<HTMLElement>(activeSelector);
      if (!target || target.offsetWidth <= 0) {
        setPill(null);
        return;
      }
      const left = Math.round(target.offsetLeft);
      const width = Math.round(target.offsetWidth);
      setPill((prev) => {
        const ready = allowAnimate && prev !== null && !scopeChanged;
        if (prev && prev.left === left && prev.width === width && prev.ready === ready) return prev;
        return { left, width, ready };
      });
    };

    measure(!scopeChanged);
    const raf = requestAnimationFrame(() => {
      measure(true);
      setPill((prev) => (prev && !prev.ready ? { ...prev, ready: true } : prev));
    });

    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => measure(true));
      ro.observe(container);
      return () => {
        cancelAnimationFrame(raf);
        ro.disconnect();
      };
    }
    return () => cancelAnimationFrame(raf);
  }, [containerRef, activeSelector, measureKey, scopeKey]);

  return pill;
}

export function SegmentedPicker<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = "md",
}: {
  options: { value: T; label: string; count?: number | string }[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
  size?: "sm" | "md";
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  const measureKey = `${value}|${options.map((o) => `${o.value}:${o.label}`).join(",")}`;
  const pill = useSlidingPill(groupRef, '[data-active="true"]', measureKey);

  return (
    <div
      ref={groupRef}
      className="ui-segmented-control"
      data-size={size === "sm" ? "sm" : undefined}
      data-has-pill={pill ? "true" : undefined}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={(event) => {
        moveWithin(event, "[role=tab]");
        if (event.defaultPrevented && document.activeElement instanceof HTMLElement) document.activeElement.click();
      }}
    >
      {pill ? (
        <span
          className="ui-segmented-pill"
          data-ready={pill.ready ? "true" : "false"}
          aria-hidden="true"
          style={{
            transform: `translateX(${pill.left}px)`,
            width: `${pill.width}px`,
          }}
        />
      ) : null}
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <Pressable
            key={opt.value}
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            data-active={active ? "true" : "false"}
            className="ui-segmented-option"
            onClick={() => onChange(opt.value)}
          >
            <span>{opt.label}</span>
            {opt.count !== undefined && opt.count !== "" ? (
              <span className="ui-segmented-count">{opt.count}</span>
            ) : null}
          </Pressable>
        );
      })}
    </div>
  );
}

export function FilterChipBar<T extends string>({
  ariaLabel,
  items,
  value,
  onChange,
  moreItems,
  moreLabel,
}: {
  ariaLabel: string;
  items: { value: T; label: string; count?: number | string }[];
  value: T;
  onChange: (next: T) => void;
  moreItems?: { value: T; label: string; count?: number | string }[];
  moreLabel?: string;
}) {
  const { t } = useI18n();
  const resolvedMoreLabel = moreLabel ?? t("common.filter.more");
  const [anchor, setAnchor] = useState<MenuAnchorPoint | null>(null);
  const [moreHovered, setMoreHovered] = useState(false);
  const activeMoreItem = moreItems?.find((item) => item.value === value);

  return (
    <div className="ui-filter-chip-bar" role="group" aria-label={ariaLabel}>
      {items.map((item) => {
        const active = item.value === value;
        return (
          <Pressable
            key={item.value}
            className="ui-filter-chip"
            data-active={active ? "true" : undefined}
            aria-pressed={active}
            onClick={() => {
              onChange(item.value);
              setAnchor(null);
            }}
          >
            <span>{item.label}</span>
            {item.count !== undefined && item.count !== "" ? (
              <span className="ui-filter-chip-count">{item.count}</span>
            ) : null}
          </Pressable>
        );
      })}
      {moreItems && moreItems.length > 0 ? (
        <div className="ui-filter-more-wrap">
          <Pressable
            className="ui-filter-chip"
            data-active={activeMoreItem ? "true" : undefined}
            aria-expanded={Boolean(anchor)}
            aria-haspopup="menu"
            onMouseEnter={() => setMoreHovered(true)}
            onMouseLeave={() => setMoreHovered(false)}
            onClick={(event) => setAnchor(anchor ? null : menuAnchor(event))}
          >
            <span>{activeMoreItem ? activeMoreItem.label : resolvedMoreLabel}</span>
            {activeMoreItem && activeMoreItem.count !== undefined && activeMoreItem.count !== "" ? (
              <span className="ui-filter-chip-count">{activeMoreItem.count}</span>
            ) : null}
            <MorphIcon name={anchor ? "chevron-down" : "chevron-right"} hovered={moreHovered} />
          </Pressable>
          {anchor ? (
            <AnchoredMenu
              anchor={anchor}
              label={resolvedMoreLabel}
              onClose={() => setAnchor(null)}
              items={moreItems.map((item) => ({
                label: item.label,
                count: item.count,
                checked: item.value === value,
                action: () => onChange(item.value),
              }))}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
