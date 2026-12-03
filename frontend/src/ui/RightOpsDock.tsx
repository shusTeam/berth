import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { WindowSizeTier } from "../api/client";
import { useI18n } from "../i18n";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "./AnchoredMenu";
import { InlineCollapse } from "./controls";
import { MOTION_MS } from "./designTokens";
import { MorphIcon, type IconName } from "./MorphIcon";
import { IconButton, type BadgeTone } from "./primitives";
import { prefersReducedMotion, usePresence } from "./usePresence";

export type OverviewCardMode = "collapsed" | "docked";

const OVERVIEW_PIN_STORAGE_KEY = "berth.overviewCard.pinned";
const OVERVIEW_MANUAL_STORAGE_KEY = "berth.overviewCard.manual";

export function computeWindowSizeTier(width: number): WindowSizeTier {
  if (width < 921) return "compact";
  if (width < 1361) return "normal";
  if (width < 1841) return "large";
  return "xlarge";
}

/**
 * 第 3 列「概览」圆角窄卡片控制器：
 * - xlarge 档：即使第 4 列「右边栏目」同时打开，也默认四栏同屏展开；
 * - large 档：未开「右边栏目」时自动展开；打开「右边栏目」且窗体无法再扩宽时，未钉住则自动让位，钉住则常驻；
 * - normal / compact 档：默认收起，支持手动展开或钉住。
 */
export function useOverviewCardController(
  shellWidth: number,
  rightPaneOpen = false,
  forceCollapseForMainProtect = false,
) {
  const tier = computeWindowSizeTier(shellWidth);
  const [pinned, setPinned] = useState<boolean>(() => {
    if (typeof localStorage === "undefined") return false;
    return localStorage.getItem(OVERVIEW_PIN_STORAGE_KEY) === "1";
  });
  const [manual, setManual] = useState<"auto" | "open" | "closed">(() => {
    if (typeof localStorage === "undefined") return "auto";
    const raw = localStorage.getItem(OVERVIEW_MANUAL_STORAGE_KEY);
    return raw === "open" || raw === "closed" ? raw : "auto";
  });

  let isOpen = false;
  if (forceCollapseForMainProtect) {
    isOpen = false;
  } else if (tier === "compact") {
    isOpen = pinned;
  } else if (pinned) {
    isOpen = true;
  } else if (manual === "closed") {
    isOpen = false;
  } else if (tier === "xlarge") {
    isOpen = true;
  } else if (tier === "large") {
    isOpen = !rightPaneOpen;
  } else {
    isOpen = manual === "open" && !rightPaneOpen;
  }

  const mode: OverviewCardMode = isOpen ? "docked" : "collapsed";

  const togglePin = useCallback(() => {
    setPinned((prev) => {
      const next = !prev;
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(OVERVIEW_PIN_STORAGE_KEY, next ? "1" : "0");
        if (next) localStorage.setItem(OVERVIEW_MANUAL_STORAGE_KEY, "open");
      }
      if (next) setManual("open");
      return next;
    });
  }, []);

  const openCard = useCallback(() => {
    setManual("open");
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OVERVIEW_MANUAL_STORAGE_KEY, "open");
    }
  }, []);

  const closeCard = useCallback(() => {
    setPinned(false);
    setManual("closed");
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OVERVIEW_PIN_STORAGE_KEY, "0");
      localStorage.setItem(OVERVIEW_MANUAL_STORAGE_KEY, "closed");
    }
  }, []);

  const toggleCard = useCallback(() => {
    if (isOpen) {
      closeCard();
    } else {
      openCard();
    }
  }, [isOpen, closeCard, openCard]);

  const resetToAuto = useCallback(() => {
    setManual("auto");
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OVERVIEW_MANUAL_STORAGE_KEY, "auto");
    }
  }, []);

  return {
    tier,
    mode,
    isOpen,
    pinned,
    openCard,
    closeCard,
    toggleCard,
    togglePin,
    resetToAuto,
  };
}

