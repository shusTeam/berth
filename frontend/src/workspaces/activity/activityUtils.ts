import type { ActionRun } from "../../api/actions";
import { t } from "../../i18n";

export const HISTORY_CATEGORIES = ["all", "cleanup", "relocate", "sync", "remote", "config", "rollback"] as const;
export type HistoryCategory = (typeof HISTORY_CATEGORIES)[number];

export function getHistoryCategoryLabel(cat: HistoryCategory, translate = t): string {
  switch (cat) {
    case "all": return translate("runtime.activity.catAll");
    case "cleanup": return translate("runtime.activity.catCleanup");
    case "relocate": return translate("runtime.activity.catRelocate");
    case "sync": return translate("runtime.activity.catSync");
    case "remote": return translate("runtime.activity.catRemote");
    case "config": return translate("runtime.activity.catConfig");
    case "rollback": return translate("runtime.activity.catRollback");
  }
}

export function translateRunStatus(
  status: ActionRun["status"],
  translate = t,
): { label: string; tone: "ok" | "starting" | "warn" | "danger" | "neutral"; led: "ok" | "warn" | "danger" | "off" } {
  switch (status) {
    case "running": return { label: translate("runtime.common.running"), tone: "starting", led: "warn" };
    case "succeeded": return { label: translate("runtime.activity.statusSucceeded"), tone: "ok", led: "ok" };
    case "failed": return { label: translate("runtime.activity.statusFailed"), tone: "danger", led: "danger" };
    case "canceled": return { label: translate("runtime.activity.statusCanceled"), tone: "neutral", led: "off" };
    default: return { label: translate("runtime.activity.statusInterrupted"), tone: "neutral", led: "off" };
  }
}

export function classifyJournalType(op: string): Exclude<HistoryCategory, "all"> {
  if (/清理|回收/.test(op)) return "cleanup";
  if (/迁移/.test(op)) return "relocate";
  if (/同步|恢复/.test(op)) return "sync";
  if (/远程|SSH/.test(op)) return "remote";
  if (/回滚|撤销/.test(op)) return "rollback";
  return "config";
}

export function dayBucketLabel(iso: string, translate = t): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return translate("runtime.activity.dayRecent");
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return translate("runtime.activity.dayToday");
  const yesterday = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yesterday.toDateString()) return translate("runtime.activity.dayYesterday");
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
