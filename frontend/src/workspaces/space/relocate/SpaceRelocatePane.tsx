import { useEffect, useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { RelocationPlan } from "../../../api/types";
import { useFeedback } from "../../../state/feedback";
import { useSpace } from "../../../state/space";
import { ActionButton } from "../../../ui/buttons";
import { DirectoryPicker } from "../../../ui/form";
import { InspectorActions, InspectorBody, InspectorSection, KeyValueRow } from "../../../ui/inspector";
import { PathChip, StatusBadge } from "../../../ui/readouts";
import { ConfirmDialog, FeedbackBanner } from "../../../ui/overlays";
import { useI18n } from "../../../i18n";

function diskForPath(disks: { mount: string; media?: string }[], rawPath: string) {
  const normalized = rawPath.replace(/\//g, "\\").toLowerCase();
  return disks.find((disk) => normalized.startsWith(disk.mount.replace(/\//g, "\\").toLowerCase()));
}

export function SpaceRelocatePane() {
  const { t } = useI18n();
  const { volumes, storage, refreshStorage } = useSpace();
  const disks = volumes ?? storage?.placement.disks ?? [];
  const feedbackStore = useFeedback();
  const firstDisk = disks[0]?.mount ?? "C:\\";
  const [sourceDir, setSourceDir] = useState("");
  const [targetDir, setTargetDir] = useState(`${firstDisk}MovedData`);
  const [plan, setPlan] = useState<RelocationPlan | null>(null);
  const [pending, setPending] = useState<"precheck" | "start" | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<StructuredUIError | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  useEffect(() => {
    setPlan(null);
  }, [sourceDir, targetDir]);

  const sourceDisk = diskForPath(disks, sourceDir);
  const targetDisk = diskForPath(disks, targetDir);
  const canPrecheck = Boolean(sourceDir.trim() && targetDir.trim() && sourceDir.trim() !== targetDir.trim());
  const blocked = false;

  const reportFailure = (err: unknown, closed: boolean) => {
    const failure = classifyError(err as Error);
    if (closed) setLocalError(failure);
    else setConfirmError(failure);
  };

  const precheck = async () => {
    setBusy(true);
    setLocalError(null);
    setConfirmError(null);
    let closed = false;
    try {
      const nextPlan = await berthApi.planRelocation(sourceDir.trim(), targetDir.trim());
      setPlan(nextPlan);
      closed = true;
      setPending(null);
    } catch (err) {
      reportFailure(err, closed);
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (!plan) return;
    setBusy(true);
    setLocalError(null);
    setConfirmError(null);
    let closed = false;
    try {
      const run = await berthApi.startRelocation(plan, true);
      await actionApi.show(run.run_id);
      closed = true;
      setPending(null);
      await refreshStorage(true);
      feedbackStore.showToast(t("storage.v2.relocate.toastStarted"));
    } catch (err) {
      reportFailure(err, closed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <InspectorBody>
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <InspectorSection title={t("storage.v2.relocate.sectionFolders")}>
        <KeyValueRow
          label={t("storage.relocate.sourceTitle")}
          value=""
          end={<DirectoryPicker value={sourceDir} onChange={setSourceDir} placeholder={t("storage.v2.relocate.sourcePlaceholder")} />}
        />
        <KeyValueRow
          label={t("storage.placement.targetDirTitle")}
          value=""
          end={<DirectoryPicker value={targetDir} onChange={setTargetDir} placeholder={t("storage.v2.relocate.targetPlaceholder")} />}
        />
        <KeyValueRow label={t("storage.v2.relocate.sourceMedia")} value={sourceDisk ? `${sourceDisk.mount} ${sourceDisk.media?.toUpperCase() ?? t("storage.common.unknown")}` : t("storage.v2.relocate.unrecognized")} mono />
        <KeyValueRow label={t("storage.v2.relocate.targetMedia")} value={targetDisk ? `${targetDisk.mount} ${targetDisk.media?.toUpperCase() ?? t("storage.common.unknown")}` : t("storage.v2.relocate.unrecognized")} mono tone={targetDisk?.media === "ssd" ? "ok" : targetDisk ? "warn" : undefined} />
      </InspectorSection>

      {plan ? (
        <InspectorSection title={t("storage.v2.relocate.preflightResult")} meta={<StatusBadge tone={blocked ? "warn" : "ok"} label={blocked ? t("storage.v2.placement.badgeNeedsFix") : t("storage.v2.relocate.planReady")} />}>
          <KeyValueRow label={t("storage.relocate.sourceTitle")} value={<PathChip path={plan.source} maxChars={24} />} mono />
          <KeyValueRow label={t("storage.placement.targetDirTitle")} value={<PathChip path={plan.destination} maxChars={24} />} mono />
          <KeyValueRow label={t("storage.recycleGroup.backup")} value={<PathChip path={plan.backup} maxChars={24} />} mono />
          <KeyValueRow label={t("storage.v2.relocate.resultLabel")} value={t("storage.v2.relocate.preflightPassed")} tone="ok" />
        </InspectorSection>
      ) : null}

      <InspectorActions>
        {!plan ? (
          <ActionButton
            variant="primary"
            busy={busy}
            disabled={!canPrecheck || busy}
            disabledReason={!canPrecheck ? t("storage.v2.relocate.sameDirReason") : busy ? t("storage.v2.relocate.precheckingReason") : undefined}
            onClick={() => setPending("precheck")}
          >
            {t("storage.v2.relocate.preflightBtn")}
          </ActionButton>
        ) : (
          <>
            <ActionButton
              variant="danger-solid"
              busy={busy}
              disabled={blocked || busy}
              disabledReason={blocked ? t("storage.v2.relocate.blockedReason") : busy ? t("storage.v2.relocate.startingReason") : undefined}
              onClick={() => setPending("start")}
            >
              {t("storage.placement.btnStartReloc")}
            </ActionButton>
            <ActionButton variant="secondary" disabled={busy} onClick={() => setPending("precheck")}>
              {t("storage.relocate.btnReplan")}
            </ActionButton>
          </>
        )}
      </InspectorActions>

      <ConfirmDialog
        open={pending != null}
        danger={pending === "start"}
        title={pending === "start" ? t("storage.v2.relocate.confirmStartTitle") : t("storage.v2.relocate.confirmPlanTitle")}
        items={[]}
        consequence={pending === "start"
          ? t("storage.v2.relocate.confirmStartBody", { source: sourceDir, target: targetDir })
          : t("storage.v2.relocate.confirmPlanBody", { source: sourceDir || t("storage.relocate.sourceTitle"), target: targetDir || t("storage.placement.targetDirTitle") })}
        confirmLabel={pending === "start" ? t("storage.placement.btnStartReloc") : t("storage.v2.relocate.confirmPlanBtn")}
        busy={busy}
        error={confirmError}
        onCancel={() => {
          if (busy) return;
          setPending(null);
          setConfirmError(null);
        }}
        onConfirm={() => {
          if (pending === "start") void start();
          else void precheck();
        }}
      />
    </InspectorBody>
  );
}
