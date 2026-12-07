import { useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useProjects } from "../../state/projects";
import { useSettingsStore } from "../../state/settings";
import { ActionButton } from "../../ui/buttons";
import { EdgeView } from "../../ui/data";
import { SettingRow, TextField } from "../../ui/form";
import { GitHubDeviceAuth } from "../../features/github/GitHubDeviceAuth";
import { CopyPill, StatusBadge, TagPill } from "../../ui/readouts";
import { EmptyState, FeedbackBanner, OverlayDialog } from "../../ui/overlays";
import { SettingsGroup } from "./SettingsGroup";

export function AccountsSettingsView() {
  const { t } = useI18n();
  const projectsStore = useProjects();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const [secretOpen, setSecretOpen] = useState(false);
  const [secretName, setSecretName] = useState("");
  const [secretVal, setSecretVal] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const auth = projectsStore.githubAuth;
  const secrets = settingsStore.sync?.sync.secrets ?? [];

  const closeSecretDialog = () => {
    setSecretOpen(false);
    setSecretName("");
    setSecretVal("");
  };

  return (
    <EdgeView>
      <div className="set-page">
        <FeedbackBanner error={localError ?? feedbackStore.readErrors.sync ?? null} onDismiss={() => setLocalError(null)} />
        <SettingsGroup title={t("settings.accounts.panel")}>
          <SettingRow title="GitHub">
            {auth?.state === "authorized" ? (
              <StatusBadge
                tone="ok"
                label={
                  auth.has_delete_scope
                    ? t("settings.v2.accounts.connectedAsDelete", { username: auth.username ?? t("common.unknown") })
                    : t("settings.accounts.githubConnectedDesc", { username: auth.username ?? t("common.unknown") })
                }
              />
            ) : (
              <TagPill tone="muted" label={t("settings.accounts.unauthorized")} />
            )}
            {auth?.has_delete_scope ? (
              <ActionButton
                size="sm"
                variant="ghost"
                busy={busyKey === "revokeDelScope"}
                onClick={() => {
                  setBusyKey("revokeDelScope");
                  setLocalError(null);
                  void berthApi
                    .revokeGitHubDeleteScope()
                    .then(() => projectsStore.refreshGitHubAuth())
                    .then(() => feedbackStore.showToast(t("settings.accounts.toastRevokedDelete")))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {t("settings.accounts.revokeDeleteBtn")}
              </ActionButton>
            ) : null}
          </SettingRow>
          <div className="set-block-control">
            <GitHubDeviceAuth
              purpose="login"
              session={auth?.device_flow}
              idleText={auth?.state === "authorized" ? t("settings.accounts.reauthIdle") : t("settings.accounts.unauthIdle")}
              startLabel={auth?.state === "authorized" ? t("settings.accounts.reauthBtn") : t("settings.accounts.authBtn")}
              onStart={() => projectsStore.startGitHubDeviceAuth("login")}
              onCancel={projectsStore.cancelGitHubDeviceAuth}
            />
          </div>
        </SettingsGroup>

        <SettingsGroup
          title={t("settings.accounts.keyringPanel")}
          actions={
            <ActionButton size="sm" variant="primary" icon="plus" onClick={() => setSecretOpen(true)}>
              {t("settings.v2.accounts.storeSecretBtn")}
            </ActionButton>
          }
        >
          {secrets.length === 0 ? (
            <EmptyState summary={t("settings.accounts.noSecrets")} actionLabel={t("settings.v2.accounts.storeSecretBtn")} onAction={() => setSecretOpen(true)} />
          ) : (
            secrets.map((secret) => (
              <SettingRow key={secret.secret_name} title={<CopyPill value={secret.secret_name} />}>
                <span className="set-muted">{secret.used_by.join(", ") || t("settings.accounts.manualEntry")}</span>
                <StatusBadge tone={secret.present ? "ok" : "warn"} label={secret.present ? t("settings.accounts.secretReady") : t("settings.accounts.secretMissing")} />
              </SettingRow>
            ))
          )}
        </SettingsGroup>

        <OverlayDialog open={secretOpen} label={t("settings.v2.accounts.secretDialogTitle")} onCancel={closeSecretDialog}>
          <div className="set-dialog-body">
            <TextField
              type="text"
              aria-label={t("settings.accounts.secretNameAria")}
              placeholder={t("settings.accounts.secretNamePlaceholder")}
              value={secretName}
              onChange={(e) => setSecretName(e.target.value)}
            />
            <TextField
              type="password"
              aria-label={t("settings.accounts.secretValAria")}
              placeholder={t("settings.accounts.secretValPlaceholder")}
              value={secretVal}
              onChange={(e) => setSecretVal(e.target.value)}
            />
            <div className="set-dialog-actions">
              <ActionButton size="sm" variant="ghost" onClick={closeSecretDialog}>
                {t("settings.common.cancel")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "saveSecret"}
                disabled={!secretName.trim() || !secretVal}
                disabledReason={!secretName.trim() ? t("settings.accounts.secretNameRequired") : !secretVal ? t("settings.accounts.secretValRequired") : undefined}
                onClick={() => {
                  setBusyKey("saveSecret");
                  setLocalError(null);
                  void berthApi
                    .setKeyringSecret(secretName.trim(), secretVal)
                    .then(() => {
                      closeSecretDialog();
                      feedbackStore.showToast(t("settings.accounts.toastSecretSaved"));
                      return settingsStore.refreshSync(true);
                    })
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {t("settings.accounts.saveSecretBtn")}
              </ActionButton>
            </div>
          </div>
        </OverlayDialog>
      </div>
    </EdgeView>
  );
}
