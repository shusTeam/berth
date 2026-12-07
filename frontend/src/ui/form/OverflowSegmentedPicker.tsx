import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { MorphIcon, Pressable } from "../buttons";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "../overlays";
import { SegmentedPicker } from "./SegmentedFilter";

interface OverflowLayout {
  key: string;
  visible: number[];
  hidden: number[];
}

function sameLayout(a: OverflowLayout | null, key: string, visible: number[], hidden: number[]): boolean {
  return Boolean(a && a.key === key && a.visible.join(",") === visible.join(",") && a.hidden.join(",") === hidden.join(","));
}

/**
 * 溢出收起的分段选择器：宽度不足时保留选中项与能放下的前几项，
 * 其余收进「更多」下拉；选中项若被收起则替换显示在可见区末位。
 * 用隐藏测量副本 + ResizeObserver 测量，不加定时器。
 * 可用宽度按「组件左缘 → 父元素内容区右缘」计算，因此应作为父行内最后一个元素使用。
 * count 会拼进页签文本（与菜单计数一致），不单独渲染计数徽章。
 */
export function OverflowSegmentedPicker<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = "md",
  moreLabel,
  className,
}: {
  options: { value: T; label: string; count?: number | string }[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
  size?: "sm" | "md";
  moreLabel?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const resolvedMoreLabel = moreLabel ?? t("common.v2.toolbar.more");
  const containerRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<OverflowLayout | null>(null);
  const [anchor, setAnchor] = useState<MenuAnchorPoint | null>(null);

  const tabsKey = options.map((t) => `${t.value}:${t.label}:${String(t.count ?? "")}`).join("|");

  useLayoutEffect(() => {
    const container = containerRef.current;
    const measure = measureRef.current;
    // 就近取父元素作可用宽度参照：不能用父级 ref 下传（子级 layout effect 先于父级 ref 挂载，首测会拿到 null）。
    const mid = container?.parentElement;
    if (!container || !measure || !mid) return undefined;

    const compute = () => {
      const control = measure.querySelector<HTMLElement>(".ui-segmented-control");
      const moreCopy = measure.querySelector<HTMLElement>(".ui-overflow-segmented-more");
      if (!control || !moreCopy) return;
      const buttons = Array.from(control.querySelectorAll<HTMLElement>("[role=tab]"));
      if (buttons.length !== options.length || buttons.length === 0) return;

      const midRect = mid.getBoundingClientRect();
      const contRect = container.getBoundingClientRect();
      const midStyle = getComputedStyle(mid);
      const midPaddingRight = parseFloat(midStyle.paddingRight) || 0;
      const midGap = parseFloat(midStyle.columnGap) || 0;
      let trailingW = 0;
      let sib = container.nextElementSibling as HTMLElement | null;
      while (sib) {
        const sibW = sib.getBoundingClientRect().width;
        if (sibW > 0) trailingW += sibW + midGap;
        sib = sib.nextElementSibling as HTMLElement | null;
      }
      // 可用宽度 = 父元素内容区右缘减去同排后置按钮与页签区左缘。
      const avail = midRect.right - midPaddingRight - trailingW - contRect.left - 1;

      const controlStyle = getComputedStyle(control);
      const padX = (parseFloat(controlStyle.paddingLeft) || 0) + (parseFloat(controlStyle.paddingRight) || 0);
      const gap = parseFloat(controlStyle.columnGap) || 0;
      const contGap = parseFloat(getComputedStyle(container).columnGap) || 0;
      const widths = buttons.map((btn) => btn.getBoundingClientRect().width);
      const moreWidth = moreCopy.getBoundingClientRect().width;

      const n = widths.length;
      const all = Array.from({ length: n }, (_, i) => i);
      const widthOf = (indices: number[]) =>
        indices.length === 0 ? 0 : padX + indices.reduce((sum, i) => sum + widths[i], 0) + gap * (indices.length - 1);
      // 预算 b 内从头能放下几个（含内边距与项间缝隙）。
      const fitLeading = (b: number) => {
        let used = padX;
        let count = 0;
        for (let i = 0; i < n; i += 1) {
          const need = widths[i] + (count > 0 ? gap : 0);
          if (used + need <= b) {
            used += need;
            count += 1;
          } else {
            break;
          }
        }
        return count;
      };

      let visible: number[];
      if (widthOf(all) <= avail) {
        visible = all;
      } else {
        const budget = avail - moreWidth - contGap;
        const activeIdx = options.findIndex((t) => t.value === value);
        const count = fitLeading(budget);
        if (activeIdx >= 0 && activeIdx < count) {
          visible = all.slice(0, count);
        } else if (activeIdx >= 0) {
          // 选中项会被收起时，为其在可见区末位预留宽度，前导项重新计算。
          const leading = fitLeading(budget - widths[activeIdx] - gap);
          visible = [...all.slice(0, leading), activeIdx];
        } else {
          visible = all.slice(0, count);
        }
      }
      const visibleSet = new Set(visible);
      const hidden = all.filter((i) => !visibleSet.has(i));
      setLayout((prev) => (sameLayout(prev, tabsKey, visible, hidden) ? prev : { key: tabsKey, visible, hidden }));
    };

    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(mid);
    ro.observe(measure);
    let sib = container.nextElementSibling;
    while (sib) {
      ro.observe(sib);
      sib = sib.nextElementSibling;
    }
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabsKey, value, options]);

  // 页签集切换后的首帧丢弃旧布局（layout effect 会在绘制前重算），避免索引越界。
  const validLayout = layout && layout.key === tabsKey ? layout : null;
  const visibleIndices = validLayout ? validLayout.visible : options.map((_, i) => i);
  const hiddenIndices = validLayout ? validLayout.hidden : [];
  const displayLabel = (t: { label: string; count?: number | string }) =>
    t.count !== undefined && t.count !== "" && t.count !== 0 ? `${t.label} ${t.count}` : t.label;
  const allOptions = options.map((t) => ({ value: t.value, label: displayLabel(t) }));
  const visibleOptions = visibleIndices.map((i) => allOptions[i]);

  return (
    <div className={["ui-overflow-segmented", className].filter(Boolean).join(" ")} ref={containerRef}>
      <div className="ui-overflow-segmented-measure" aria-hidden="true" inert ref={measureRef}>
        <SegmentedPicker size={size} ariaLabel="" value={value} onChange={() => undefined} options={allOptions} />
        <Pressable className="ui-overflow-segmented-more" tabIndex={-1}>
          <MorphIcon name="more" />
          <span>{resolvedMoreLabel}</span>
        </Pressable>
      </div>
      <SegmentedPicker size={size} ariaLabel={ariaLabel} value={value} onChange={onChange} options={visibleOptions} />
      {hiddenIndices.length > 0 ? (
        <Pressable
          className="ui-overflow-segmented-more"
          aria-haspopup="menu"
          aria-expanded={Boolean(anchor)}
          data-open={anchor ? "true" : undefined}
          onClick={(event) => setAnchor(anchor ? null : menuAnchor(event))}
        >
          <MorphIcon name="more" />
          <span>{resolvedMoreLabel}</span>
        </Pressable>
      ) : null}
      {anchor ? (
        <AnchoredMenu
          anchor={anchor}
          label={`${ariaLabel}${resolvedMoreLabel}`}
          onClose={() => setAnchor(null)}
          items={hiddenIndices.map((i) => ({
            label: options[i].label,
            count: options[i].count,
            action: () => onChange(options[i].value),
          }))}
        />
      ) : null}
    </div>
  );
}
