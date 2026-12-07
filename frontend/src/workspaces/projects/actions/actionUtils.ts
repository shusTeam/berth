import type { ActionRun, ProjectExtensionKind } from "../../../api/actions";
import { t, type MessageKey } from "../../../i18n";

export function getExtensionLabels(translate: (key: MessageKey) => string = t): Record<ProjectExtensionKind, string> {
  return {
    action: translate("projects.actions.extAction"),
    attribution: translate("projects.actions.extAttribution"),
    backups: translate("projects.actions.extBackups"),
  };
}

export function mergeRuns(current: ActionRun[], incoming: ActionRun[]): ActionRun[] {
  const byID = new Map(incoming.map((run) => [run.run_id, run]));
  for (const run of current) byID.set(run.run_id, run);
  return [...byID.values()].sort((a, b) => b.started_at.localeCompare(a.started_at)).slice(0, 100);
}

export function runStatus(status: ActionRun["status"], translate: (key: MessageKey) => string = t): string {
  return {
    running: translate("projects.common.running"),
    succeeded: translate("projects.actions.statusSucceeded"),
    failed: translate("projects.actions.statusFailed"),
    canceled: translate("projects.actions.statusCanceled"),
    interrupted: translate("projects.actions.statusInterrupted"),
  }[status];
}
