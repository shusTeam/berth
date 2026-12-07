import { useMemo, useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { PlacementOldCacheMode, RelocationPlan } from "../../../api/types";
import { formatBytes } from "../../../api/viewModels";
import { useFeedback } from "../../../state/feedback";
import { useSpace } from "../../../state/space";
import { ActionButton } from "../../../ui/buttons";
import { Select } from "../../../ui/form";
import { InspectorActions, InspectorBody, InspectorSection, KeyValueRow } from "../../../ui/inspector";
import { PathChip, StatusBadge } from "../../../ui/readouts";
import { ConfirmDialog, EmptyState, FeedbackBanner } from "../../../ui/overlays";
import {
  buildPlacementCaption,
  buildPlacementTooltip,
  estimatePlacementBytes,
  placementConfirmMessage,
  placementPrimaryAction,
  type PlacementAction,
} from "../model";
import { useI18n } from "../../../i18n";

type PendingConfirm =
  | { kind: "placement"; action: PlacementAction }
  | { kind: "plan" }
  | { kind: "start" };

export function SpacePlacementPane({ targetId }: { targetId: string }) {
  const { t, locale } = useI18n();
  const { storage, refreshStorage } = useSpace();
  const feedbackStore = useFeedback();
  const item = storage?.placement.items.find((entry) => entry.id === targetId);
  const [oldCacheMode, setOldCacheMode] = useState<PlacementOldCacheMode>("keep");
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [busyAction, setBusyAction] = useState<PendingConfirm["kind"] | null>(null);
  const [confirmError, setConfirmError] = useState<StructuredUIError | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [relocationPlan, setRelocationPlan] = useState<RelocationPlan | null>(null);

  const currentPath = item?.real_path || item?.current_path || "";
  const cacheBytes = item && storage ? estimatePlacementBytes(item, storage) : null;
  const primaryAction = item ? placementPrimaryAction(item) : null;
  const isRelocate = primaryAction === "relocate";
  const blockedRelocation = false;
  const actionBusy = busyAction != null;

  const closeConfirmAfterSuccess = () => {
    setPendingConfirm(null);
    setConfirmError(null);
  };

  const handleFailure = (err: unknown, closed: boolean) => {
    const failure = classifyError(err as Error);
    if (closed) setLocalError(failure);
    else setConfirmError(failure);
  };

  const applyPlacementDecision = async (action: PlacementAction) => {
    if (!item) return;
    setBusyAction("placement");
    setLocalError(null);
    setConfirmError(null);
    let closed = false;
    try {
      if (action === "wsl") {
        await berthApi.fixWSLConfig();
      } else if (action === "accept") {
        await berthApi.applyPlacement([item.id], [], "", 0, oldCacheMode);
      } else {
        await berthApi.applyPlacement([], [item.id], "", 0);
      }
      closed = true;
      closeConfirmAfterSuccess();
      await refreshStorage(true);
      if (action === "decline") feedbackStore.showToast(t("storage.v2.placement.toastKept", { label: item.label }));
    } catch (err) {
      handleFailure(err, closed);
    } finally {
      setBusyAction(null);
    }
  };

  const createRelocationPlan = async () => {
    if (!item || !item.target_path || !currentPath) return;
    setBusyAction("plan");
    setLocalError(null);
    setConfirmError(null);
    let closed = false;
    try {
      const plan = await berthApi.planRelocation(currentPath, item.target_path);
      setRelocationPlan(plan);
      closed = true;
      closeConfirmAfterSuccess();
    } catch (err) {
      handleFailure(err, closed);
    } finally {
      setBusyAction(null);
    }
  };

  const startRelocationRun = async () => {
    if (!item || !relocationPlan) return;
    setBusyAction("start");
    setLocalError(null);
    setConfirmError(null);
    let closed = false;
    try {
      const run = await berthApi.startRelocation(relocationPlan, true);
      await actionApi.show(run.run_id);
      closed = true;
      closeConfirmAfterSuccess();
      await refreshStorage(true);
      feedbackStore.showToast(t("storage.v2.placement.toastRelocStarted", { label: item.label }));
    } catch (err) {
      handleFailure(err, closed);
    } finally {
      setBusyAction(null);
    }
  };

  const confirmMeta = useMemo(() => {
    if (!item || !pendingConfirm) return null;
    if (pendingConfirm.kind === "placement") {
      const action = pendingConfirm.action;
      return {
        title: `${action === "decline" ? t("storage.placement.btnKeepPlace") : action === "wsl" ? t("storage.v2.placement.fixWsl") : t("storage.v2.placement.migrateEnv")} · ${item.label}`,
        body: placementConfirmMessage(item, action, storage?.placement.hot_root ?? "", oldCacheMode),
        confirmLabel: action === "decline" ? t("storage.placement.btnKeepPlace") : t("storage.v2.placement.confirmExec"),
        danger: action === "accept" && oldCacheMode !== "keep",
      };
    }
    if (pendingConfirm.kind === "plan") {
      return {
        title: t("storage.v2.placement.planConfirmTitle", { label: item.label }),
        body: t("storage.v2.placement.planConfirmBody", { source: currentPath, target: item.target_path ?? "" }),
        confirmLabel: t("storage.v2.placement.planConfirmBtn"),
        danger: false,
      };
    }
    return {
      title: t("storage.v2.placement.startConfirmTitle", { label: item.label }),
      body: t("storage.v2.placement.startConfirmBody", { source: currentPath, target: item.target_path ?? "" }),
      confirmLabel: t("storage.placement.btnStartReloc"),
      danger: true,
    };
  }, [item, pendingConfirm, storage, oldCacheMode, currentPath, locale, t]);

  if (!item) {
    return (
      <InspectorBody>
        <div className="sp-centered-empty">
          <EmptyState title={t("storage.v2.placement.emptyTitle")} summary={t("storage.v2.placement.emptySummary")} icon="storage" />
        </div>
      </InspectorBody>
    );
  }

  return (
    <InspectorBody>
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <InspectorSection title={t("storage.v2.placement.sectionCurrent")} meta={<StatusBadge tone={primaryAction ? "warn" : item.pending_restart ? "info" : "neutral"} label={primaryAction ? t("storage.v2.placement.badgeNeedsFix") : item.pending_restart ? t("storage.workspace.badgePending") : t("storage.placement.badgeInPlace")} />}>
        <KeyValueRow label={t("storage.v2.placement.locationLabel")} value={currentPath ? <PathChip path={currentPath} maxChars={25} /> : t("storage.common.unknown")} mono />
        {item.target_path ? <KeyValueRow label={t("storage.v2.placement.recommendedTarget")} value={<PathChip path={item.target_path} maxChars={25} />} mono /> : null}
        <KeyValueRow label={t("storage.v2.common.colUsage")} value={cacheBytes == null ? t("storage.common.unknown") : formatBytes(cacheBytes)} mono tone={cacheBytes && cacheBytes > 1024 * 1024 * 1024 ? "warn" : undefined} />
        <KeyValueRow label={t("storage.v2.placement.mediaLabel")} value={buildPlacementCaption(item)} mono tone={primaryAction ? "warn" : undefined} />
      </InspectorSection>

      <InspectorSection title={t("projects.window.colSummary")}>
        <p className="sp-inspector-note">{buildPlacementTooltip(item) || t("storage.v2.placement.healthyNote")}</p>
        {item.pending_restart ? <KeyValueRow label={t("storage.v2.placement.effectiveLabel")} value={t("storage.v2.placement.effectiveNote")} tone="warn" /> : null}
        {item.details?.map((detail) => <KeyValueRow key={detail} label={t("storage.v2.placement.detailLabel")} value={detail} />)}
      </InspectorSection>

      {item.kind === "env" && cacheBytes != null && cacheBytes > 0 && primaryAction === "accept" ? (
        <InspectorSection title={t("storage.v2.placement.oldCacheSection")}>
          <KeyValueRow
            label={t("storage.v2.placement.handlingLabel")}
            value=""
            end={(
              <Select
                label={t("storage.v2.placement.handlingAria")}
                value={oldCacheMode}
                onChange={setOldCacheMode}
                disabled={actionBusy}
                options={[
                  { value: "keep" as const, label: t("storage.v2.placement.modeKeepLabel") },
                  { value: "migrate" as const, label: t("storage.v2.placement.modeMigrateLabel", { size: formatBytes(cacheBytes) }) },
                  { value: "trash" as const, label: t("storage.v2.placement.modeTrashLabel") },
                ]}
              />
            )}
          />
        </InspectorSection>
      ) : null}

      {relocationPlan ? (
        <InspectorSection title={t("storage.placement.btnPreflight")} meta={<StatusBadge tone={blockedRelocation ? "warn" : "ok"} label={blockedRelocation ? t("storage.v2.placement.badgeNeedsFix") : t("storage.v2.relocate.planReady")} />}>
          <KeyValueRow label={t("storage.relocate.sourceTitle")} value={<PathChip path={relocationPlan.source} maxChars={24} />} mono />
          <KeyValueRow label={t("storage.placement.targetDirTitle")} value={<PathChip path={relocationPlan.destination} maxChars={24} />} mono />
          <KeyValueRow label={t("storage.v2.relocate.backupLabel")} value={<PathChip path={relocationPlan.backup} maxChars={24} />} mono />
          <KeyValueRow label={t("storage.v2.relocate.resultLabel")} value={t("storage.v2.relocate.preflightPassed")} tone="ok" />
        </InspectorSection>
      ) : null}

      <InspectorActions>
        {primaryAction === "accept" || primaryAction === "wsl" ? (
          <ActionButton
            variant="primary"
            busy={busyAction === "placement"}
            disabled={actionBusy}
            disabledReason={actionBusy ? t("storage.v2.placement.busyReason") : undefined}
            onClick={() => setPendingConfirm({ kind: "placement", action: primaryAction })}
          >
            {primaryAction === "wsl" ? t("storage.v2.placement.fixWsl") : t("storage.v2.placement.migrateEnv")}
          </ActionButton>
        ) : null}
        {isRelocate && !relocationPlan ? (
          <ActionButton
            variant="primary"
            busy={busyAction === "plan"}
            disabled={actionBusy || !item.target_path}
            disabledReason={actionBusy ? t("storage.v2.placement.planningReason") : !item.target_path ? t("storage.v2.placement.noTargetReason") : undefined}
            onClick={() => setPendingConfirm({ kind: "plan" })}
          >
            {t("storage.v2.relocate.preflightBtn")}
          </ActionButton>
        ) : null}
        {isRelocate && relocationPlan ? (
          <ActionButton
            variant="danger-solid"
            busy={busyAction === "start"}
            disabled={actionBusy || blockedRelocation}
            disabledReason={blockedRelocation ? t("storage.v2.placement.blockedReason") : actionBusy ? t("storage.v2.relocate.startingReason") : undefined}
            onClick={() => setPendingConfirm({ kind: "start" })}
          >
            {t("storage.placement.btnStartReloc")}
          </ActionButton>
        ) : null}
        {item.problem ? (
          <ActionButton
            variant="secondary"
            disabled={actionBusy}
            disabledReason={actionBusy ? t("storage.v2.placement.busyReason") : undefined}
            onClick={() => setPendingConfirm({ kind: "placement", action: "decline" })}
          >
            {t("storage.placement.btnKeepPlace")}
          </ActionButton>
        ) : null}
      </InspectorActions>

      <ConfirmDialog
        open={pendingConfirm != null}
        danger={confirmMeta?.danger}
        title={confirmMeta?.title ?? t("common.confirm.actionTitle")}
        items={[]}
        consequence={confirmMeta?.body}
        confirmLabel={confirmMeta?.confirmLabel ?? t("storage.common.confirm")}
        busy={actionBusy}
        error={confirmError}
        onCancel={() => {
          if (actionBusy) return;
          setPendingConfirm(null);
          setConfirmError(null);
        }}
        onConfirm={() => {
          if (!pendingConfirm) return;
          if (pendingConfirm.kind === "placement") void applyPlacementDecision(pendingConfirm.action);
          else if (pendingConfirm.kind === "plan") void createRelocationPlan();
          else void startRelocationRun();
        }}
      />
    </InspectorBody>
  );
}
