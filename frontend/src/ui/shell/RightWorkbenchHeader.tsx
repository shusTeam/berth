import type { ReactNode } from "react";
import { IconButton } from "../buttons";
import type { RightWorkbenchTarget } from "./RightWorkbenchPane";
import { useI18n } from "../../i18n";

/** 右侧面板头：状态点、标题与弹出/全屏/关闭控件（从 RightWorkbenchPane 原样拆出）。 */
export function RightWorkbenchHeader({
  target,
  headerActions,
  onPopout,
  fullscreen,
  modShiftM,
  modBackslash,
  onToggleFullscreen,
  onClosePane,
}: {
  target: RightWorkbenchTarget;
  headerActions?: ReactNode;
  onPopout?: (target: RightWorkbenchTarget) => void;
  fullscreen: boolean;
  modShiftM: string;
  modBackslash: string;
  onToggleFullscreen: () => void;
  onClosePane: () => void;
}) {
  const { t } = useI18n();
  return (
    <header className="wb-pane-tabbar">
      <div className="wb-pane-head-lead">
        <span className="wb-pane-status-dot" data-tone={target.dotTone ?? "neutral"} aria-hidden="true" />
        <strong className="wb-pane-head-title" title={target.title}>
          {target.title}
        </strong>
        {target.subtitle ? (
          <span className="wb-pane-head-sub tabular-nums" title={target.subtitle}>
            {target.subtitle}
          </span>
        ) : null}
      </div>

      <div className="wb-pane-controls">
        {headerActions}
        {onPopout ? (
          <IconButton
            icon="external"
            label={t("common.pane.popoutLabel", { title: target.title })}
            shortcut={t("common.pane.popoutShortcut")}
            tooltipPlacement="bottom"
            onClick={() => onPopout(target)}
          />
        ) : null}
        <IconButton
          icon={fullscreen ? "pane-restore" : "pane-expand"}
          label={fullscreen ? t("common.pane.restoreSplit") : t("common.pane.maximizeSplit")}
          shortcut={modShiftM}
          tooltipPlacement="bottom"
          onClick={onToggleFullscreen}
        />
        <IconButton
          icon="close"
          label={t("common.pane.close")}
          shortcut={modBackslash}
          tooltipPlacement="bottom"
          onClick={onClosePane}
        />
      </div>
    </header>
  );
}
