import { type HeaderSummary } from "../../api/types";
import { useI18n } from "../../i18n";
import { Pressable } from "../buttons";

/** 底部原生状态栏：承接全局实时守护态势、热盘余量、告警跳转与活动进度。 */
export function StatusBar({
  summary,
  runningTasksCount = 0,
  pendingApprovalsCount = 0,
  lastUpdatedLabel,
  onNavigate,
}: {
  summary: HeaderSummary | null;
  runningTasksCount?: number;
  pendingApprovalsCount?: number;
  lastUpdatedLabel?: string;
  onNavigate: (target: "machine:gate" | "space:volumes" | "projects" | "activity") => void;
}) {
  const { t } = useI18n();
  const runningSvc = summary?.running_count ?? 0;
  const unreg = summary?.unreg_count ?? 0;
  const conflicts = summary?.conflict_count ?? 0;
  const alerts = unreg + conflicts;
  const hotFree = summary && summary.hot_free_gb >= 0 ? `${Math.round(summary.hot_free_gb)} GB` : t("common.unknown");
  const lowDisk = summary && summary.hot_free_gb >= 0 && summary.hot_free_gb < summary.min_free_gb;

  return (
    <footer className="status-bar" aria-label={t("common.v2.statusBar.ariaLabel")}>
      <div className="status-bar-left">
        <span className="status-bar-item status-bar-static">
          <span className="status-bar-dot" data-tone={summary ? "ok" : "neutral"} aria-hidden="true" />
          <span>{summary ? t("common.v2.statusBar.daemonReady") : t("common.v2.statusBar.connecting")}</span>
        </span>
        <Pressable
          className="status-bar-item status-bar-btn tabular-nums"
          onClick={() => onNavigate("projects")}
        >
          <span>{t("common.v2.statusBar.runningServices", { count: runningSvc })}</span>
        </Pressable>
        {alerts > 0 ? (
          <Pressable
            className="status-bar-item status-bar-btn tabular-nums"
            data-tone="warn"
            onClick={() => onNavigate("machine:gate")}
          >
            <span className="status-bar-dot" data-tone="warn" aria-hidden="true" />
            <span>
              {unreg > 0 ? t("common.v2.statusBar.unregCount", { count: unreg }) : ""}
              {unreg > 0 && conflicts > 0 ? " · " : ""}
              {conflicts > 0 ? t("common.v2.statusBar.conflictCount", { count: conflicts }) : ""}
            </span>
          </Pressable>
        ) : null}
      </div>

      <div className="status-bar-right">
        {runningTasksCount > 0 || pendingApprovalsCount > 0 ? (
          <Pressable
            className="status-bar-item status-bar-btn tabular-nums"
            data-tone={pendingApprovalsCount > 0 ? "warn" : "info"}
            onClick={() => onNavigate("activity")}
          >
            <span>
              {runningTasksCount > 0 ? t("common.v2.statusBar.tasksRunning", { count: runningTasksCount }) : ""}
              {runningTasksCount > 0 && pendingApprovalsCount > 0 ? " · " : ""}
              {pendingApprovalsCount > 0 ? t("common.v2.statusBar.pendingApprovals", { count: pendingApprovalsCount }) : ""}
            </span>
          </Pressable>
        ) : null}
        <Pressable
          className="status-bar-item status-bar-btn tabular-nums"
          data-tone={lowDisk ? "warn" : undefined}
          onClick={() => onNavigate("space:volumes")}
        >
          <span>{t("common.v2.statusBar.hotDiskFree", { free: hotFree })}</span>
        </Pressable>
        {lastUpdatedLabel ? (
          <span className="status-bar-item status-bar-static status-bar-muted tabular-nums">{lastUpdatedLabel}</span>
        ) : null}
      </div>
    </footer>
  );
}
