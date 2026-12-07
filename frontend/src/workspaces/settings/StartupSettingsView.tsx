import { useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useProjects } from "../../state/projects";
import { useSettingsStore } from "../../state/settings";
import { ActionButton } from "../../ui/buttons";
import { EdgeView } from "../../ui/data";
import { DirectoryPicker, SettingRow, Switch, TextField } from "../../ui/form";
import { PathChip } from "../../ui/readouts";
import { FeedbackBanner, Tooltip } from "../../ui/overlays";
import { SettingsGroup } from "./SettingsGroup";
import { UpdateAndPermissionsSection } from "./UpdateAndPermissionsSection";

export function StartupSettingsView() {
  const { t } = useI18n();
  const projectsStore = useProjects();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [wtRootDraft, setWtRootDraft] = useState(settingsStore.sync?.worktree?.root_dir ?? "");
  const [wtCopyDraft, setWtCopyDraft] = useState((settingsStore.sync?.worktree?.copy_files ?? [".env", ".env.local", ".env.*.local"]).join(", "));
  const [wtStrideDraft, setWtStrideDraft] = useState(String(settingsStore.sync?.worktree?.port_stride ?? 100));
  const [ghCloneRootDraft, setGhCloneRootDraft] = useState(settingsStore.sync?.github?.default_clone_root ?? "");
  const [ghStaleDaysDraft, setGhStaleDaysDraft] = useState(String(settingsStore.sync?.github?.stale_days ?? 365));

  const saveWorktreePolicy = () => {
    const stride = Number.parseInt(wtStrideDraft, 10);
    const copyFiles = wtCopyDraft
      .split(/[,，\n]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    setBusyKey("saveWtPolicy");
    setLocalError(null);
    void berthApi
      .saveWorktreePolicy({
        enabled: settingsStore.sync?.worktree?.enabled ?? true,
        detect_unmanaged: settingsStore.sync?.worktree?.detect_unmanaged ?? true,
        root_dir: wtRootDraft.trim(),
        copy_files: copyFiles.length > 0 ? copyFiles : [".env", ".env.local", ".env.*.local"],
        port_stride: Number.isInteger(stride) && stride > 0 ? stride : 100,
      })
      .then(() => settingsStore.refreshSync(true))
      .then(() => feedbackStore.showToast(t("settings.startup.toastWtPolicySaved")))
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusyKey(null));
  };

  const saveGitHubPolicy = () => {
    const days = Number.parseInt(ghStaleDaysDraft, 10);
    setBusyKey("saveGhPolicy");
    setLocalError(null);
    void berthApi
      .saveGitHubPolicy({
        default_clone_root: ghCloneRootDraft.trim(),
        stale_days: Number.isInteger(days) && days > 0 ? days : 365,
      })
      .then(() => settingsStore.refreshSync(true))
      .then(() => feedbackStore.showToast(t("settings.startup.toastGhPolicySaved")))
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusyKey(null));
  };

  return (
    <EdgeView>
      <div className="set-page">
        <FeedbackBanner error={localError ?? feedbackStore.readErrors.sync ?? null} onDismiss={() => setLocalError(null)} />
        <UpdateAndPermissionsSection onError={setLocalError} />
        <SettingsGroup title={t("settings.startup.localDataPanel")}>
          <SettingRow
            title={
              <Tooltip label={t("settings.startup.autostartDesc")}>
                <span>{t("settings.startup.autostartRow")}</span>
              </Tooltip>
            }
          >
            <Switch
              label={t("settings.startup.autostartRow")}
              checked={Boolean(settingsStore.autostart)}
              onChange={(next) => {
                setLocalError(null);
                void berthApi
                  .saveAutostart(next)
                  .then(() => {
                    settingsStore.setAutostartState(next);
                    feedbackStore.showToast(t("settings.startup.toastAutostartSaved"));
                  })
                  .catch((e) => setLocalError(classifyError(e as Error)));
              }}
            />
          </SettingRow>
          <SettingRow title={t("settings.startup.syncDirRow")}>
            {settingsStore.sync?.sync.sync_dir ? <PathChip path={settingsStore.sync.sync.sync_dir} /> : <span className="set-muted">{t("settings.startup.defaultDataDir")}</span>}
            {settingsStore.sync?.sync.sync_dir ? (
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  setLocalError(null);
                  void berthApi
                    .openDirectory(settingsStore.sync!.sync.sync_dir)
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              >
                {t("settings.startup.openDirBtn")}
              </ActionButton>
            ) : null}
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.startup.reloadDesc")}>
                <span>{t("settings.startup.reloadRow")}</span>
              </Tooltip>
            }
          >
            <ActionButton
              size="sm"
              variant="secondary"
              icon="refresh"
              busy={busyKey === "reloadConfigs"}
              onClick={() => {
                setBusyKey("reloadConfigs");
                setLocalError(null);
                void berthApi
                  .reloadAllConfigs()
                  .then((diags) =>
                    Promise.all([settingsStore.refreshSync(true), projectsStore.refreshFleet(true)]).then(() => {
                      feedbackStore.showToast(diags.length > 0 ? t("settings.startup.toastReloadDiags", { count: diags.length }) : t("settings.startup.toastReloadOk"));
                    }),
                  )
                  .catch((e) => setLocalError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              {t("settings.startup.reloadBtn")}
            </ActionButton>
          </SettingRow>
          <SettingRow title={t("settings.startup.schemaRow")}>
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() => {
                setLocalError(null);
                void berthApi
                  .exportSchema("rules")
                  .then((schema) => navigator.clipboard.writeText(schema))
                  .then(() => feedbackStore.showToast(t("settings.startup.toastRulesSchemaCopied")))
                  .catch((e) => setLocalError(classifyError(e as Error)));
              }}
            >
              {t("settings.startup.copyRulesSchema")}
            </ActionButton>
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() => {
                setLocalError(null);
                void berthApi
                  .exportSchema("project")
                  .then((schema) => navigator.clipboard.writeText(schema))
                  .then(() => feedbackStore.showToast(t("settings.startup.toastProjectSchemaCopied")))
                  .catch((e) => setLocalError(classifyError(e as Error)));
              }}
            >
              {t("settings.startup.copyProjectSchema")}
            </ActionButton>
          </SettingRow>
        </SettingsGroup>

        <SettingsGroup title={t("settings.v2.startup.wtGroupTitle")}>
          <SettingRow
            title={
              <Tooltip label={t("settings.startup.wtEnabledDesc")}>
                <span>{t("settings.startup.wtEnabledRow")}</span>
              </Tooltip>
            }
          >
            <Switch
              label={t("settings.startup.wtEnabledRow")}
              checked={settingsStore.sync?.worktree?.enabled ?? true}
              onChange={(next) => {
                setLocalError(null);
                void berthApi
                  .saveWorktreePolicy({ ...(settingsStore.sync?.worktree ?? {}), enabled: next })
                  .then(() => settingsStore.refreshSync(true))
                  .then(() => feedbackStore.showToast(t("settings.startup.toastWtToggle")))
                  .catch((e) => setLocalError(classifyError(e as Error)));
              }}
            />
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.startup.wtDetectDesc")}>
                <span>{t("settings.startup.wtDetectRow")}</span>
              </Tooltip>
            }
          >
            <Switch
              label={t("settings.startup.wtDetectRow")}
              checked={settingsStore.sync?.worktree?.detect_unmanaged ?? true}
              onChange={(next) => {
                setLocalError(null);
                void berthApi
                  .saveWorktreePolicy({ ...(settingsStore.sync?.worktree ?? {}), detect_unmanaged: next })
                  .then(() => settingsStore.refreshSync(true))
                  .then(() => feedbackStore.showToast(t("settings.startup.toastWtDetect")))
                  .catch((e) => setLocalError(classifyError(e as Error)));
              }}
            />
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.v2.startup.wtRootTip")}>
                <span>{t("settings.v2.startup.wtRootLabel")}</span>
              </Tooltip>
            }
          >
            <DirectoryPicker value={wtRootDraft} onChange={setWtRootDraft} placeholder={t("settings.startup.wtRootPlaceholder")} title={t("settings.startup.wtRootTitle")} />
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.v2.startup.wtCopyTip")}>
                <span>{t("settings.startup.wtCopyAria")}</span>
              </Tooltip>
            }
          >
            <TextField aria-label={t("settings.startup.wtCopyAria")} value={wtCopyDraft} onChange={(e) => setWtCopyDraft(e.target.value)} placeholder=".env, .env.local, .env.*.local" />
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.startup.wtStrideDesc")}>
                <span>{t("settings.startup.wtStrideRow")}</span>
              </Tooltip>
            }
          >
            <TextField aria-label={t("settings.startup.wtStrideRow")} value={wtStrideDraft} onChange={(e) => setWtStrideDraft(e.target.value)} placeholder="100" />
            <ActionButton size="sm" variant="primary" busy={busyKey === "saveWtPolicy"} onClick={saveWorktreePolicy}>
              {t("settings.startup.saveWtPolicyBtn")}
            </ActionButton>
          </SettingRow>
        </SettingsGroup>

        <SettingsGroup title={t("settings.v2.startup.ghGroupTitle")}>
          <SettingRow
            title={
              <Tooltip label={t("settings.startup.ghCloneRootDesc")}>
                <span>{t("settings.startup.ghCloneRootRow")}</span>
              </Tooltip>
            }
          >
            <DirectoryPicker value={ghCloneRootDraft} onChange={setGhCloneRootDraft} placeholder={t("settings.startup.ghCloneRootPlaceholder")} title={t("settings.startup.ghCloneRootTitle")} />
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.startup.ghStaleDaysDesc")}>
                <span>{t("settings.startup.ghStaleDaysRow")}</span>
              </Tooltip>
            }
          >
            <TextField aria-label={t("settings.startup.ghStaleDaysAria")} value={ghStaleDaysDraft} onChange={(e) => setGhStaleDaysDraft(e.target.value)} placeholder="365" />
            <ActionButton size="sm" variant="primary" busy={busyKey === "saveGhPolicy"} onClick={saveGitHubPolicy}>
              {t("settings.startup.saveGhPolicyBtn")}
            </ActionButton>
          </SettingRow>
        </SettingsGroup>
      </div>
    </EdgeView>
  );
}