export function OverviewActionRow({
  icon,
  label,
  diffAdded,
  diffRemoved,
  statText,
  onClick,
  onPopout,
  popoutLabel,
  trailingChevron,
}: {
  icon: IconName;
  label: string;
  diffAdded?: number;
  diffRemoved?: number;
  statText?: string;
  onClick: () => void;
  onPopout?: () => void;
  popoutLabel?: string;
  trailingChevron?: boolean;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const showDiff = (diffAdded ?? 0) > 0 || (diffRemoved ?? 0) > 0;

  return (
    <div
      className="right-ops-action-item"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className="right-ops-action-row ctrl-focus"
        onClick={onClick}
        onAuxClick={
          onPopout
            ? (event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                onPopout();
              }
            : undefined
        }
      >
        <span className="right-ops-action-icon">
          <MorphIcon name={icon} hovered={hovered} />
        </span>
        <span className="right-ops-action-label">{label}</span>
        {showDiff || statText ? (
          <span className="right-ops-action-stats tabular-nums">
            {showDiff ? (
              <>
                <span className="right-ops-diff-add">+{diffAdded ?? 0}</span>
                <span className="right-ops-diff-del">-{diffRemoved ?? 0}</span>
              </>
            ) : null}
            {statText ? <span className="right-ops-action-stat-muted">{statText}</span> : null}
          </span>
        ) : null}
        {trailingChevron && !onPopout ? (
          <span className="right-ops-action-trail" aria-hidden="true">
            <MorphIcon name="chevron-right" />
          </span>
        ) : null}
      </button>
      {onPopout ? (
        <IconButton
          icon="external"
          label={popoutLabel ?? t("common.ops.openInNewWindow", { label })}
          onClick={(event) => {
            event.stopPropagation();
            onPopout();
          }}
        />
      ) : null}
    </div>
  );
}

export function OverviewFoldSection({
  title,
  count,
  storageKey,
  defaultOpen = true,
  hideWhenEmpty = false,
  children,
}: {
  title: string;
  count?: number | string;
  storageKey?: string;
  defaultOpen?: boolean;
  hideWhenEmpty?: boolean;
  children?: ReactNode;
}) {
  const [manualByKey, setManualByKey] = useState<Record<string, boolean>>({});
  const effectiveKey = storageKey ?? title;

  if (hideWhenEmpty && count === 0) {
    return null;
  }

  let persisted: boolean | null = null;
  if (effectiveKey in manualByKey) {
    persisted = manualByKey[effectiveKey];
  } else if (storageKey && typeof localStorage !== "undefined") {
    const saved = localStorage.getItem(`berth.fold.${storageKey}`);
    if (saved === "1") persisted = true;
    else if (saved === "0") persisted = false;
  }

  const hasBody = children !== undefined && children !== null && children !== false;
  const open = hasBody ? (persisted !== null ? persisted : defaultOpen) : false;

  const toggle = () => {
    if (!hasBody) return;
    const next = !open;
    setManualByKey((prev) => ({ ...prev, [effectiveKey]: next }));
    if (storageKey && typeof localStorage !== "undefined") {
      localStorage.setItem(`berth.fold.${storageKey}`, next ? "1" : "0");
    }
  };

  return (
    <section className="right-ops-fold">
      <button
        type="button"
        className="right-ops-fold-trigger ctrl-focus"
        aria-expanded={hasBody ? open : undefined}
        onClick={toggle}
      >
        <span>{title}</span>
        {count !== undefined ? <span className="right-ops-count-pill tabular-nums">{count}</span> : null}
        <span className="toolbar-spacer" />
        {hasBody ? <MorphIcon name={open ? "chevron-down" : "chevron-right"} /> : null}
      </button>
      {hasBody ? (
        <InlineCollapse open={open}>
          <div className="right-ops-fold-body">{children}</div>
        </InlineCollapse>
      ) : null}
    </section>
  );
}

export interface TimelineStepView {
  id: string;
  title: string;
  tone: "ok" | "info" | "warn" | "danger" | "neutral";
  durationLabel?: string;
}

export function OverviewRunTimeline({
  headline,
  tone = "ok",
  steps,
  footerLeft,
  footerRight,
  onSelectRun,
}: {
  headline: string;
  tone?: "ok" | "info" | "warn" | "danger" | "neutral";
  steps: TimelineStepView[];
  footerLeft?: string;
  footerRight?: string;
  onSelectRun?: () => void;
}) {
  return (
    <div className="ops-timeline">
      <div className="ops-timeline-status-head">
        <span className="ops-timeline-ring" data-tone={tone} aria-hidden="true">
          <MorphIcon name={tone === "danger" ? "close" : tone === "info" || tone === "warn" ? "activity" : "check"} />
        </span>
        {onSelectRun ? (
          <button type="button" className="btn btn-sm ctrl-focus" onClick={onSelectRun}>
            <strong>{headline}</strong>
          </button>
        ) : (
          <strong>{headline}</strong>
        )}
      </div>
      {steps.length > 0 ? (
        <div className="ops-timeline-steps">
          {steps.map((step) => (
            <div key={step.id} className="ops-timeline-step">
              <span className="ops-timeline-dot" data-tone={step.tone} aria-hidden="true" />
              <span className="ops-timeline-step-title" title={step.title}>
                {step.title}
              </span>
              <span className="ops-timeline-step-dur tabular-nums">{step.durationLabel ?? "—"}</span>
            </div>
          ))}
        </div>
      ) : null}
      {footerLeft || footerRight ? (
        <div className="ops-timeline-foot tabular-nums">
          <span>{footerLeft ?? ""}</span>
          <span>{footerRight ?? ""}</span>
        </div>
      ) : null}
    </div>
  );
}

export interface MeterCapsuleSpec {
  tag: string;
  pct?: number | null;
  valueText?: string;
  tone?: BadgeTone;
}

export function OverviewMeterCapsule({
  tag,
  pct,
  valueText,
  tone,
}: MeterCapsuleSpec) {
  const { t } = useI18n();
  const hasValidPct = typeof pct === "number" && Number.isFinite(pct) && pct >= 0;
  const clampedPct = hasValidPct ? Math.max(0, Math.min(100, Math.round(pct))) : null;
  const displayValue = valueText ?? (clampedPct !== null ? `${clampedPct}%` : t("common.unknown"));
  const resolvedTone =
    tone ??
    (clampedPct === null
      ? "neutral"
      : clampedPct >= 95
        ? "danger"
        : clampedPct >= 85
          ? "warn"
          : "accent");

  return (
    <span className="ops-meter-capsule tabular-nums" aria-label={`${tag} ${displayValue}`}>
      <span className="ops-meter-capsule-tag">{tag}</span>
      <span className="ops-meter-capsule-val">{displayValue}</span>
      {clampedPct !== null ? (
        <span
          className="ops-meter-capsule-bar"
          data-tone={resolvedTone}
          style={{ width: `${clampedPct}%` }}
          aria-hidden="true"
        />
      ) : null}
    </span>
  );
}

export function OverviewMeterRow({
  label,
  capsules,
}: {
  label: string;
  capsules: MeterCapsuleSpec[];
}) {
  return (
    <div className="ops-meter-row">
      <span className="ops-meter-row-label" title={label}>
        {label}
      </span>
      <div className="ops-meter-capsules">
        {capsules.map((cap) => (
          <OverviewMeterCapsule key={cap.tag} {...cap} />
        ))}
      </div>
    </div>
  );
}

export interface HotspotTipItem {
  id: string;
  tone: "danger" | "warn" | "info" | "ok" | "accent";
  title: string;
  stat?: string;
  onAction?: () => void;
}

export function OverviewHotspotSection({
  title,
  tips,
  meters,
  storageKey = "dock.hotspots",
}: {
  title?: string;
  tips: HotspotTipItem[];
  meters?: { label: string; capsules: MeterCapsuleSpec[] }[];
  storageKey?: string;
}) {
  const { t } = useI18n();
  const validMeters = (meters ?? []).filter((m) => m.capsules.length > 0);
  const badgeCount = tips.length > 0 ? tips.length : validMeters.reduce((s, m) => s + m.capsules.length, 0);
  if (tips.length === 0 && validMeters.length === 0) return null;

  return (
    <OverviewFoldSection title={title ?? t("common.ops.hotspots")} count={badgeCount} storageKey={storageKey} defaultOpen>
      {tips.length > 0 ? (
        <div className="ops-hotspot-tips">
          {tips.map((tip) =>
            tip.onAction ? (
              <button
                key={tip.id}
                type="button"
                className="ops-hotspot-tip ctrl-focus"
                data-tone={tip.tone}
                onClick={tip.onAction}
              >
                <span className="ops-hotspot-dot" data-tone={tip.tone} aria-hidden="true" />
                <span className="ops-hotspot-text" title={tip.title}>
                  {tip.title}
                </span>
                {tip.stat ? <span className="ops-hotspot-stat tabular-nums">{tip.stat}</span> : null}
                <span className="ops-hotspot-trail" aria-hidden="true">
                  <MorphIcon name="chevron-right" />
                </span>
              </button>
            ) : (
              <div key={tip.id} className="ops-hotspot-tip" data-static="true" data-tone={tip.tone}>
                <span className="ops-hotspot-dot" data-tone={tip.tone} aria-hidden="true" />
                <span className="ops-hotspot-text" title={tip.title}>
                  {tip.title}
                </span>
                {tip.stat ? <span className="ops-hotspot-stat tabular-nums">{tip.stat}</span> : null}
              </div>
            ),
          )}
        </div>
      ) : null}
      {validMeters.length > 0 ? (
        <div className="ops-meter-list">
          {validMeters.map((m) => (
            <OverviewMeterRow key={m.label} label={m.label} capsules={m.capsules} />
          ))}
        </div>
      ) : null}
    </OverviewFoldSection>
  );
}

/** 页面辅助区块可收起条（统计图 / 矩形树图 / 端口段 / 状态环统一折叠记忆）。 */
export function TuckStrip({
  title,
  summary,
  storageKey,
  defaultOpen = false,
  actions,
  children,
}: {
  title: string;
  summary?: ReactNode;
  storageKey: string;
  defaultOpen?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<boolean>(() => {
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(`berth.fold.${storageKey}`);
      if (saved === "1") return true;
      if (saved === "0") return false;
    }
    return defaultOpen;
  });
  const [hovered, setHovered] = useState(false);

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(`berth.fold.${storageKey}`, next ? "1" : "0");
      }
      return next;
    });
  };

  return (
    <section className="tuck-strip">
      <div className="tuck-strip-head">
        <button
          type="button"
          className="tuck-strip-toggle ctrl-focus"
          aria-expanded={open}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onClick={toggle}
        >
          <MorphIcon name={open ? "chevron-down" : "chevron-right"} hovered={hovered} />
          <strong>{title}</strong>
          {summary ? <span className="tuck-strip-summary">{summary}</span> : null}
        </button>
        {actions ? <div className="toolbar-row">{actions}</div> : null}
      </div>
      <InlineCollapse open={open}>
        <div className="tuck-strip-body">{children}</div>
      </InlineCollapse>
    </section>
  );
}

