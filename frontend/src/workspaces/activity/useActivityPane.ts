import type { ActionRun, ApprovalRequest } from "../../api/actions";
import type { JournalEntry } from "../../api/types";
import { useI18n } from "../../i18n";
import { useNav } from "../../state/nav";

export function useActivityPane() {
  const { t } = useI18n();
  const navStore = useNav();
  const openRunPane = (run: ActionRun) =>
    navStore.focusRightDock({ entityType: "activity-run", entityId: run.run_id, title: run.title, workspace: "activity", extra: { subtitle: run.project_id || run.category }, forceOpen: true });
  const openJournalPane = (journal: JournalEntry) =>
    navStore.focusRightDock({ entityType: "activity-journal", entityId: journal.operation_id, title: journal.operation, workspace: "activity", extra: { subtitle: t("settings.v2.activity.stepsCountSubtitle", { count: journal.steps.length }) }, forceOpen: true });
  const openApprovalPane = (approval: ApprovalRequest) =>
    navStore.focusRightDock({ entityType: "activity-approval", entityId: approval.id, title: approval.command, workspace: "activity", extra: { subtitle: `${approval.who} @ ${approval.host_id}` }, forceOpen: true });
  return { navStore, openRunPane, openJournalPane, openApprovalPane };
}
