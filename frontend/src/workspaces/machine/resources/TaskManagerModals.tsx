import type { TaskProcess } from "../../../api/actions";
import type { StructuredUIError } from "../../../api/client";
import { useI18n } from "../../../i18n";
import { AttributionEditor } from "../../../features/attribution/AttributionEditor";
import { FileLockDialog } from "../../../features/locks/FileLockDialog";
import { ActionButton } from "../../../ui/buttons";
import { ConfirmDialog } from "../../../ui/overlays";

export function TaskManagerModals({
  showAttribution,
  attributionTarget,
  onCloseAttribution,
  confirmKill,
  busyKillPid,
  killError,
  onConfirmKill,
  onCancelKill,
  lockProbeOpen,
  lockProbePath,
  onCloseLockProbe,
  onUnlocked,
}: {
  showAttribution: boolean;
  attributionTarget: string;
  onCloseAttribution: () => void;
  confirmKill: TaskProcess | null;
  busyKillPid: number | null;
  killError: StructuredUIError | null;
  onConfirmKill: (proc: TaskProcess) => void;
  onCancelKill: () => void;
  lockProbeOpen: boolean;
  lockProbePath: string;
  onCloseLockProbe: () => void;
  onUnlocked: () => void;
}) {
  const { t } = useI18n();

  return (
    <>
      {showAttribution && attributionTarget ? (
        <div className="mc-attribution-sheet">
          <div className="mc-attribution-sheet-head">
            <strong>{t("runtime.tasks.attributionTitle", { target: attributionTarget })}</strong>
            <ActionButton size="sm" variant="ghost" onClick={onCloseAttribution}>
              {t("runtime.common.collapse")}
            </ActionButton>
          </div>
          <AttributionEditor key={attributionTarget} subject={attributionTarget} kind="process" />
        </div>
      ) : null}
      <ConfirmDialog
        open={Boolean(confirmKill)}
        danger
        title={t("runtime.dialog.killProcTitle")}
        items={confirmKill ? [`${confirmKill.name} (PID ${confirmKill.pid})`] : []}
        consequence={t("runtime.dialog.killProcConsequence")}
        confirmLabel={t("runtime.dialog.killProcTitle")}
        busy={Boolean(confirmKill) && busyKillPid === confirmKill?.pid}
        error={killError}
        onConfirm={() => {
          if (confirmKill) onConfirmKill(confirmKill);
        }}
        onCancel={onCancelKill}
      />
      <FileLockDialog
        open={lockProbeOpen}
        initialPath={lockProbePath}
        onClose={onCloseLockProbe}
        onUnlocked={onUnlocked}
      />
    </>
  );
}