/**
 * 第 3 列「概览」轻量伴随圆角窄卡（位于主内容右侧，绝不被具体工具顶掉）：
 * 右上角仅保留「钉住」与「更多菜单」，通过 usePresence + 定宽内胆实现零文字重排平滑开合。
 */
export function OverviewCard({
  mode,
  title,
  pinned,
  onTogglePin,
  onClose,
  menuItems,
  children,
}: {
  mode: OverviewCardMode;
  title?: string;
  pinned: boolean;
  onTogglePin: () => void;
  onClose: () => void;
  menuItems?: { label: string; onSelect: () => void }[];
  children: ReactNode;
}) {
  const { t } = useI18n();
  const effectiveTitle = title ?? t("common.workspace.overview");
  const isDocked = mode === "docked";
  const { mounted, stage } = usePresence(isDocked, MOTION_MS.normal);
  const [expanded, setExpanded] = useState<boolean>(() => isDocked);
  const [menuAnchorPt, setMenuAnchorPt] = useState<MenuAnchorPoint | null>(null);

  useEffect(() => {
    if (!isDocked) {
      setExpanded(false);
      setMenuAnchorPt(null);
      return undefined;
    }
    if (prefersReducedMotion()) {
      setExpanded(true);
      return undefined;
    }
    const raf = requestAnimationFrame(() => setExpanded(true));
    return () => cancelAnimationFrame(raf);
  }, [isDocked]);

  if (!mounted) return null;

  const combinedMenu = [
    ...(menuItems ?? []),
    { label: t("common.ops.collapseOverview"), onSelect: onClose },
  ];

  return (
    <aside
      className="overview-float-card"
      data-stage={stage}
      data-expanded={expanded ? "true" : "false"}
      inert={mode !== "docked" || undefined}
      aria-label={t("common.ops.overviewCardAria", { title: effectiveTitle })}
    >
      <div className="right-ops-surface">
        <header className="right-ops-head">
          <div className="right-ops-head-titles">
            <span className="right-ops-head-title" title={effectiveTitle}>
              {effectiveTitle}
            </span>
          </div>
          <div className="right-ops-head-controls">
            <IconButton
              icon={pinned ? "pin" : "unpin"}
              label={pinned ? t("common.ops.unpinOverview") : t("common.ops.pinOverview")}
              pressed={pinned}
              onClick={() => onTogglePin()}
            />
            <IconButton
              icon="menu"
              label={t("common.ops.moreOverviewOptions")}
              expanded={Boolean(menuAnchorPt)}
              onClick={(event) => setMenuAnchorPt(menuAnchor(event))}
            />
            {menuAnchorPt ? (
              <AnchoredMenu
                anchor={menuAnchorPt}
                label={t("common.ops.overviewOptions")}
                onClose={() => setMenuAnchorPt(null)}
                items={combinedMenu.map((it) => ({ label: it.label, action: it.onSelect }))}
              />
            ) : null}
          </div>
        </header>
        <div className="right-ops-body">
          {children}
        </div>
      </div>
    </aside>
  );
}
