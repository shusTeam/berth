import { useLayoutEffect, useRef, useState } from "react";
import { type HeaderSummary } from "../../api/types";
import { detectClientPlatform } from "../../api/client";
import { MorphIcon, type IconName, Pressable } from "../buttons";
import { Tooltip } from "../overlays";
import { type WorkspaceKey } from "./workspace";
import { useI18n } from "../../i18n";

/**
 * 极简一级桌面源列表导航（ADR 0046）：
 * - 移除后台式二级展开菜单树，二级子视图由单层 Unified Titlebar 分段器承载；
 * - 保留平滑滑动胶囊、分组留白、窄轨收起与快捷键提示。
 */
export function NavRail({
  active,
  collapsed = false,
  summary,
  spaceBadge,
  pluginCount,
  onSelect,
}: {
  active: WorkspaceKey;
  collapsed?: boolean;
  summary: HeaderSummary | null;
  spaceBadge?: string;
  pluginCount?: number;
  onSelect: (ws: WorkspaceKey) => void;
}) {
  const { t } = useI18n();
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const railInnerRef = useRef<HTMLDivElement>(null);
  const [pillPos, setPillPos] = useState<{ top: number; height: number } | null>(null);
  const isMac = (summary?.platform ?? detectClientPlatform()) === "darwin";
  const modNum = (n: number) => (isMac ? `⌘${n}` : `Ctrl+${n}`);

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
      badgeTone?: "warn";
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
          badgeTone: unregAndConflict > 0 ? "warn" : undefined,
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
          badgeTone: (summary?.unreg_count ?? 0) > 0 ? "warn" : undefined,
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
          badgeTone: (summary?.config_error_cnt ?? 0) > 0 ? "warn" : undefined,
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

  useLayoutEffect(() => {
    const container = railInnerRef.current;
    if (!container) return;
    const syncPill = () => {
      const target = container.querySelector<HTMLElement>(`[data-nav-key="${active}"]`);
      if (target && target.offsetHeight > 0) {
        const cRect = container.getBoundingClientRect();
        const tRect = target.getBoundingClientRect();
        const top = Math.round(tRect.top - cRect.top + container.scrollTop);
        const height = Math.round(tRect.height);
        setPillPos((prev) => (prev && prev.top === top && prev.height === height ? prev : { top, height }));
      } else {
        setPillPos((prev) => (prev === null ? prev : null));
      }
    };
    syncPill();

    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(syncPill);
      ro.observe(container);
      container.querySelectorAll<HTMLElement>(".rail-top-stack, .rail-footer").forEach((el) => {
        ro.observe(el);
      });
      return () => ro.disconnect();
    }
    return undefined;
  }, [active, collapsed]);

  const isSettingsActive = active === "settings";

  return (
    <nav ref={railInnerRef} className="nav-rail" aria-label={t("common.nav.ariaLabel")}>
      {pillPos ? (
        <span
          className="nav-active-pill"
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
              const collapsedTipLabel = it.badgeMeaning ? `${it.title} · ${it.badgeMeaning}` : it.title;
              return (
                <div key={it.key} className="nav-item-row">
                  <Tooltip
                    label={collapsed ? collapsedTipLabel : undefined}
                    shortcut={collapsed ? modNum(it.num) : undefined}
                    placement="right"
                    className="nav-tip-anchor"
                  >
                    <Pressable
                      data-nav-key={it.key}
                      className="nav-item"
                      aria-current={isActive ? "page" : undefined}
                      aria-label={it.title}
                      onMouseEnter={() => setHoveredKey(it.key)}
                      onMouseLeave={() => setHoveredKey(null)}
                      onClick={() => onSelect(it.key)}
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
                            <span className="nav-badge tabular-nums" data-tone={it.badgeTone}>{it.badge}</span>
                          </Tooltip>
                        ) : (
                          <span className="nav-badge tabular-nums" data-tone={it.badgeTone}>{it.badge}</span>
                        )
                      ) : null}
                    </Pressable>
                  </Tooltip>
                </div>
              );
            })}
          </div>
        ))}
      </div>

      <div className="rail-footer">
        <div className="nav-item-row">
          <Tooltip
            label={collapsed ? t("common.workspace.settings") : undefined}
            shortcut={collapsed ? modNum(8) : undefined}
            placement="right"
            className="nav-tip-anchor"
          >
            <Pressable
              data-nav-key="settings"
              className="nav-item"
              aria-current={isSettingsActive ? "page" : undefined}
              aria-label={t("common.workspace.settings")}
              onMouseEnter={() => setHoveredKey("settings")}
              onMouseLeave={() => setHoveredKey(null)}
              onClick={() => onSelect("settings")}
            >
              <span className="nav-item-icon">
                <MorphIcon name="layers" hovered={hoveredKey === "settings"} />
              </span>
              <span className="nav-item-copy">
                <span className="nav-item-title">{t("common.workspace.settings")}</span>
              </span>
            </Pressable>
          </Tooltip>
        </div>
      </div>
    </nav>
  );
}
