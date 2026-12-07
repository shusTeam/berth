import { t } from "../../i18n";

export function getPopupKinds(): { key: string; label: string; tooltip?: string }[] {
  return [
    { key: "agent_run", label: t("settings.activityWin.popup.agent_run"), tooltip: t("settings.activityWin.popup.agent_runDesc") },
    { key: "release", label: t("settings.activityWin.popup.release") },
    { key: "clean", label: t("settings.activityWin.popup.clean") },
    { key: "relocate", label: t("settings.activityWin.popup.relocate") },
    { key: "deep_scan", label: t("settings.activityWin.popup.deep_scan") },
    { key: "remote", label: t("settings.activityWin.popup.remote") },
    { key: "sync", label: t("settings.activityWin.popup.sync") },
    { key: "service_log", label: t("settings.activityWin.popup.service_log") },
  ];
}

export function restoreStageStatusLabel(status: string): string {
  switch (status) {
    case "done":
      return t("settings.env.restore.done");
    case "ready":
      return t("settings.env.restore.ready");
    case "skipped":
      return t("settings.env.restore.skipped");
    case "failed":
      return t("settings.env.restore.failed");
    default:
      return t("settings.env.restore.pending");
  }
}
