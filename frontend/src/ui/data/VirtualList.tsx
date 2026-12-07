import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { ActionButton } from "../buttons";

export interface VirtualListProps<T> {
  items: readonly T[];
  itemHeight: number;
  overscan?: number;
  className?: string;
  role?: string;
  ariaLabel?: string;
  getKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => ReactNode;
  hasMore?: boolean;
  loadingMore?: boolean;
  onEndReached?: () => void;
  endThresholdRows?: number;
  footer?: ReactNode;
}

/**
 * 公共固定行高虚拟滚动与无限加载列表原语（零第三方依赖）：
 * 屏幕上仅挂载可见区间 + 上下 overscan 缓冲行，支持万级数据 60fps 渲染与滚底自动续拉。
 */
export function VirtualList<T>({
  items,
  itemHeight,
  overscan = 10,
  className,
  role,
  ariaLabel,
  getKey,
  renderItem,
  hasMore = false,
  loadingMore = false,
  onEndReached,
  endThresholdRows = 15,
  footer,
}: VirtualListProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const endTriggeredRef = useRef(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) {
        setViewportHeight(el.clientHeight);
      }
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (!loadingMore) {
      endTriggeredRef.current = false;
    }
  }, [loadingMore, items.length]);

  const totalCount = items.length;
  const totalHeight = totalCount * itemHeight;
  const visibleCount = Math.max(1, Math.ceil(viewportHeight / itemHeight));
  const startIndex = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
  const endIndex = Math.min(totalCount, startIndex + visibleCount + overscan * 2);

  const checkEndReached = useCallback(
    (nextScrollTop: number, nextViewportH: number) => {
      if (!hasMore || loadingMore || !onEndReached || endTriggeredRef.current) return;
      const bottomRow = Math.ceil((nextScrollTop + nextViewportH) / itemHeight);
      if (totalCount - bottomRow <= endThresholdRows) {
        endTriggeredRef.current = true;
        onEndReached();
      }
    },
    [hasMore, loadingMore, onEndReached, itemHeight, totalCount, endThresholdRows],
  );

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const vh = el.clientHeight > 0 ? el.clientHeight : viewportHeight;
    setScrollTop(top);
    if (vh !== viewportHeight) setViewportHeight(vh);
    checkEndReached(top, vh);
  }, [viewportHeight, checkEndReached]);

  const visibleItems: ReactNode[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    const item = items[i];
    visibleItems.push(
      <div
        key={getKey(item, i)}
        className="ui-virtual-list-row"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: `${itemHeight}px`,
          transform: `translateY(${i * itemHeight}px)`,
        }}
      >
        {renderItem(item, i)}
      </div>,
    );
  }

  return (
    <div
      ref={containerRef}
      className={["ui-virtual-list", className].filter(Boolean).join(" ")}
      role={role}
      aria-label={ariaLabel}
      onScroll={handleScroll}
    >
      <div style={{ position: "relative", height: `${totalHeight}px`, width: "100%" }}>
        {visibleItems}
      </div>
      {footer}
    </div>
  );
}

/** 表格/自然流列表的滚底无限加载哨兵（IntersectionObserver，滚入视口自动续展下一批）。 */
export function InfiniteSentinel({
  hasMore,
  onLoadMore,
  label,
}: {
  hasMore: boolean;
  onLoadMore: () => void;
  label?: string;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const cbRef = useRef(onLoadMore);
  cbRef.current = onLoadMore;

  useEffect(() => {
    if (!hasMore || typeof IntersectionObserver === "undefined") return;
    const node = ref.current;
    if (!node) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          cbRef.current();
        }
      },
      { rootMargin: "160px" },
    );
    io.observe(node);
    return () => io.disconnect();
  }, [hasMore]);

  if (!hasMore) return null;
  return (
    <div ref={ref} className="ui-infinite-sentinel">
      <ActionButton size="sm" variant="ghost" onClick={onLoadMore}>
        {label || t("common.virtualList.loadMore")}
      </ActionButton>
    </div>
  );
}
