import { useState, type ReactNode } from "react";
import { type HeaderSummary } from "../../api/types";
import { berthApi, detectClientPlatform } from "../../api/client";
import { useI18n, type LocalePref } from "../../i18n";
import { MorphIcon, IconButton, Pressable } from "../buttons";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint, Tooltip } from "../overlays";
import { getWorkspaceTitle, type WorkspaceKey, type TitleBreadcrumb, type TitleSubTab, type TitleSubTabsMore } from "./workspace";
import { OverflowSegmentedPicker } from "../form";

export function TitleBar({
  activeWorkspace,
  breadcrumb,
  subTabs,
  subTabsMore,
  activeSubTab,
  onSelectSubTab,
  pageTools,
  sidebarCollapsed,
  sidebarToggleBlocked,
  onToggleSidebar,
  rightDockOpen,
  rightDockDisabled,
  onToggleRightDock,
  onOpenPalette,
  onOpenActivity,
  runningTasksCount = 0,
  runningTasksPct = 0,
  pendingApprovalsCount = 0,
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
  subTabs?: TitleSubTab[];
  subTabsMore?: TitleSubTabsMore;
  activeSubTab?: string;
  onSelectSubTab?: (next: string) => void;
  pageTools?: ReactNode;
  sidebarCollapsed?: boolean;
  /** 屏宽不足以容纳展开的侧栏：按钮仍可点（点击给出提示），悬浮提示直接说明原因。 */
  sidebarToggleBlocked?: boolean;
  onToggleSidebar?: () => void;
  rightDockOpen?: boolean;
  rightDockDisabled?: boolean;
  onToggleRightDock?: () => void;
  onOpenPalette?: () => void;
  onOpenActivity?: () => void;
  runningTasksCount?: number;
  runningTasksPct?: number;
  pendingApprovalsCount?: number;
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
  const [subMoreAnchor, setSubMoreAnchor] = useState<MenuAnchorPoint | null>(null);
  const platform = summary?.platform ?? detectClientPlatform();
  const isMac = platform === "darwin";
  const shortcutLabel = isMac ? "⌘K" : "Ctrl+K";
  const modSidebar = isMac ? "⌘B" : "Ctrl+B";
  const modRightDock = isMac ? "⌘\\" : "Ctrl+\\";
  const ringCircumference = 2 * Math.PI * 7;
  const ringDash = runningTasksCount > 0 ? (ringCircumference * Math.max(8, runningTasksPct)) / 100 : 0;
  const activityTipLabel =
    runningTasksCount > 0
      ? t("common.titlebar.tasksRunningTip", { count: runningTasksCount })
      : pendingApprovalsCount > 0
        ? t("common.titlebar.approvalsTip", { count: pendingApprovalsCount })
        : t("common.titlebar.activityCenter");

  const workspaceTitle = getWorkspaceTitle(activeWorkspace);
  const hasSubTabs = Boolean(subTabs && subTabs.length > 0 && activeSubTab && onSelectSubTab);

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
              label={
                sidebarToggleBlocked
                  ? t("common.titlebar.sidebarNoRoom")
                  : sidebarCollapsed
                    ? t("common.titlebar.expandSidebar")
                    : t("common.titlebar.collapseSidebar")
              }
              shortcut={modSidebar}
              onClick={onToggleSidebar}
            />
          </span>
        ) : null}
      </div>

      <div className="titlebar-mid">
        <Tooltip label={breadcrumb?.subtitleHint ?? undefined} placement="bottom">
          <div className="crumb">
            <b className="titlebar-page-title">
              {breadcrumb?.parentLabel ?? breadcrumb?.currentLabel ?? workspaceTitle}
            </b>
          </div>
        </Tooltip>
        {hasSubTabs ? (
          <div className="titlebar-subtabs-cluster">
            <OverflowSegmentedPicker
              size="sm"
              className="titlebar-no-drag"
              options={subTabs!.map((tab) => ({ value: tab.value, label: tab.label, count: tab.badge }))}
              value={activeSubTab!}
              onChange={(next) => onSelectSubTab?.(next)}
              ariaLabel={t("common.v2.titlebar.subTabsAria", { title: workspaceTitle })}
            />
            {subTabsMore ? (
              <span className="titlebar-no-drag titlebar-subtabs-more">
                <Pressable
                  className="titlebar-more-btn"
                  aria-label={subTabsMore.ariaLabel}
                  aria-haspopup="menu"
                  aria-expanded={Boolean(subMoreAnchor)}
                  data-active={subTabsMore.active ? "true" : undefined}
                  data-open={subMoreAnchor ? "true" : undefined}
                  onClick={(event) => setSubMoreAnchor(subMoreAnchor ? null : menuAnchor(event))}
                >
                  <span>{subTabsMore.label}</span>
                  <MorphIcon name="chevron-down" />
                </Pressable>
                {subMoreAnchor ? (
                  <AnchoredMenu
                    anchor={subMoreAnchor}
                    onClose={() => setSubMoreAnchor(null)}
                    label={subTabsMore.ariaLabel}
                    items={subTabsMore.items}
                  />
                ) : null}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="titlebar-right titlebar-no-drag">
        {pageTools ? <div className="titlebar-tools">{pageTools}</div> : null}
        {extraActions}
        {onOpenPalette ? (
          <Tooltip label={t("common.titlebar.paletteTip")} shortcut={shortcutLabel} placement="bottom">
            <Pressable
              className="cmdk-trigger"
              onClick={onOpenPalette}
              aria-label={t("common.titlebar.paletteAria", { shortcut: shortcutLabel })}
            >
              <MorphIcon name="search" />
              <span className="cmdk-label">{t("common.titlebar.paletteLabel")}</span>
              <kbd className="kbd-hint">{isMac ? "⌘K" : "Ctrl K"}</kbd>
            </Pressable>
          </Tooltip>
        ) : null}
        {onOpenActivity ? (
          <Tooltip label={activityTipLabel} shortcut={t("common.titlebar.middleClickNewWin")} placement="bottom">
            <Pressable
              className="titlebar-activity-btn"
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
                {runningTasksCount > 0 ? t("common.titlebar.tasksRunningShort", { count: runningTasksCount }) : t("common.workspace.activity")}
              </span>
              {pendingApprovalsCount > 0 ? (
                <span className="activity-approval-badge tabular-nums">{pendingApprovalsCount}</span>
              ) : null}
            </Pressable>
          </Tooltip>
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
          <Pressable className="win-btn win-btn-min" aria-label={t("common.window.minimise")} onClick={onMinimise}>
            <MorphIcon name="minimise" />
          </Pressable>
          <Pressable
            className="win-btn win-btn-max"
            aria-label={maximised ? t("common.window.restore") : t("common.window.maximise")}
            onClick={onToggleMaximise}
          >
            <MorphIcon name={maximised ? "restore" : "maximise"} />
          </Pressable>
          <Pressable className="win-btn win-btn-close" aria-label={t("common.window.close")} onClick={onHideToTray}>
            <MorphIcon name="close" />
          </Pressable>
        </div>
      ) : null}
    </header>
  );
}
