import { useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SyncDirection, SyncPreview } from "../../api/types";
import { RestorePipelineGraph } from "./RestorePipelineGraph";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useNav } from "../../state/nav";
import { useProjects } from "../../state/projects";
import { useSettingsStore } from "../../state/settings";
import { ActionButton } from "../../ui/buttons";
import { EdgeView } from "../../ui/data";
import { SettingRow, TextField } from "../../ui/form";
import { CopyPill, PathChip, StatusBadge } from "../../ui/readouts";
import { ConfirmDialog, FeedbackBanner, InlineConfirmRow, OverlayDialog, Tooltip } from "../../ui/overlays";
import { SettingsGroup } from "./SettingsGroup";
import { restoreStageStatusLabel } from "./settingsUtils";

export function SyncSettingsView() {
  const { t } = useI18n();
  const navStore = useNav();
  const projectsStore = useProjects();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const [syncRemoteInput, setSyncRemoteInput] = useState(settingsStore.sync?.sync.remote_url ?? "");
  const [syncPreview, setSyncPreview] = useState<SyncPreview | null>(null);
  const [confirmUndoPull, setConfirmUndoPull] = useState(false);
  const [undoPullError, setUndoPullError] = useState<StructuredUIError | null>(null);
  const [busyUndoPull, setBusyUndoPull] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const sync = settingsStore.sync?.sync;
  const stages = settingsStore.sync?.restore_plan.stages ?? [];
  const auth = projectsStore.githubAuth;
  const readyCount = stages.filter((stage) => stage.status === "done" || stage.status === "ready").length;

  const previewSync = (direction: SyncDirection) => {
    setLocalError(null);
    void berthApi.previewSync(direction).then(setSyncPreview).catch((e) => setLocalError(classifyError(e as Error)));
  };

  const startRestore = () => {
    setBusyKey("restore");
    setLocalError(null);
    void berthApi
      .startRestore(true)
      .then((run) => actionApi.show(run.run_id))
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusyKey(null));
  };

  return (
    <EdgeView>
      <div className="set-page">
        <FeedbackBanner error={localError ?? feedbackStore.readErrors.sync ?? null} onDismiss={() => setLocalError(null)} />
        <SettingsGroup title={t("settings.sync.panel")}>
          <SettingRow
            title={
              <Tooltip label={sync?.remote_url ? t("settings.sync.branchUrlTip", { branch: sync.branch || "main", url: sync.remote_url }) : t("settings.v2.sync.repoUnboundTip")}>
                <span>{t("settings.sync.repoRow")}</span>
              </Tooltip>
            }
          >
            {sync?.initialized ? (
              <>
                <StatusBadge tone={sync.behind > 0 ? "warn" : "ok"} label={t("settings.sync.aheadBehind", { ahead: sync.ahead, behind: sync.behind })} />
                <ActionButton size="sm" variant="ghost" onClick={() => previewSync("pull")}>
                  {t("settings.sync.pullPreviewBtn")}
                </ActionButton>
                <ActionButton size="sm" variant="primary" onClick={() => previewSync("push")}>
                  {t("settings.sync.pushBtn")}
                </ActionButton>
                {sync.can_undo !== false || Boolean(syncPreview?.can_undo) ? (
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setUndoPullError(null);
                      setConfirmUndoPull(true);
                    }}
                  >
                    {t("settings.sync.undoPullBtn")}
                  </ActionButton>
                ) : null}
              </>
            ) : (
              <div className="set-inline-controls">
                <TextField
                  type="text"
                  aria-label={t("settings.sync.repoInputAria")}
                  placeholder="owner/berth-state"
                  value={syncRemoteInput}
                  onChange={(e) => setSyncRemoteInput(e.target.value)}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  disabled={!syncRemoteInput.trim()}
                  disabledReason={
                    !syncRemoteInput.trim()
                      ? auth?.state !== "authorized"
                        ? t("settings.sync.repoRequiredAuth")
                        : t("settings.sync.repoRequired")
                      : undefined
                  }
                  onClick={() => {
                    setLocalError(null);
                    void berthApi
                      .syncInit(syncRemoteInput.trim())
                      .then(() => settingsStore.refreshSync(true))
                      .then(() => feedbackStore.showToast(t("settings.sync.toastInited")))
                      .catch((e) => setLocalError(classifyError(e as Error)));
                  }}
                >
                  {t("settings.sync.bindRepoBtn")}
                </ActionButton>
              </div>
            )}
          </SettingRow>
          {sync?.remote_url ? (
            <SettingRow title={t("settings.v2.sync.remoteAddress")}>
              <CopyPill value={sync.remote_url} />
            </SettingRow>
          ) : null}
          {syncPreview ? (
            <div className="set-sync-preview" aria-label={t("settings.sync.changesAria")}>
              {syncPreview.changes.length === 0 ? (
                <div className="set-sync-change">
                  <span className="set-muted">{t("settings.sync.noChanges")}</span>
                </div>
              ) : (
                syncPreview.changes.map((change) => (
                  <div key={`${change.kind}:${change.path}`} className="set-sync-change">
                    <PathChip path={change.path} maxChars={53} />
                    <StatusBadge
                      tone={change.kind === "deleted" ? "danger" : change.kind === "added" ? "ok" : "info"}
                      label={change.kind === "added" ? t("settings.sync.changeAdded") : change.kind === "deleted" ? t("settings.sync.changeDeleted") : t("settings.sync.changeModified")}
                    />
                  </div>
                ))
              )}
            </div>
          ) : null}
          <InlineConfirmRow
            open={Boolean(syncPreview)}
            danger={false}
            message={syncPreview ? t("settings.sync.previewMsg", { count: syncPreview.changes.length, digest: syncPreview.digest.slice(0, 10) }) : ""}
            confirmLabel={syncPreview?.direction === "pull" ? t("settings.sync.confirmPull") : t("settings.sync.confirmPush")}
            onConfirm={() => {
              if (!syncPreview) return;
              const direction: SyncDirection = syncPreview.direction;
              const digest = syncPreview.digest;
              setLocalError(null);
              void berthApi
                .startSync(direction, digest, true)
                .then((run) => {
                  setSyncPreview(null);
                  return actionApi.show(run.run_id);
                })
                .catch((e) => setLocalError(classifyError(e as Error)));
            }}
            onCancel={() => setSyncPreview(null)}
          />
          <ConfirmDialog
            open={confirmUndoPull}
            danger
            title={t("settings.sync.undoPullBtn")}
            items={sync?.branch ? [t("settings.sync.undoDialogBranch", { branch: sync.branch })] : []}
            consequence={t("settings.sync.undoDialogConsequence")}
            confirmLabel={t("settings.sync.confirmUndo")}
            busy={busyUndoPull}
            error={undoPullError}
            onCancel={() => {
              setConfirmUndoPull(false);
              setUndoPullError(null);
            }}
            onConfirm={() => {
              setBusyUndoPull(true);
              setUndoPullError(null);
              void berthApi
                .undoSyncPull()
                .then(async () => {
                  setConfirmUndoPull(false);
                  setSyncPreview(null);
                  await settingsStore.refreshSync(true);
                  feedbackStore.showToast(t("settings.sync.toastUndone"));
                })
                .catch((err) => setUndoPullError(classifyError(err as Error)))
                .finally(() => setBusyUndoPull(false));
            }}
          />
        </SettingsGroup>

        <SettingsGroup title={t("settings.v2.sync.restoreAccountGroup")}>
          <SettingRow
            title={
              <Tooltip label={t("settings.v2.sync.restoreStageSummary", { total: stages.length, ready: readyCount })}>
                <span>{t("settings.sync.restorePanel")}</span>
              </Tooltip>
            }
          >
            <ActionButton size="sm" variant="ghost" onClick={() => setRestoreOpen(true)}>
              {t("settings.v2.sync.viewPipelineBtn")}
            </ActionButton>
            <ActionButton size="sm" variant="primary" busy={busyKey === "restore"} onClick={startRestore}>
              {t("settings.sync.runRestoreBtn")}
            </ActionButton>
          </SettingRow>
          <SettingRow title={t("settings.sync.authKeyringRow")}>
            <ActionButton size="sm" variant="ghost" onClick={() => navStore.setSettingsTab("accounts")}>
              {t("settings.v2.sync.openAccountsBtn")}
            </ActionButton>
          </SettingRow>
        </SettingsGroup>

        <OverlayDialog open={restoreOpen} label={t("settings.sync.restorePanel")} onCancel={() => setRestoreOpen(false)}>
          <div className="set-dialog-body">
            {stages.length > 0 ? <RestorePipelineGraph stages={stages} /> : null}
            <section className="set-dialog-section">
              <h3>{t("settings.v2.sync.stageDetailsTitle")}</h3>
              {stages.map((stage) => (
                <SettingRow key={stage.id} title={stage.label}>
                  <StatusBadge
                    tone={stage.status === "done" || stage.status === "ready" ? "ok" : stage.status === "failed" ? "danger" : "neutral"}
                    label={restoreStageStatusLabel(stage.status)}
                    tooltip={stage.detail}
                  />
                </SettingRow>
              ))}
            </section>
            <div className="set-dialog-actions">
              <ActionButton size="sm" variant="ghost" onClick={() => setRestoreOpen(false)}>
                {t("projects.common.close")}
              </ActionButton>
              <ActionButton size="sm" variant="primary" busy={busyKey === "restore"} onClick={startRestore}>
                {t("settings.sync.runRestoreBtn")}
              </ActionButton>
            </div>
          </div>
        </OverlayDialog>
      </div>
    </EdgeView>
  );
}
