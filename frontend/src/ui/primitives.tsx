import { Activity, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { HeaderSummary } from "../api/types";
import {
  berthApi, classifyError, closeToolWindow, currentToolSession, detectClientPlatform, dockToolWindowToMain, getToolWindowState,
  minimiseToolWindow, onDesktopEvent, setToolWindowPinned, toggleToolWindowMaximise,
  type DockBackPayload, type StructuredUIError, type ToolWindowState,
} from "../api/client";
import { formatAbsoluteTime, formatRelativeTime, shortenMiddlePath } from "../api/viewModels";
import { t, useI18n, type LocalePref } from "../i18n";
import { moveWithin } from "./useChartPreview";
import { useDialogFocus } from "./useDialogFocus";
import { InlineCollapse, TextField } from "./controls";
import { MorphIcon, type IconName } from "./MorphIcon";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "./AnchoredMenu";
import { prefersReducedMotion, usePresence } from "./usePresence";
import { MOTION_MS } from "./designTokens";
import { getCopyFailedText, useCopy } from "./useCopy";
import { CopyPill } from "./CopyPill";
import { Tooltip, useTooltip, type TooltipOptions } from "./useTooltip";
export { Tooltip };

export { usePresence };

export function ViewStage({
  activeKey,
  className,
  children,
}: {
  activeKey: string;
  className?: string;
  children: ReactNode;
}) {
  const [stage, setStage] = useState(() => ({ active: activeKey, previous: null as string | null, visited: [activeKey] }));
  const committed = useRef(new Map<string, ReactNode>());
  useLayoutEffect(() => {
    committed.current.set(activeKey, children);
  }, [activeKey, children]);
  useLayoutEffect(() => {
    if (stage.active === activeKey) return;
    setStage((current) => ({
      active: activeKey,
      previous: prefersReducedMotion() ? null : current.active,
      visited: current.visited.includes(activeKey) ? current.visited : [...current.visited, activeKey],
    }));
  }, [activeKey, stage.active]);
  useEffect(() => {
    if (!stage.previous) return;
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const previousKey = stage.previous;
    const finish = () => setStage((current) => current.previous === previousKey ? { ...current, previous: null } : current);
    const timer = window.setTimeout(finish, MOTION_MS.exit);
    media?.addEventListener?.("change", finish);
    return () => {
      window.clearTimeout(timer);
      media?.removeEventListener?.("change", finish);
    };
  }, [stage]);
  return (
    <div className="view-stage">
      {(stage.visited.includes(activeKey) ? stage.visited : [...stage.visited, activeKey]).map((key) => {
        const active = key === activeKey;
        const exiting = !active && key === stage.previous;
        return (
          <Activity key={key} mode={active || exiting ? "visible" : "hidden"}>
            <div
              className={className}
              data-view-stage={active ? "active" : exiting ? "exit" : "hidden"}
              aria-hidden={!active}
              inert={!active}
            >
              {active ? children : committed.current.get(key)}
            </div>
          </Activity>
        );
      })}
    </div>
  );
}

export type WorkspaceKey = "overview" | "projects" | "machine" | "hosts" | "space" | "env" | "plugins" | "settings" | "activity";
export type ThemeMode = "light" | "dark" | "system";
export type BadgeTone = "ok" | "starting" | "warn" | "danger" | "drift" | "info" | "neutral";
export type TagTone = "neutral" | "muted" | "accent" | "indigo" | "teal";

export interface NavSubItem {
  key: string;
  label: string;
  badge?: string | number;
  count?: number;
  active: boolean;
  onSelect: () => void;
}

export interface TitleBreadcrumb {
  parentLabel?: string;
  onParentClick?: () => void;
  currentLabel: string;
  subtitleHint?: string;
  statusTone?: BadgeTone;
  statusText?: string;
}

export function getWorkspaceTitle(key: WorkspaceKey): string {
  switch (key) {
    case "overview":
      return t("common.workspace.overview");
    case "projects":
      return t("common.workspace.projects");
    case "machine":
      return t("common.workspace.machine");
    case "hosts":
      return t("common.workspace.hosts");
    case "space":
      return t("common.workspace.space");
    case "env":
      return t("common.workspace.env");
    case "plugins":
      return t("common.workspace.plugins");
    case "settings":
      return t("common.workspace.settings");
    case "activity":
      return t("common.workspace.activity");
  }
}

const MAC_SPINNER_PETALS = Array.from({ length: 12 }, (_, idx) => ({
  angle: idx * 30,
  opacity: Number((0.14 + (idx / 11) * 0.86).toFixed(2)),
}));

/** macOS 原生 12 瓣放射状菊花加载指示器（NSProgressIndicator 风格）。 */
export function MacSpinner({ className }: { className?: string }) {
  return (
    <svg
      className={["mac-spinner", className].filter(Boolean).join(" ")}
      viewBox="0 0 18 18"
      aria-hidden="true"
    >
      {MAC_SPINNER_PETALS.map((petal) => (
        <line
          key={petal.angle}
          x1="9"
          y1="2.2"
          x2="9"
          y2="5.4"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          opacity={petal.opacity}
          transform={`rotate(${petal.angle} 9 9)`}
        />
      ))}
    </svg>
  );
}

export function IconButton({
  icon,
  label,
  shortcut,
  tooltipPlacement,
  disabled,
  busy,
  spinning,
  pressed,
  expanded,
  onClick,
}: {
  icon: IconName;
  label: string;
  shortcut?: string;
  tooltipPlacement?: TooltipOptions["placement"];
  disabled?: boolean;
  busy?: boolean;
  spinning?: boolean;
  pressed?: boolean;
  expanded?: boolean;
  onClick: (event: import("react").MouseEvent<HTMLButtonElement>) => void;
}) {
  const tip = useTooltip<HTMLButtonElement>(label, disabled, { shortcut, placement: tooltipPlacement });
  const rotateRefresh = icon === "refresh" && Boolean(busy || spinning);

  return (
    <>
      <button
        ref={tip.ref}
        type="button"
        className="icon-btn ctrl-focus"
        data-active={pressed ? "true" : undefined}
        aria-label={label}
        aria-pressed={pressed}
        aria-expanded={expanded}
        disabled={disabled}
        aria-disabled={busy || undefined}
        aria-busy={busy || spinning || undefined}
        {...tip.bind}
        onClick={(event) => {
          if (!busy) onClick(event);
        }}
      >
        {busy && icon !== "refresh" ? (
          <MacSpinner className="btn-spinner" />
        ) : (
          <span className="icon-spin-wrap" data-spinning={rotateRefresh ? "true" : undefined}>
            <MorphIcon name={icon} hovered={tip.engaged && !rotateRefresh} />
          </span>
        )}
      </button>
      {tip.node}
    </>
  );
}

export function ActionButton({
  children,
  icon,
  variant = "secondary",
  size = "md",
  disabled,
  disabledReason,
  busy,
  onClick,
  title,
  shortcut,
  expanded,
}: {
  children: ReactNode;
  icon?: IconName;
  variant?: "primary" | "secondary" | "danger" | "danger-solid" | "ghost";
  size?: "sm" | "md";
  disabled?: boolean;
  /** 当按钮因安全护栏或前置条件置灰时，悬停展示拦截原因。 */
  disabledReason?: string;
  busy?: boolean;
  onClick?: () => void;
  title?: string;
  shortcut?: string;
  expanded?: boolean;
}) {
  const effectiveTip = disabled ? (disabledReason ?? title) : title;
  const tip = useTooltip<HTMLButtonElement>(effectiveTip, Boolean(disabled), { shortcut });
  const cls = [
    "btn",
    "ctrl-focus",
    variant === "primary"
      ? "btn-primary"
      : variant === "danger"
        ? "btn-danger"
        : variant === "danger-solid"
          ? "btn-danger-solid"
          : variant === "ghost"
            ? "btn-ghost"
            : "",
    size === "sm" ? "btn-sm" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const btnEl = (
    <button
      ref={disabled ? undefined : tip.ref}
      type="button"
      className={cls}
      disabled={disabled}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      aria-expanded={expanded}
      {...(disabled ? {} : tip.bind)}
      onClick={() => {
        if (!busy && onClick) onClick();
      }}
    >
      {busy ? (
        <MacSpinner className="btn-spinner" />
      ) : icon ? (
        <MorphIcon name={icon} hovered={!disabled && tip.engaged} />
      ) : null}
      <span>{children}</span>
    </button>
  );

  if (disabled && effectiveTip) {
    return (
      <Tooltip label={effectiveTip} shortcut={shortcut} className="btn-disabled-tip-wrap">
        {btnEl}
      </Tooltip>
    );
  }

  return (
    <>
      {btnEl}
      {tip.node}
    </>
  );
}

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
  options: { value: T; label: string }[];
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
      className="segmented-control"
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
          className="sliding-pill-thumb"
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
          <button
            key={opt.value}
            type="button"
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            data-active={active ? "true" : "false"}
            className="segmented-option ctrl-focus"
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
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
  const effectiveMoreLabel = moreLabel ?? t("common.filter.more");
  const [anchor, setAnchor] = useState<MenuAnchorPoint | null>(null);
  const [moreHovered, setMoreHovered] = useState(false);
  const activeMoreItem = moreItems?.find((item) => item.value === value);

  return (
    <div className="filter-chip-bar" role="group" aria-label={ariaLabel}>
      {items.map((item) => {
        const active = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            className="filter-chip ctrl-focus"
            data-active={active ? "true" : undefined}
            aria-pressed={active}
            onClick={() => {
              onChange(item.value);
              setAnchor(null);
            }}
          >
            <span>{item.label}</span>
            {item.count !== undefined && item.count !== "" ? (
              <span className="filter-chip-count tabular-nums">{item.count}</span>
            ) : null}
          </button>
        );
      })}
      {moreItems && moreItems.length > 0 ? (
        <div className="filter-more-wrap">
          <button
            type="button"
            className="filter-chip ctrl-focus"
            data-active={activeMoreItem ? "true" : undefined}
            aria-expanded={Boolean(anchor)}
            aria-haspopup="menu"
            onMouseEnter={() => setMoreHovered(true)}
            onMouseLeave={() => setMoreHovered(false)}
            onClick={(event) => setAnchor(anchor ? null : menuAnchor(event))}
          >
            <span>{activeMoreItem ? activeMoreItem.label : effectiveMoreLabel}</span>
            {activeMoreItem && activeMoreItem.count !== undefined && activeMoreItem.count !== "" ? (
              <span className="filter-chip-count tabular-nums">{activeMoreItem.count}</span>
            ) : null}
            <MorphIcon name={anchor ? "chevron-down" : "chevron-right"} hovered={moreHovered} />
          </button>
          {anchor ? (
            <AnchoredMenu
              anchor={anchor}
              label={effectiveMoreLabel}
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

export function MeterRow({
  label,
  pct,
  valueText,
  tone,
}: {
  label: string;
  pct: number;
  valueText: string;
  tone?: "accent" | "ok" | "warn" | "danger";
}) {
  const safePct = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  const resolvedTone = tone ?? (safePct >= 95 ? "danger" : safePct >= 85 ? "warn" : "accent");
  return (
    <div className="meter-row">
      <span className="meter-label">{label}</span>
      <div
        className="meter-track"
        role="progressbar"
        aria-label={label}
        aria-valuenow={Math.round(safePct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span className="meter-fill" data-tone={resolvedTone} style={{ transform: `translateX(${(safePct - 100).toFixed(1)}%)` }} />
      </div>
      <span className="meter-value tabular-nums">{valueText}</span>
    </div>
  );
}

export function KpiReadoutCard({
  label,
  value,
  sub,
  badge,
}: {
  label: string;
  value: string;
  sub?: string;
  badge?: ReactNode;
}) {
  return (
    <div className="kpi-card">
      <div className="kpi-label">
        <span>{label}</span>
        {badge}
      </div>
      <div className="kpi-value">{value}</div>
      {sub ? <div className="kpi-sub">{sub}</div> : null}
    </div>
  );
}

export function StatusBadge({
  tone,
  label,
  tooltip,
}: {
  tone: BadgeTone;
  label: string;
  tooltip?: string;
}) {
  const badge = (
    <span className="status-badge" data-tone={tone}>
      <span className="status-dot" data-tone={tone} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
  return tooltip ? <Tooltip label={tooltip}>{badge}</Tooltip> : badge;
}

/**
 * 静态身份、分类、配置属性与计数标签（无圆点、无故障叉，严格与实时运行状态 StatusBadge 区分）。
 */
export function TagPill({
  label,
  tone = "neutral",
  title,
}: {
  label: string;
  tone?: TagTone;
  title?: string;
}) {
  const pill = (
    <span className="tag-pill" data-tone={tone}>
      {label}
    </span>
  );
  return title ? <Tooltip label={title}>{pill}</Tooltip> : pill;
}

export function PathChip({ path, maxChars = 42 }: { path: string; maxChars?: number }) {
  const { t } = useI18n();
  const { copied, failed, copy } = useCopy();
  const shortened = shortenMiddlePath(path, maxChars);

  return (
    <span className="path-chip">
      <Tooltip label={shortened !== path ? path : undefined}>
        <span className="path-chip-text">{shortened}</span>
      </Tooltip>
      <IconButton
        icon={copied ? "check" : "copy"}
        label={copied ? t("common.path.copied") : t("common.path.copy", { path })}
        onClick={() => void copy(path)}
      />
      {failed ? <span className="path-chip-fail" role="alert">{getCopyFailedText()}</span> : null}
    </span>
  );
}

export function SurfacePanel({
  title,
  meta,
  actions,
  flush,
  children,
}: {
  title?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  flush?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="surface-panel">
      {title || meta || actions ? (
        <div className="panel-head">
          <div className="panel-head-main">
            {title ? <h2 className="panel-title">{title}</h2> : null}
            {meta ? <span className="panel-head-meta">{meta}</span> : null}
          </div>
          {actions ? <div className="toolbar-row">{actions}</div> : null}
        </div>
      ) : null}
      <div className={flush ? "surface-card panel-body panel-body-flush" : "surface-card panel-body"}>{children}</div>
    </section>
  );
}

export function SunkenGroove({ children }: { children: ReactNode }) {
  return <div className="sunken-groove">{children}</div>;
}

export function SelectableCard({
  selected,
  disabled,
  onSelect,
  children,
}: {
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={selected}
      data-selected={selected ? "true" : "false"}
      disabled={disabled}
      className="selectable-card ctrl-focus"
      onClick={onSelect}
    >
      {children}
    </button>
  );
}

export function FeedbackBanner({
  error,
  onDismiss,
  dismissLabel,
}: {
  error: StructuredUIError | null;
  onDismiss?: () => void;
  dismissLabel?: string;
}) {
  const { t } = useI18n();
  const [lastError, setLastError] = useState<StructuredUIError | null>(error);
  useEffect(() => {
    if (error) setLastError(error);
  }, [error]);
  const { mounted, stage } = usePresence(Boolean(error));
  const shown = error ?? lastError;
  if (!mounted || !shown) return null;
  return (
    <div
      className="feedback-banner"
      data-kind={shown.kind}
      data-stage={stage}
      role={shown.kind === "info" || shown.kind === "success" ? "status" : "alert"}
    >
      <span title={shown.detail}>{shown.message}</span>
      {onDismiss ? (
        dismissLabel ? <ActionButton size="sm" onClick={onDismiss}>{dismissLabel}</ActionButton>
          : <IconButton icon="close" label={shown.kind === "info" || shown.kind === "success" ? t("common.banner.dismissInfo") : t("common.banner.dismissError")} onClick={onDismiss} />
      ) : null}
    </div>
  );
}

export function OperationErrors({
  states,
  keys,
  onDismiss,
}: {
  states: Record<string, { pending: boolean; error?: StructuredUIError }>;
  keys?: string[];
  onDismiss: (key: string) => void;
}) {
  return (
    <>
      {(keys ?? Object.keys(states)).map((key) => {
        const state = states[key];
        return state && !state.pending && state.error ? (
          <FeedbackBanner key={key} error={state.error} onDismiss={() => onDismiss(key)} />
        ) : null;
      })}
    </>
  );
}

export function EmptyState({
  summary,
  icon,
  actionLabel,
  onAction,
}: {
  summary: string;
  /** 可选的语义图标，放在文案前；纯文字空态不传。 */
  icon?: IconName;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="empty-state">
      {icon ? <MorphIcon name={icon} /> : null}
      <span>{summary}</span>
      {actionLabel && onAction ? (
        <ActionButton size="sm" onClick={onAction}>
          {actionLabel}
        </ActionButton>
      ) : null}
    </div>
  );
}

export type SkeletonVariant =
  | "rows"
  | "cards"
  | "volumes"
  | "workbench"
  | "terminal"
  | "table"
  | "git-workbench"
  | "git-diff"
  | "git-graph"
  | "db-workbench"
  | "db-grid"
  | "form-card";

export function SkeletonRows({ rows = 3 }: { rows?: number }) {
  const widths = ["53%", "41%", "61%", "47%", "57%"];
  const subWidths = ["35%", "29%", "43%", "31%", "39%"];
  return (
    <div>
      {Array.from({ length: rows }).map((_, idx) => (
        <div key={idx} className="skel-row" aria-hidden="true">
          <div className="skel-row-left">
            <span className="status-dot skeleton-shimmer" />
            <div className="skel-row-stack">
              <span className="skel-bar skel-bar-title skeleton-shimmer" style={{ width: widths[idx % widths.length] }} />
              <span className="skel-bar skeleton-shimmer" style={{ width: subWidths[idx % subWidths.length] }} />
            </div>
          </div>
          <span className="skel-pill skeleton-shimmer" />
        </div>
      ))}
    </div>
  );
}

export function SkeletonPanel({
  rows = 3,
  variant = "rows",
  detached = false,
  error,
  onRetry,
}: {
  rows?: number;
  variant?: SkeletonVariant;
  detached?: boolean;
  /** 首次读取失败时传入：不再停在骨架，改为说明原因并给出重试入口。 */
  error?: StructuredUIError | null;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  if (error) {
    return (
      <div role="alert">
        <EmptyState
          summary={t("common.skeleton.readFailed", { message: error.message })}
          actionLabel={onRetry ? t("common.retry") : undefined}
          onAction={onRetry}
        />
      </div>
    );
  }

  if (variant === "cards") {
    return (
      <div className="fold-card-list" role="status" aria-label={t("common.skeleton.cards")}>
        {Array.from({ length: rows }).map((_, idx) => (
          <div key={idx} className="fold-card" aria-hidden="true">
            <div className="fold-card-head">
              <div className="fold-card-static">
                <span className="fold-card-tile skeleton-shimmer" />
                <div className="skel-row-stack">
                  <span className="skel-bar skel-bar-title skeleton-shimmer" style={{ width: idx % 2 === 0 ? "45%" : "37%" }} />
                  <span className="skel-bar skeleton-shimmer" style={{ width: "65%" }} />
                </div>
              </div>
              <span className="skel-pill skeleton-shimmer" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (variant === "volumes") {
    return (
      <div className="volume-list" role="status" aria-label={t("common.skeleton.volumes")}>
        {Array.from({ length: Math.max(1, rows) }).map((_, idx) => (
          <div key={idx} className="volume-row" aria-hidden="true">
            <div className="macos-storage-top">
              <span className="skel-bar skel-bar-title skeleton-shimmer" style={{ width: "21%" }} />
              <span className="skel-bar skeleton-shimmer" style={{ width: "33%" }} />
            </div>
            <div className="macos-storage-bar skeleton-shimmer" />
            <div className="macos-storage-legend">
              <span className="skel-bar skeleton-shimmer" style={{ width: "15%" }} />
              <span className="skel-bar skeleton-shimmer" style={{ width: "19%" }} />
              <span className="skel-bar skeleton-shimmer" style={{ width: "13%" }} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (variant === "workbench") {
    return (
      <div className="gate-stage-grid" role="status" aria-label={t("common.skeleton.workbench")}>
        {[0, 1, 2].map((col) => (
          <div key={col} className="gate-stage-col" aria-hidden="true">
            <span className="skel-bar skeleton-shimmer" style={{ width: "45%" }} />
            <div className="gate-node" data-state="candidate">
              <span className="skel-bar skel-bar-title skeleton-shimmer" style={{ width: "65%" }} />
              <span className="skel-bar skeleton-shimmer" style={{ width: "85%" }} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (variant === "terminal") {
    return (
      <div className="log-terminal" role="status" aria-label={t("common.skeleton.terminal")}>
        <div className="skel-row-stack" aria-hidden="true">
          <span className="skel-bar skeleton-shimmer" style={{ width: "69%" }} />
          <span className="skel-bar skeleton-shimmer" style={{ width: "51%" }} />
          <span className="skel-bar skeleton-shimmer" style={{ width: "77%" }} />
        </div>
      </div>
    );
  }

  if (variant === "table") {
    const nameWidths = ["59%", "47%", "67%", "53%"];
    return (
      <div className="surface-card skel-table" role="status" aria-label={t("common.skeleton.table")}>
        <div className="skel-table-head" aria-hidden="true">
          <span className="skel-bar skeleton-shimmer" style={{ width: "37%" }} />
          <span className="skel-bar skeleton-shimmer" style={{ width: "45%" }} />
          <span className="skel-bar skeleton-shimmer" style={{ width: "55%" }} />
          <span className="skel-bar skeleton-shimmer" style={{ width: "49%" }} />
        </div>
        {Array.from({ length: rows }).map((_, idx) => (
          <div key={idx} className="skel-table-row" aria-hidden="true">
            <span className="skel-bar skel-bar-title skeleton-shimmer" style={{ width: nameWidths[idx % nameWidths.length] }} />
            <span className="skel-bar skeleton-shimmer" style={{ width: "55%" }} />
            <span className="skel-bar skeleton-shimmer" style={{ width: "65%" }} />
            <span className="skel-pill skeleton-shimmer" />
          </div>
        ))}
      </div>
    );
  }

  if (variant === "git-diff") {
    const widths = ["71%", "49%", "83%", "61%", "39%", "75%"];
    return (
      <div className="git-diff-pane" data-detached={detached ? "true" : undefined} role="status" aria-label={t("common.skeleton.gitDiff")}>
        <div className="git-diff-head" aria-hidden="true">
          <span className="skel-bar skel-bar-title skeleton-shimmer" style={{ width: "33%" }} />
          <span className="toolbar-spacer" />
          <span className="skel-pill skeleton-shimmer" />
        </div>
        <div className="skel-diff-lines" aria-hidden="true">
          {Array.from({ length: Math.max(4, rows) }).map((_, idx) =>
            detached ? (
              <div key={idx} className="skel-diff-sbs-row">
                <div className="skel-diff-line">
                  <span className="skel-bar skeleton-shimmer" style={{ width: "75%" }} />
                  <span className="skel-bar skeleton-shimmer" style={{ width: widths[idx % widths.length] }} />
                </div>
                <div className="skel-diff-line">
                  <span className="skel-bar skeleton-shimmer" style={{ width: "75%" }} />
                  <span className="skel-bar skeleton-shimmer" style={{ width: widths[(idx + 2) % widths.length] }} />
                </div>
              </div>
            ) : (
              <div key={idx} className="skel-diff-line">
                <span className="skel-bar skeleton-shimmer" style={{ width: "75%" }} />
                <span className="skel-bar skeleton-shimmer" style={{ width: widths[idx % widths.length] }} />
              </div>
            ),
          )}
        </div>
      </div>
    );
  }

  if (variant === "git-graph") {
    const widths = ["65%", "51%", "73%", "45%"];
    return (
      <div className="surface-card" role="status" aria-label={t("common.skeleton.gitGraph")}>
        {Array.from({ length: rows }).map((_, idx) => (
          <div key={idx} className="skel-graph-row" aria-hidden="true">
            <span className="skel-graph-node skeleton-shimmer" />
            <div className="skel-row-stack">
              <span className="skel-bar skel-bar-title skeleton-shimmer" style={{ width: widths[idx % widths.length] }} />
              <span className="skel-bar skeleton-shimmer" style={{ width: "35%" }} />
            </div>
            <span className="skel-pill skeleton-shimmer" />
          </div>
        ))}
      </div>
    );
  }

  if (variant === "git-workbench") {
    return (
      <div className="git-workbench-root" data-detached={detached ? "true" : undefined} role="status" aria-label={t("common.skeleton.gitWorkbench")}>
        <div className="toolbar-row" aria-hidden="true">
          <span className="skel-pill skeleton-shimmer" />
          <span className="skel-pill skeleton-shimmer" />
          <span className="toolbar-spacer" />
          <span className="skel-pill skeleton-shimmer" />
          <span className="skel-pill skeleton-shimmer" />
        </div>
        <div className="git-workbench-shell" aria-hidden="true">
          <div className="git-workbench-nav">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="git-workbench-nav-item">
                <span className="skel-bar skeleton-shimmer" style={{ width: i % 2 === 0 ? "59%" : "47%" }} />
              </div>
            ))}
          </div>
          <div className="git-workbench-main">
            <div className="git-status-split">
              <div className="surface-card">
                <SkeletonRows rows={3} />
              </div>
              <SkeletonPanel variant="git-diff" rows={detached ? 8 : 5} detached={detached} />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (variant === "db-grid") {
    return (
      <div className="skel-db-grid" role="status" aria-label={t("common.skeleton.dbGrid")}>
        <div className="skel-db-grid-row skel-db-grid-head" aria-hidden="true">
          {[0, 1, 2, 3].map((c) => (
            <span key={c} className="skel-bar skeleton-shimmer" style={{ width: "55%" }} />
          ))}
        </div>
        {Array.from({ length: Math.max(3, rows) }).map((_, r) => (
          <div key={r} className="skel-db-grid-row" aria-hidden="true">
            {[0, 1, 2, 3].map((c) => (
              <span key={c} className="skel-bar skeleton-shimmer" style={{ width: (r + c) % 2 === 0 ? "69%" : "47%" }} />
            ))}
          </div>
        ))}
      </div>
    );
  }

  if (variant === "db-workbench") {
    return (
      <div className="git-workbench-root" data-detached={detached ? "true" : undefined} role="status" aria-label={t("common.skeleton.dbWorkbench")}>
        <div className="toolbar-row" aria-hidden="true">
          <span className="skel-pill skeleton-shimmer" />
          <span className="skel-bar skeleton-shimmer" style={{ width: "29%" }} />
          <span className="toolbar-spacer" />
          <span className="skel-pill skeleton-shimmer" />
        </div>
        {detached ? (
          <div className="db-workbench-split" aria-hidden="true">
            <div className="db-workbench-sidebar">
              {[0, 1, 2, 3, 4].map((i) => (
                <div key={i} className="git-workbench-nav-item">
                  <span className="skel-bar skeleton-shimmer" style={{ width: i % 2 === 0 ? "65%" : "49%" }} />
                </div>
              ))}
            </div>
            <div className="db-workbench-main">
              <SkeletonPanel variant="db-grid" rows={6} />
            </div>
          </div>
        ) : (
          <SkeletonPanel variant="cards" rows={rows} />
        )}
      </div>
    );
  }

  if (variant === "form-card") {
    return (
      <div className="sunken-groove" role="status" aria-label={t("common.skeleton.formCard")}>
        <div className="groove-row" aria-hidden="true">
          <span className="skel-bar skel-bar-title skeleton-shimmer" style={{ width: "27%" }} />
          <span className="skel-pill skeleton-shimmer" />
        </div>
        {Array.from({ length: rows }).map((_, idx) => (
          <div key={idx} className="setting-row" aria-hidden="true">
            <div className="skel-row-stack">
              <span className="skel-bar skel-bar-title skeleton-shimmer" style={{ width: idx % 2 === 0 ? "39%" : "31%" }} />
              <span className="skel-bar skeleton-shimmer" style={{ width: "57%" }} />
            </div>
            <span className="skel-pill skeleton-shimmer" />
          </div>
        ))}
      </div>
    );
  }

  return (
    <SurfacePanel flush>
      <SkeletonRows rows={rows} />
    </SurfacePanel>
  );
}

/** 相对时间统一入口：显示「x 分钟前」，悬停给出本地绝对时间。 */
export function RelativeTime({ iso }: { iso?: string }) {
  useI18n();
  const absolute = formatAbsoluteTime(iso);
  const tip = useTooltip<HTMLTimeElement>(absolute || undefined);
  return (
    <time ref={tip.ref} className="relative-time tabular-nums" dateTime={absolute ? iso : undefined} {...tip.bind}>
      {formatRelativeTime(iso)}
      {tip.node}
    </time>
  );
}

export function InlineActivity({ label, detail }: { label: string; detail?: string }) {
  return (
    <span className="inline-activity" role="status" aria-live="polite">
      <MacSpinner />
      <span>{label}</span>
      {detail ? <span className="tabular-nums">{detail}</span> : null}
    </span>
  );
}

export function StageProgressBar({
  total,
  done,
  active = 0,
  warn = 0,
  label,
}: {
  total: number;
  done: number;
  active?: number;
  warn?: number;
  label?: string;
}) {
  const { t } = useI18n();
  const safeTotal = Math.max(total, 1);
  const okPct = Math.min(100, (done / safeTotal) * 100);
  const actPct = Math.min(100 - okPct, (active / safeTotal) * 100);
  const warnPct = Math.min(100 - okPct - actPct, (warn / safeTotal) * 100);
  return (
    <div className="stage-progress" role="status" aria-live="polite">
      <div className="stage-progress-head">
        <span>{label ?? t("common.progress.defaultLabel")}</span>
        <span className="tabular-nums">
          {done} / {total}
        </span>
      </div>
      <div className="stage-progress-bar" aria-hidden="true">
        {okPct > 0 ? <span className="stage-progress-seg" data-tone="ok" style={{ width: `${okPct.toFixed(1)}%` }} /> : null}
        {actPct > 0 ? <span className="stage-progress-seg" data-tone="active" style={{ width: `${actPct.toFixed(1)}%` }} /> : null}
        {warnPct > 0 ? <span className="stage-progress-seg" data-tone="warn" style={{ width: `${warnPct.toFixed(1)}%` }} /> : null}
      </div>
    </div>
  );
}

export function OverlayDialog({
  open,
  label,
  dialogClassName,
  onCancel,
  children,
}: {
  open: boolean;
  label: string;
  dialogClassName?: string;
  onCancel: () => void;
  children: ReactNode;
}) {
  const focus = useDialogFocus(open, onCancel);
  const { mounted, stage } = usePresence(open);
  // 退场期间继续显示最后一次打开时的内容：调用方关闭时可直接清空状态，不会闪成空弹窗。
  const shown = useRef({ label, children });
  if (open) shown.current = { label, children };

  if (!mounted) return null;
  const exiting = stage === "exit";
  const content = open ? { label, children } : shown.current;

  // 挂到 body：页面里视图层的 z-index 和进场 transform 不会限制遮罩的层级与定位。
  return createPortal(
    <div
      className="overlay-scrim overlay-center"
      data-stage={stage}
      inert={exiting}
      onMouseDown={(e) => {
        if (!exiting && e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        ref={(node) => {
          focus.current = node;
        }}
        tabIndex={-1}
        className={["confirm-dialog", "overlay-dialog", dialogClassName].filter(Boolean).join(" ")}
        data-stage={stage}
        role="dialog"
        aria-modal="true"
        aria-label={content.label}
      >
        {content.children}
      </div>
    </div>,
    document.body,
  );
}

/** toast 只承载成功与中性提示；失败留在所在区块用 FeedbackBanner，不走 toast。 */
export type ToastTone = "ok" | "info";

export function ToastPill({ message, tone = "ok" }: { message: string | null; tone?: ToastTone }) {
  const { t } = useI18n();
  const [last, setLast] = useState<{ message: string; tone: ToastTone } | null>(message ? { message, tone } : null);
  useEffect(() => {
    if (message) setLast({ message, tone });
  }, [message, tone]);
  const { mounted, stage } = usePresence(Boolean(message));
  const shown = message ? { message, tone } : last;
  if (!mounted || !shown) return null;
  const badgeTone: BadgeTone = shown.tone === "ok" ? "ok" : "info";
  const badgeLabel = shown.tone === "ok" ? t("common.toast.ok") : t("common.toast.info");
  return (
    <div className="toast-pill" data-tone={shown.tone} data-stage={stage} role="status" aria-live="polite">
      <StatusBadge tone={badgeTone} label={badgeLabel} />
      <span>{shown.message}</span>
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  items,
  consequence,
  confirmLabel,
  danger = false,
  busy = false,
  disabled = false,
  confirmation,
  secondary,
  error = null,
  children,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  items: string[];
  /** 写清做什么、影响什么、能否撤回。 */
  consequence: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** 确认后仍在执行时保持弹窗并锁定按钮。 */
  busy?: boolean;
  disabled?: boolean;
  /** 不可撤回的操作要求输入名称，匹配后才能确认。 */
  confirmation?: { label: string; value: string; expected: string; onChange: (value: string) => void };
  /** 取消与确认之间的次要选择，如「总是允许」。 */
  secondary?: ReactNode;
  /** 执行失败时留在弹窗内显示；页面上的横幅会被遮罩挡住。 */
  error?: StructuredUIError | null;
  /** 确认前要做的选择（勾选项、授权等），放在后果说明之前。 */
  children?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const confirmFieldId = useId();
  const canConfirm = !disabled && !busy && (!confirmation || confirmation.value.trim() === confirmation.expected);
  return (
    <OverlayDialog open={open} label={title} onCancel={busy ? () => undefined : onCancel}>
      <h3 className="drawer-title">{title}</h3>
      {items.length > 0 ? (
        <SunkenGroove>
          {items.map((it, idx) => (
            <div key={idx} className="groove-row">
              <code>{it}</code>
              {confirmation && it === confirmation.expected ? (
                <CopyPill value={it} label={t("common.copy")} title={t("common.copyPill.clickToCopy", { value: it })} />
              ) : null}
            </div>
          ))}
        </SunkenGroove>
      ) : null}
      {children}
      <div className="confirm-dialog-consequence">{consequence}</div>
      {confirmation ? (
        <div className="confirm-dialog-field">
          <span id={confirmFieldId} className="confirm-dialog-label">{confirmation.label}</span>
          <TextField
            data-autofocus=""
            aria-labelledby={confirmFieldId}
            value={confirmation.value}
            placeholder={confirmation.expected}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => confirmation.onChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canConfirm) {
                event.preventDefault();
                onConfirm();
              }
            }}
          />
        </div>
      ) : null}
      <FeedbackBanner error={error} />
      <div className="dialog-actions">
        <ActionButton disabled={busy} onClick={onCancel}>{t("common.cancel")}</ActionButton>
        {secondary}
        <ActionButton variant={danger ? "danger-solid" : "primary"} busy={busy} disabled={!canConfirm} onClick={onConfirm}>
          {confirmLabel}
        </ActionButton>
      </div>
    </OverlayDialog>
  );
}

export function TitleBar({
  activeWorkspace,
  breadcrumb,
  pageTools,
  sidebarCollapsed,
  onToggleSidebar,
  overviewCardOpen,
  onToggleOverviewCard,
  rightDockOpen,
  rightDockDisabled,
  onToggleRightDock,
  onOpenPalette,
  onOpenActivity,
  runningTasksCount = 0,
  runningTasksPct = 0,
  pendingApprovalsCount = 0,
  themeMode,
  onCycleTheme,
  localePref,
  onChangeLocale,
  extraActions,
  summary,
  maximised,
  onMinimise,
  onToggleMaximise,
  onHideToTray,
}: {
  activeWorkspace: WorkspaceKey;
  breadcrumb?: TitleBreadcrumb;
  tabs?: NavSubItem[];
  pageTools?: ReactNode;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  overviewCardOpen?: boolean;
  onToggleOverviewCard?: () => void;
  rightDockOpen?: boolean;
  rightDockDisabled?: boolean;
  onToggleRightDock?: () => void;
  onOpenPalette?: () => void;
  onOpenActivity?: () => void;
  runningTasksCount?: number;
  runningTasksPct?: number;
  pendingApprovalsCount?: number;
  themeMode?: ThemeMode;
  onCycleTheme?: () => void;
  localePref?: LocalePref;
  onChangeLocale?: (next: LocalePref) => void;
  extraActions?: ReactNode;
  summary: HeaderSummary | null;
  maximised: boolean;
  lastUpdatedLabel?: string;
  onMinimise: () => void;
  onToggleMaximise: () => void;
  onHideToTray: () => void;
}) {
  const { t } = useI18n();
  const [langAnchor, setLangAnchor] = useState<MenuAnchorPoint | null>(null);
  const platform = summary?.platform ?? detectClientPlatform();
  const isMac = platform === "darwin";
  const shortcutLabel = isMac ? "⌘K" : "Ctrl+K";
  const modSidebar = isMac ? "⌘B" : "Ctrl+B";
  const modOverview = isMac ? "⌘⇧\\" : "Ctrl+Shift+\\";
  const modRightDock = isMac ? "⌘\\" : "Ctrl+\\";
  const ringCircumference = 2 * Math.PI * 7;
  const ringDash = runningTasksCount > 0 ? (ringCircumference * Math.max(8, runningTasksPct)) / 100 : 0;
  const activityTipLabel =
    runningTasksCount > 0
      ? t("common.titlebar.tasksRunningTip", { count: runningTasksCount })
      : pendingApprovalsCount > 0
        ? t("common.titlebar.approvalsTip", { count: pendingApprovalsCount })
        : t("common.titlebar.activityCenter");

  return (
    <header
      className="titlebar"
      data-platform={platform}
      data-collapsed={sidebarCollapsed ? "true" : undefined}
      onDoubleClick={(event) => {
        if (!(event.target instanceof Element) || !event.target.closest(".titlebar-no-drag")) onToggleMaximise();
      }}
    >
      <div className="titlebar-left">
        {platform !== "darwin" && !sidebarCollapsed ? (
          <span className="titlebar-brand">
            <MorphIcon name="berth-mark" />
            <b>Berth</b>
          </span>
        ) : null}
        {!sidebarCollapsed ? <span className="toolbar-spacer" /> : null}
        {onToggleSidebar ? (
          <span className="titlebar-no-drag titlebar-fixed-item">
            <IconButton
              icon={sidebarCollapsed ? "sidebar-closed" : "sidebar-open"}
              label={sidebarCollapsed ? t("common.titlebar.expandSidebar") : t("common.titlebar.collapseSidebar")}
              shortcut={modSidebar}
              onClick={onToggleSidebar}
            />
          </span>
        ) : null}
      </div>

      <div className="titlebar-mid">
        <Tooltip label={breadcrumb?.subtitleHint ?? undefined} placement="bottom">
          <div className="crumb">
            {breadcrumb?.parentLabel ? (
              <>
                <span className="titlebar-crumb-parent">{breadcrumb.parentLabel}</span>
                <span className="titlebar-crumb-sep" aria-hidden="true">/</span>
              </>
            ) : null}
            <b className="titlebar-page-title">
              {breadcrumb?.currentLabel ?? getWorkspaceTitle(activeWorkspace)}
            </b>
          </div>
        </Tooltip>
      </div>

      <div className="titlebar-right titlebar-no-drag">
        {pageTools ? <div className="titlebar-tools">{pageTools}</div> : null}
        {extraActions}
        {onOpenPalette ? (
          <Tooltip label={t("common.titlebar.paletteTip")} shortcut={shortcutLabel} placement="bottom">
            <button
              type="button"
              className="cmdk-trigger ctrl-focus"
              onClick={onOpenPalette}
              aria-label={t("common.titlebar.paletteAria", { shortcut: shortcutLabel })}
            >
              <MorphIcon name="search" />
              <span className="cmdk-label">{t("common.titlebar.paletteLabel")}</span>
              <kbd className="kbd-hint">{isMac ? "⌘K" : "Ctrl K"}</kbd>
            </button>
          </Tooltip>
        ) : null}
        {onOpenActivity ? (
          <Tooltip label={activityTipLabel} shortcut={t("common.titlebar.middleClickNewWin")} placement="bottom">
            <button
              type="button"
              className="titlebar-activity-btn ctrl-focus"
              data-active={activeWorkspace === "activity" || runningTasksCount > 0 ? "true" : undefined}
              aria-label={t("common.titlebar.openActivityAria")}
              onClick={onOpenActivity}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                void berthApi.openToolWindow("activity", "/?view=activity", t("common.titlebar.activityWinTitle"), 855, 633, true).catch(() => undefined);
              }}
            >
              <svg className="activity-ring-svg" viewBox="0 0 17 17" aria-hidden="true">
                <circle cx="8.5" cy="8.5" r="7" fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="2" />
                {runningTasksCount > 0 ? (
                  <circle
                    cx="8.5"
                    cy="8.5"
                    r="7"
                    fill="none"
                    stroke="var(--color-accent)"
                    strokeWidth="2"
                    strokeDasharray={`${ringDash.toFixed(1)} ${ringCircumference.toFixed(1)}`}
                    transform="rotate(-90 8.5 8.5)"
                  />
                ) : null}
              </svg>
              <span className="tabular-nums">
                {runningTasksCount > 0 ? t("common.titlebar.tasksRunningShort", { count: runningTasksCount }) : getWorkspaceTitle("activity")}
              </span>
              {pendingApprovalsCount > 0 ? (
                <span className="activity-approval-badge tabular-nums">{pendingApprovalsCount}</span>
              ) : null}
            </button>
          </Tooltip>
        ) : null}
        {onCycleTheme ? (
          <IconButton
            icon={themeMode === "dark" ? "moon" : themeMode === "light" ? "sun" : "system"}
            label={t("common.theme.switchLabel", {
              current:
                themeMode === "dark"
                  ? t("common.theme.dark")
                  : themeMode === "light"
                    ? t("common.theme.light")
                    : t("common.theme.system"),
            })}
            onClick={onCycleTheme}
          />
        ) : null}
        {onChangeLocale ? (
          <IconButton
            icon="globe"
            label={t("common.locale.switchLabel", {
              current:
                localePref === "zh-CN"
                  ? t("common.locale.zh")
                  : localePref === "en-US"
                    ? t("common.locale.en")
                    : t("common.locale.system"),
            })}
            expanded={Boolean(langAnchor)}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setLangAnchor({ left: rect.left, top: rect.top, bottom: rect.bottom + 3 });
            }}
          />
        ) : null}
        {langAnchor && onChangeLocale ? (
          <AnchoredMenu
            anchor={langAnchor}
            onClose={() => setLangAnchor(null)}
            label={t("common.locale.menuLabel")}
            items={[
              {
                label: t("common.locale.system"),
                checked: !localePref || localePref === "system",
                action: () => onChangeLocale("system"),
              },
              {
                label: t("common.locale.zh"),
                checked: localePref === "zh-CN",
                action: () => onChangeLocale("zh-CN"),
              },
              {
                label: t("common.locale.en"),
                checked: localePref === "en-US",
                action: () => onChangeLocale("en-US"),
              },
            ]}
          />
        ) : null}
        {onToggleOverviewCard ? (
          <IconButton
            icon={overviewCardOpen ? "overview-open" : "overview-closed"}
            label={overviewCardOpen ? t("common.titlebar.collapseOverview") : t("common.titlebar.expandOverview")}
            shortcut={modOverview}
            pressed={Boolean(overviewCardOpen)}
            onClick={() => onToggleOverviewCard()}
          />
        ) : null}
        {onToggleRightDock ? (
          <IconButton
            icon={rightDockDisabled ? "dock-closed" : rightDockOpen ? "dock-open" : "dock-closed"}
            label={
              rightDockDisabled
                ? t("common.titlebar.noRightDock")
                : rightDockOpen
                  ? t("common.titlebar.closeRightDock")
                  : t("common.titlebar.openRightDock")
            }
            shortcut={rightDockDisabled ? undefined : modRightDock}
            pressed={Boolean(!rightDockDisabled && rightDockOpen)}
            disabled={Boolean(rightDockDisabled)}
            onClick={() => {
              if (!rightDockDisabled) onToggleRightDock();
            }}
          />
        ) : null}
      </div>

      {platform !== "darwin" ? (
        <div className="win-controls titlebar-no-drag">
          <button type="button" className="win-btn win-btn-min" aria-label={t("common.window.minimise")} onClick={onMinimise}>
            <MorphIcon name="minimise" />
          </button>
          <button
            type="button"
            className="win-btn win-btn-max"
            aria-label={maximised ? t("common.window.restore") : t("common.window.maximise")}
            onClick={onToggleMaximise}
          >
            <MorphIcon name={maximised ? "restore" : "maximise"} />
          </button>
          <button type="button" className="win-btn win-btn-close" aria-label={t("common.window.close")} onClick={onHideToTray}>
            <MorphIcon name="close" />
          </button>
        </div>
      ) : null}
    </header>
  );
}

export function CompactWindowBar({
  title,
  leading,
  center,
  tag,
  actions,
  dockBackTarget,
  onDockBack,
}: {
  title: string;
  leading?: ReactNode;
  center?: ReactNode;
  tag?: ReactNode;
  actions?: ReactNode;
  dockBackTarget?: DockBackPayload;
  onDockBack?: () => void;
}) {
  const { t } = useI18n();
  const platform = detectClientPlatform();
  const session = currentToolSession();
  const [state, setState] = useState<ToolWindowState>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<StructuredUIError | null>(null);

  useEffect(() => {
    if (!session) return;
    let active = true;
    let receivedEvent = false;
    const off = onDesktopEvent<ToolWindowState & { session: string }>("tool-window:changed", (next) => {
      if (next.session !== session) return;
      receivedEvent = true;
      setState(next);
    });
    void getToolWindowState(session).then((next) => {
      if (active && !receivedEvent) setState(next);
    }).catch((reason) => {
      if (active && !receivedEvent) setError(classifyError(reason));
    });
    return () => { active = false; off(); };
  }, [session]);

  async function operate(action: (id: string) => Promise<void>) {
    if (!session || pending) return;
    setPending(true);
    setError(null);
    try {
      await action(session);
    } catch (reason) {
      setError(classifyError(reason instanceof Error ? reason : String(reason)));
    } finally {
      setPending(false);
    }
  }

  const maximiseLabel = state?.maximised ? t("common.window.restore") : t("common.window.maximise");
  const handleToggleMaximise = () =>
    void operate(async (id) => {
      const maximised = await toggleToolWindowMaximise(id);
      setState((current) => current && { ...current, maximised });
    });

  return (
    <>
      <header className="compact-winbar" data-platform={platform} data-has-center={center ? "true" : undefined}>
        <div
          className="compact-winbar-left"
          onDoubleClick={() => {
            if (session && state && !pending) handleToggleMaximise();
          }}
        >
          {leading}
          <b>{title}</b>
          {tag}
        </div>
        {center ? <div className="compact-winbar-center titlebar-no-drag">{center}</div> : null}
        <div className="compact-winbar-right titlebar-no-drag">
          {actions}
          {dockBackTarget || onDockBack ? (
            <IconButton
              icon="dock-in"
              label={t("common.window.dockBack")}
              disabled={pending}
              onClick={() => {
                if (onDockBack) {
                  onDockBack();
                  return;
                }
                if (dockBackTarget) {
                  setPending(true);
                  setError(null);
                  void dockToolWindowToMain(session, dockBackTarget)
                    .catch((reason) => setError(classifyError(reason instanceof Error ? reason : String(reason))))
                    .finally(() => setPending(false));
                }
              }}
            />
          ) : null}
          {session ? <IconButton
            icon={state?.pinned ? "pin" : "unpin"}
            label={state?.pinned ? t("common.window.unpin") : t("common.window.pin")}
            disabled={pending || !state}
            onClick={() => void operate(async (id) => {
              const pinned = await setToolWindowPinned(id, !state?.pinned);
              setState((current) => current && { ...current, pinned });
            })}
          /> : null}
          {session && platform !== "darwin" ? (
            <span className="compact-win-controls">
              <button type="button" className="win-btn win-btn-min" aria-label={t("common.window.minimise")} title={t("common.window.minimise")} disabled={pending} onClick={() => void operate(minimiseToolWindow)}>
                <MorphIcon name="minimise" />
              </button>
              <button type="button" className="win-btn win-btn-max" aria-label={maximiseLabel} title={maximiseLabel} disabled={pending || !state} onClick={handleToggleMaximise}>
                <MorphIcon name={state?.maximised ? "restore" : "maximise"} />
              </button>
              <button type="button" className="win-btn win-btn-close compact-winbar-close" aria-label={t("common.window.close")} title={t("common.window.close")} disabled={pending} onClick={() => void operate(closeToolWindow)}>
                <MorphIcon name="close" />
              </button>
            </span>
          ) : null}
        </div>
      </header>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
    </>
  );
}

export function InlineConfirmRow({
  open,
  message,
  label,
  secondary,
  confirmLabel,
  danger = true,
  busy,
  disabled,
  confirmation,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  message: ReactNode;
  label?: string;
  secondary?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  disabled?: boolean;
  confirmation?: { label: string; value: string; expected: string; onChange: (value: string) => void };
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const effectiveLabel = label ?? t("common.confirm.actionTitle");
  const rowRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const presence = usePresence(open);

  // 用 useEffect：退场期间确认区仍挂载，React 在提交阶段会把焦点还给提交前的元素；
  // 被动副作用在那之后执行，归还到触发控件才不会被覆盖。
  useEffect(() => {
    if (!open) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const row = rowRef.current;
    (inputRef.current ?? row?.querySelector("button"))?.focus({ preventScroll: true });
    return () => {
      const focused = document.activeElement;
      if (trigger?.isConnected && (focused === document.body || row?.contains(focused))) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!presence.mounted) return null;
  const exiting = presence.stage === "exit";
  const canConfirm = !exiting && !disabled && !busy && (!confirmation || confirmation.value.trim() === confirmation.expected);
  return (
    <div
      ref={rowRef}
      className="inline-confirm-row"
      data-stage={presence.stage}
      inert={exiting}
      data-tone={danger ? "danger" : "accent"}
      role="alertdialog"
      aria-label={effectiveLabel}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || busy) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <span className="inline-confirm-msg">{message}</span>
      {confirmation ? (
        <label className="inline-confirm-field">
          <span>{confirmation.label}</span>
          <TextField
            ref={inputRef}
            value={confirmation.value}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => confirmation.onChange(event.currentTarget.value)}
          />
        </label>
      ) : null}
      <div className="inline-confirm-actions">
        <ActionButton size="sm" disabled={busy} onClick={onCancel}>{t("common.cancel")}</ActionButton>
        {secondary}
        <ActionButton size="sm" variant={danger ? "danger-solid" : "primary"} busy={busy} disabled={!canConfirm} onClick={onConfirm}>
          {confirmLabel}
        </ActionButton>
      </div>
    </div>
  );
}

export function CollapsibleGroup({
  title,
  count,
  summary,
  defaultOpen = true,
  storageKey,
  actions,
  children,
}: {
  title: string;
  count: number;
  summary?: ReactNode;
  defaultOpen?: boolean;
  storageKey?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<boolean>(() => {
    if (storageKey && typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(`berth.fold.${storageKey}`);
      if (saved === "1") return true;
      if (saved === "0") return false;
    }
    return defaultOpen;
  });
  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (storageKey && typeof localStorage !== "undefined") {
        localStorage.setItem(`berth.fold.${storageKey}`, next ? "1" : "0");
      }
      return next;
    });
  };
  return (
    <section className="collapsible-group">
      <div className="collapsible-group-head">
        <button
          type="button"
          className="collapsible-group-toggle ctrl-focus"
          aria-expanded={open}
          onClick={toggle}
        >
          <MorphIcon name={open ? "chevron-down" : "chevron-right"} />
          <b>{title}</b>
          <span className="slot-role-pill tabular-nums">{count}</span>
          {!open && summary ? <span className="collapsible-group-hint">{summary}</span> : null}
        </button>
        <span className="toolbar-spacer" />
        {actions ? <div className="toolbar-row">{actions}</div> : null}
      </div>
      <InlineCollapse open={open}>
        <div className="collapsible-group-body">{children}</div>
      </InlineCollapse>
    </section>
  );
}

export function NavRail({
  active,
  collapsed = false,
  subItemsByWorkspace,
  summary,
  spaceBadge,
  pluginCount,
  onSelect,
}: {
  active: WorkspaceKey;
  collapsed?: boolean;
  subItems?: NavSubItem[];
  settingsSubItems?: NavSubItem[];
  subItemsByWorkspace?: Partial<Record<WorkspaceKey, NavSubItem[]>>;
  summary: HeaderSummary | null;
  spaceBadge?: string;
  pluginCount?: number;
  onSelect: (ws: WorkspaceKey) => void;
}) {
  const { t } = useI18n();
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Partial<Record<WorkspaceKey, boolean>>>(() => ({ [active]: true }));
  const railInnerRef = useRef<HTMLDivElement>(null);
  const [pillPos, setPillPos] = useState<{ top: number; height: number; isSub: boolean } | null>(null);
  const isMac = (summary?.platform ?? detectClientPlatform()) === "darwin";
  const modNum = (n: number) => (isMac ? `⌘${n}` : `Ctrl+${n}`);

  useEffect(() => {
    setExpanded((cur) => (cur[active] ? cur : { ...cur, [active]: true }));
  }, [active]);

  const unregAndConflict = (summary?.unreg_count ?? 0) + (summary?.conflict_count ?? 0);
  const hotFreeText = spaceBadge ?? (summary && summary.hot_free_gb >= 0 ? `${Math.round(summary.hot_free_gb)}G` : undefined);

  const sections: {
    group?: string;
    items: {
      key: WorkspaceKey;
      num: number;
      title: string;
      icon: IconName;
      badge?: string | number;
      badgeMeaning?: string;
    }[];
  }[] = [
    {
      items: [
        {
          key: "overview",
          num: 1,
          title: t("common.workspace.overview"),
          icon: "runtime",
          badge: unregAndConflict || undefined,
          badgeMeaning: unregAndConflict > 0 ? t("common.nav.badge.overview", { count: unregAndConflict }) : undefined,
        },
      ],
    },
    {
      group: t("common.nav.group.work"),
      items: [{ key: "projects", num: 2, title: t("common.workspace.projects"), icon: "fleet" }],
    },
    {
      group: t("common.nav.group.device"),
      items: [
        {
          key: "machine",
          num: 3,
          title: t("common.workspace.machine"),
          icon: "terminal",
          badge: (summary?.unreg_count ?? 0) || undefined,
          badgeMeaning: (summary?.unreg_count ?? 0) > 0 ? t("common.nav.badge.machine", { count: summary?.unreg_count ?? 0 }) : undefined,
        },
        { key: "hosts", num: 4, title: t("common.workspace.hosts"), icon: "server" },
      ],
    },
    {
      group: t("common.nav.group.maintain"),
      items: [
        {
          key: "space",
          num: 5,
          title: t("common.workspace.space"),
          icon: "storage",
          badge: hotFreeText,
          badgeMeaning:
            summary && summary.hot_free_gb >= 0 ? t("common.nav.badge.space", { gb: Math.round(summary.hot_free_gb) }) : undefined,
        },
        {
          key: "env",
          num: 6,
          title: t("common.workspace.env"),
          icon: "code",
          badge: (summary?.config_error_cnt ?? 0) || undefined,
          badgeMeaning:
            (summary?.config_error_cnt ?? 0) > 0 ? t("common.nav.badge.env", { count: summary?.config_error_cnt ?? 0 }) : undefined,
        },
      ],
    },
    {
      group: t("common.nav.group.extend"),
      items: [
        {
          key: "plugins",
          num: 7,
          title: t("common.workspace.plugins"),
          icon: "puzzle",
          badge: pluginCount || undefined,
          badgeMeaning: pluginCount ? t("common.nav.badge.plugins", { count: pluginCount }) : undefined,
        },
      ],
    },
  ];

  const activeSubList = subItemsByWorkspace?.[active] ?? [];
  const activeSubKey = activeSubList.find((s) => s.active)?.key ?? "";
  const isActiveExpanded = Boolean(expanded[active]) && activeSubList.length > 0;
  const expandedSig = Object.entries(expanded)
    .filter(([, v]) => v)
    .map(([k]) => k)
    .sort()
    .join(",");

  useLayoutEffect(() => {
    const container = railInnerRef.current;
    if (!container) return;
    const syncPill = () => {
      const subTarget =
        isActiveExpanded && activeSubKey
          ? container.querySelector<HTMLElement>(`[data-nav-sub="${active}:${activeSubKey}"]`)
          : null;
      const target = subTarget ?? container.querySelector<HTMLElement>(`[data-nav-key="${active}"]`);
      if (target && target.offsetHeight > 0) {
        const cRect = container.getBoundingClientRect();
        const tRect = target.getBoundingClientRect();
        const top = Math.round(tRect.top - cRect.top + container.scrollTop);
        const height = Math.round(tRect.height);
        const isSub = Boolean(subTarget);
        setPillPos((prev) =>
          prev && prev.top === top && prev.height === height && prev.isSub === isSub
            ? prev
            : { top, height, isSub },
        );
      } else {
        setPillPos((prev) => (prev === null ? prev : null));
      }
    };
    syncPill();

    let rafId = 0;
    const endAt = performance.now() + MOTION_MS.normal + 60;
    const followTransition = (now: number) => {
      syncPill();
      if (now < endAt) {
        rafId = requestAnimationFrame(followTransition);
      }
    };
    rafId = requestAnimationFrame(followTransition);

    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(syncPill);
      ro.observe(container);
      container.querySelectorAll<HTMLElement>(".rail-top-stack, .rail-footer, .collapse-grid-inner").forEach((el) => {
        ro.observe(el);
      });
      return () => {
        if (rafId) cancelAnimationFrame(rafId);
        ro.disconnect();
      };
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [active, activeSubKey, isActiveExpanded, expandedSig]);

  const handleParentClick = (ws: WorkspaceKey, hasSubs: boolean) => {
    if (ws === active && hasSubs) {
      setExpanded((cur) => ({ ...cur, [ws]: !cur[ws] }));
      return;
    }
    if (hasSubs) {
      setExpanded((cur) => ({ ...cur, [ws]: true }));
    }
    onSelect(ws);
  };

  const toggleSubMenuOnly = (ws: WorkspaceKey) => {
    setExpanded((cur) => ({ ...cur, [ws]: !cur[ws] }));
  };

  const isSettingsActive = active === "settings";
  const settingsSubs = subItemsByWorkspace?.settings ?? [];
  const settingsOpen = Boolean(expanded.settings) && settingsSubs.length > 0;

  return (
    <nav ref={railInnerRef} className="nav-rail" aria-label={t("common.nav.ariaLabel")}>
      {pillPos ? (
        <span
          className="nav-active-pill"
          data-sub={pillPos.isSub ? "true" : undefined}
          aria-hidden="true"
          style={{
            transform: `translateY(${pillPos.top}px)`,
            height: `${pillPos.height}px`,
          }}
        />
      ) : null}

      <div className="rail-top-stack">
        {sections.map((sec, sIdx) => (
          <div key={sIdx} className="nav-group">
            {sec.group ? <div className="nav-section-title">{sec.group}</div> : null}
            {sec.items.map((it) => {
              const isActive = active === it.key;
              const subs = subItemsByWorkspace?.[it.key] ?? [];
              const hasSubs = subs.length > 0;
              const isOpen = Boolean(expanded[it.key]) && hasSubs;
              const collapsedTipLabel = it.badgeMeaning ? `${it.title} · ${it.badgeMeaning}` : it.title;
              return (
                <div key={it.key} className="nav-entry-wrap">
                  <div className="nav-item-row" data-has-subs={hasSubs ? "true" : undefined}>
                    <Tooltip
                      label={collapsed ? collapsedTipLabel : undefined}
                      shortcut={collapsed ? modNum(it.num) : undefined}
                      placement="right"
                      className="nav-tip-anchor"
                    >
                      <button
                        type="button"
                        data-nav-key={it.key}
                        className="nav-item ctrl-focus"
                        aria-current={isActive && !isOpen ? "page" : undefined}
                        aria-expanded={hasSubs ? isOpen : undefined}
                        aria-label={it.title}
                        onMouseEnter={() => setHoveredKey(it.key)}
                        onMouseLeave={() => setHoveredKey(null)}
                        onClick={() => handleParentClick(it.key, hasSubs)}
                      >
                        <span className="nav-item-icon">
                          <MorphIcon name={it.icon} hovered={hoveredKey === it.key} />
                        </span>
                        <span className="nav-item-copy">
                          <span className="nav-item-title">{it.title}</span>
                        </span>
                        {it.badge !== undefined ? (
                          !collapsed && it.badgeMeaning ? (
                            <Tooltip label={it.badgeMeaning} placement="right">
                              <span className="nav-badge tabular-nums">{it.badge}</span>
                            </Tooltip>
                          ) : (
                            <span className="nav-badge tabular-nums">{it.badge}</span>
                          )
                        ) : null}
                      </button>
                    </Tooltip>
                    {hasSubs ? (
                      <button
                        type="button"
                        className="nav-item-chevron nav-item-chevron-btn ctrl-focus"
                        aria-label={
                          isOpen
                            ? t("common.nav.collapseSub", { title: it.title })
                            : t("common.nav.expandSub", { title: it.title })
                        }
                        aria-expanded={isOpen}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleSubMenuOnly(it.key);
                        }}
                      >
                        <MorphIcon name={isOpen ? "chevron-down" : "chevron-right"} />
                      </button>
                    ) : null}
                  </div>
                  {hasSubs ? (
                    <div
                      className="collapse-grid nav-sub-collapse"
                      data-open={isOpen ? "true" : "false"}
                      aria-hidden={!isOpen}
                      inert={!isOpen}
                    >
                      <div className="collapse-grid-inner">
                        <div className="nav-sub" role="group" aria-label={t("common.nav.subGroupAria", { title: it.title })}>
                          {subs.map((sub) => {
                            const badgeVal = sub.badge ?? sub.count;
                            return (
                              <button
                                key={sub.key}
                                type="button"
                                data-nav-sub={`${it.key}:${sub.key}`}
                                data-active={sub.active ? "true" : undefined}
                                className="nav-sub-item ctrl-focus"
                                aria-current={sub.active ? "page" : undefined}
                                tabIndex={isOpen ? 0 : -1}
                                onClick={sub.onSelect}
                              >
                                <span>{sub.label}</span>
                                {badgeVal !== undefined && badgeVal !== "" && badgeVal !== 0 ? (
                                  <em className="tabular-nums">{badgeVal}</em>
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ))}
      </div>

      <div className="rail-footer">
        {settingsSubs.length > 0 ? (
          <div
            className="collapse-grid nav-sub-collapse"
            data-open={settingsOpen ? "true" : "false"}
            aria-hidden={!settingsOpen}
            inert={!settingsOpen}
          >
            <div className="collapse-grid-inner">
              <div className="nav-sub nav-sub-foot" role="group" aria-label={t("common.nav.settingsSubGroupAria")}>
                {settingsSubs.map((sub) => {
                  const badgeVal = sub.badge ?? sub.count;
                  return (
                    <button
                      key={sub.key}
                      type="button"
                      data-nav-sub={`settings:${sub.key}`}
                      data-active={sub.active ? "true" : undefined}
                      className="nav-sub-item ctrl-focus"
                      aria-current={sub.active ? "page" : undefined}
                      tabIndex={settingsOpen ? 0 : -1}
                      onClick={sub.onSelect}
                    >
                      <span>{sub.label}</span>
                      {badgeVal !== undefined && badgeVal !== "" && badgeVal !== 0 ? (
                        <em className="tabular-nums">{badgeVal}</em>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        ) : null}
        <div className="nav-item-row" data-has-subs={settingsSubs.length > 0 ? "true" : undefined}>
          <Tooltip
            label={collapsed ? t("common.workspace.settings") : undefined}
            shortcut={collapsed ? modNum(8) : undefined}
            placement="right"
            className="nav-tip-anchor"
          >
            <button
              type="button"
              data-nav-key="settings"
              className="nav-item ctrl-focus"
              aria-current={isSettingsActive && !settingsOpen ? "page" : undefined}
              aria-expanded={settingsSubs.length > 0 ? settingsOpen : undefined}
              aria-label={t("common.workspace.settings")}
              onMouseEnter={() => setHoveredKey("settings")}
              onMouseLeave={() => setHoveredKey(null)}
              onClick={() => handleParentClick("settings", settingsSubs.length > 0)}
            >
              <span className="nav-item-icon">
                <MorphIcon name="layers" hovered={hoveredKey === "settings"} />
              </span>
              <span className="nav-item-copy">
                <span className="nav-item-title">{t("common.workspace.settings")}</span>
              </span>
            </button>
          </Tooltip>
          {settingsSubs.length > 0 ? (
            <button
              type="button"
              className="nav-item-chevron nav-item-chevron-btn ctrl-focus"
              aria-label={settingsOpen ? t("common.nav.collapseSettingsSub") : t("common.nav.expandSettingsSub")}
              aria-expanded={settingsOpen}
              onClick={(event) => {
                event.stopPropagation();
                toggleSubMenuOnly("settings");
              }}
            >
              <MorphIcon name={settingsOpen ? "chevron-down" : "chevron-right"} />
            </button>
          ) : null}
        </div>
      </div>
    </nav>
  );
}
