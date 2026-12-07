import { useEffect, useState } from "react";
import { berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../../api/client";
import type { MacPermissionsSnapshot, UpdaterChannel, UpdaterSnapshot } from "../../api/types";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { ActionButton } from "../../ui/buttons";
import { SegmentedPicker, SettingRow, Switch } from "../../ui/form";
import { StatusBadge, TagPill } from "../../ui/readouts";
import { SettingsGroup } from "./SettingsGroup";

export function UpdateAndPermissionsSection({
  onError,
}: {
  onError: (err: StructuredUIError | null) => void;
}) {
  const feedbackStore = useFeedback();
  const { locale, t } = useI18n();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [updaterSnap, setUpdaterSnap] = useState<UpdaterSnapshot | null>(null);
  const [macPerms, setMacPerms] = useState<MacPermissionsSnapshot | null>(null);

  useEffect(() => {
    let active = true;
    const off = onDesktopEvent<UpdaterSnapshot>("updater:state", (next) => {
      if (active && next) setUpdaterSnap(next);
    });
    if (typeof berthApi.getUpdaterSnapshot === "function") {
      void berthApi
        .getUpdaterSnapshot()
        .then((res) => {
          if (active && res) setUpdaterSnap(res);
        })
        .catch(() => undefined);
    }
    if (typeof berthApi.getMacPermissions === "function") {
      void berthApi
        .getMacPermissions()
        .then((res) => {
          if (active && res) setMacPerms(res);
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
      off();
    };
  }, []);

  return (
    <>
      <SettingsGroup title={t("updater.settings.panelTitle")}>
        <SettingRow
          title={t("updater.settings.versionRow")}
          description={t("updater.settings.versionDesc", {
            repo: updaterSnap?.repository || "shusTeam/berth",
            channel: updaterSnap?.effective_channel === "rc" ? t("updater.badge.rc") : t("updater.badge.stable"),
            verify: updaterSnap?.has_public_key ? t("updater.badge.signed") : t("updater.badge.digest"),
          })}
        >
          <span className="set-upd-ver-pill tabular-nums">
            v{(updaterSnap?.current_version || "0.1.0-dev").replace(/^v/i, "")}
          </span>
          {updaterSnap?.commit && updaterSnap.commit !== "dev" ? (
            <TagPill tone="muted" label={updaterSnap.commit.slice(0, 8)} />
          ) : null}
          {updaterSnap?.platform ? (
            <TagPill tone="muted" label={`${updaterSnap.platform}/${updaterSnap.arch}`} />
          ) : null}
        </SettingRow>

        <SettingRow title={t("updater.settings.channelRow")} hint={t("updater.settings.channelHint")}>
          <SegmentedPicker<UpdaterChannel>
            ariaLabel={t("updater.settings.channelRow")}
            value={updaterSnap?.prefs.channel ?? "auto"}
            onChange={(channel) => {
              const base = updaterSnap?.prefs ?? { channel: "auto", auto_check: true };
              setBusyKey("updaterPrefs");
              onError(null);
              void berthApi
                .setUpdaterPrefs({ ...base, channel })
                .then((next) => {
                  setUpdaterSnap(next);
                  feedbackStore.showToast(t("updater.toast.prefsSaved"));
                })
                .catch((e) => onError(classifyError(e as Error)))
                .finally(() => setBusyKey(null));
            }}
            options={[
              { value: "auto", label: t("updater.channel.auto") },
              { value: "stable", label: t("updater.channel.stable") },
              { value: "rc", label: t("updater.channel.rc") },
            ]}
          />
        </SettingRow>

        <SettingRow title={t("updater.settings.autoCheckRow")} description={t("updater.settings.autoCheckDesc")}>
          <Switch
            label={t("updater.settings.autoCheckRow")}
            checked={updaterSnap ? updaterSnap.prefs.auto_check : true}
            disabled={busyKey === "updaterPrefs"}
            onChange={(auto_check) => {
              const base = updaterSnap?.prefs ?? { channel: "auto", auto_check: true };
              setBusyKey("updaterPrefs");
              onError(null);
              void berthApi
                .setUpdaterPrefs({ ...base, auto_check })
                .then((next) => {
                  setUpdaterSnap(next);
                  feedbackStore.showToast(t("updater.toast.prefsSaved"));
                })
                .catch((e) => onError(classifyError(e as Error)))
                .finally(() => setBusyKey(null));
            }}
          />
        </SettingRow>

        {updaterSnap?.prefs.skipped_version ? (
          <SettingRow
            title={t("updater.settings.skippedRow")}
            description={t("updater.settings.skippedDesc", {
              version: `v${updaterSnap.prefs.skipped_version.replace(/^v/i, "")}`,
            })}
          >
            <ActionButton
              size="sm"
              busy={busyKey === "clearSkip"}
              onClick={() => {
                setBusyKey("clearSkip");
                onError(null);
                void berthApi
                  .clearSkippedUpdateVersion()
                  .then((next) => {
                    setUpdaterSnap(next);
                    feedbackStore.showToast(t("updater.toast.clearedSkip"));
                  })
                  .catch((e) => onError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              {t("updater.action.restoreSkipped")}
            </ActionButton>
          </SettingRow>
        ) : null}

        <SettingRow
          title={t("updater.settings.checkRow")}
          description={t("updater.settings.checkDesc", {
            time: updaterSnap?.prefs.last_checked_at
              ? new Intl.DateTimeFormat(locale === "en-US" ? "en-US" : "zh-CN", {
                  dateStyle: "medium",
                  timeStyle: "short",
                }).format(new Date(updaterSnap.prefs.last_checked_at))
              : t("updater.lastCheckedNever"),
          })}
        >
          <ActionButton
            size="sm"
            icon="external"
            variant="ghost"
            onClick={() => {
              const url = `https://github.com/${updaterSnap?.repository || "shusTeam/berth"}/releases`;
              void berthApi.openExternalURL(url).catch((e) => onError(classifyError(e as Error)));
            }}
          >
            {t("updater.settings.releasesBtn")}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="primary"
            busy={busyKey === "checkUpdate" || updaterSnap?.state === "checking"}
            onClick={() => {
              setBusyKey("checkUpdate");
              onError(null);
              void berthApi
                .checkAppUpdate(true)
                .then((next) => setUpdaterSnap(next))
                .catch((e) => onError(classifyError(e as Error)))
                .finally(() => setBusyKey(null));
            }}
          >
            {updaterSnap?.state === "available" || updaterSnap?.state === "ready"
              ? t("updater.action.openWindow")
              : t("updater.settings.checkBtn")}
          </ActionButton>
        </SettingRow>

        {updaterSnap?.mac_cli.supported ? (
          <SettingRow
            title={t("updater.settings.macCliRow")}
            description={
              updaterSnap.mac_cli.installed
                ? t("updater.settings.macCliInstalled", {
                    path: updaterSnap.mac_cli.path || "",
                    target: updaterSnap.mac_cli.target || "",
                  })
                : updaterSnap.mac_cli.conflict
                  ? updaterSnap.mac_cli.conflict_kind === "symlink"
                    ? t("updater.settings.macCliConflictSymlink", {
                        path: updaterSnap.mac_cli.conflict_path || updaterSnap.mac_cli.candidate || "/usr/local/bin/berth",
                        target: updaterSnap.mac_cli.conflict_target || "—",
                      })
                    : updaterSnap.mac_cli.conflict_kind === "dir"
                      ? t("updater.settings.macCliConflictDir", {
                          path: updaterSnap.mac_cli.conflict_path || updaterSnap.mac_cli.candidate || "/usr/local/bin/berth",
                        })
                      : t("updater.settings.macCliConflictFile", {
                          path: updaterSnap.mac_cli.conflict_path || updaterSnap.mac_cli.candidate || "/usr/local/bin/berth",
                        })
                  : t("updater.settings.macCliMissing", {
                      candidate: updaterSnap.mac_cli.candidate || "/usr/local/bin/berth",
                    })
            }
          >
            {updaterSnap.mac_cli.conflict ? (
              <StatusBadge tone="warn" label={t("updater.settings.macCliConflictBadge")} />
            ) : null}
            <ActionButton
              size="sm"
              busy={busyKey === "installMacCli"}
              disabled={Boolean(updaterSnap.mac_cli.conflict)}
              disabledReason={updaterSnap.mac_cli.conflict ? t("updater.settings.macCliConflictDisabled") : undefined}
              onClick={() => {
                setBusyKey("installMacCli");
                onError(null);
                void berthApi
                  .installMacCLISymlink()
                  .then((cli) => {
                    setUpdaterSnap((cur) => (cur ? { ...cur, mac_cli: cli } : cur));
                    feedbackStore.showToast(t("updater.settings.macCliSuccess", { path: cli.path || cli.candidate || "" }));
                  })
                  .catch((e) => onError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              {updaterSnap.mac_cli.installed ? t("updater.settings.macCliReinstallBtn") : t("updater.settings.macCliBtn")}
            </ActionButton>
          </SettingRow>
        ) : null}
      </SettingsGroup>

      {macPerms?.supported ? (
        <SettingsGroup
          title={t("updater.macPerms.panelTitle")}
          actions={
            <ActionButton
              size="sm"
              icon="refresh"
              variant="ghost"
              busy={busyKey === "refreshMacPerms"}
              onClick={() => {
                setBusyKey("refreshMacPerms");
                onError(null);
                void berthApi
                  .getMacPermissions()
                  .then((res) => {
                    if (res) setMacPerms(res);
                  })
                  .catch((e) => onError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              {t("updater.macPerms.refreshBtn")}
            </ActionButton>
          }
        >
          <SettingRow title={t("updater.macPerms.fdaTitle")} description={t("updater.macPerms.fdaDesc")}>
            <StatusBadge
              tone={macPerms.full_disk_access ? "ok" : "warn"}
              label={macPerms.full_disk_access ? t("updater.macPerms.statusGranted") : t("updater.macPerms.statusMissing")}
            />
            <ActionButton
              size="sm"
              icon="external"
              variant={macPerms.full_disk_access ? "ghost" : "primary"}
              onClick={() => {
                onError(null);
                void berthApi.openMacSystemSettings("all_files").catch((e) => onError(classifyError(e as Error)));
              }}
            >
              {t("updater.macPerms.openSettingsBtn")}
            </ActionButton>
          </SettingRow>

          <SettingRow title={t("updater.macPerms.filesTitle")} description={t("updater.macPerms.filesDesc")}>
            <StatusBadge tone="neutral" label={t("updater.macPerms.statusOnDemand")} />
            <ActionButton
              size="sm"
              icon="external"
              variant="ghost"
              onClick={() => {
                onError(null);
                void berthApi.openMacSystemSettings("files_and_folders").catch((e) => onError(classifyError(e as Error)));
              }}
            >
              {t("updater.macPerms.openSettingsBtn")}
            </ActionButton>
          </SettingRow>

          <SettingRow title={t("updater.macPerms.localNetTitle")} description={t("updater.macPerms.localNetDesc")}>
            <StatusBadge tone="neutral" label={t("updater.macPerms.statusOnDemand")} />
            <ActionButton
              size="sm"
              icon="external"
              variant="ghost"
              onClick={() => {
                onError(null);
                void berthApi.openMacSystemSettings("local_network").catch((e) => onError(classifyError(e as Error)));
              }}
            >
              {t("updater.macPerms.openSettingsBtn")}
            </ActionButton>
          </SettingRow>

          <SettingRow title={t("updater.macPerms.loginTitle")} description={t("updater.macPerms.loginDesc")}>
            <StatusBadge
              tone={macPerms.login_item_enabled ? "ok" : "neutral"}
              label={macPerms.login_item_enabled ? t("updater.macPerms.statusEnabled") : t("updater.macPerms.statusDisabled")}
            />
            <ActionButton
              size="sm"
              icon="external"
              variant="ghost"
              onClick={() => {
                onError(null);
                void berthApi.openMacSystemSettings("login_items").catch((e) => onError(classifyError(e as Error)));
              }}
            >
              {t("updater.macPerms.openSettingsBtn")}
            </ActionButton>
          </SettingRow>

          <SettingRow
            title={t("updater.macPerms.locationTitle")}
            description={
              macPerms.install_ready
                ? macPerms.app_bundle_path
                  ? t("updater.macPerms.locationReady", { path: macPerms.app_bundle_path })
                  : t("updater.macPerms.locationReadyFallback")
                : (macPerms.items?.find((it) => it.key === "app_location")?.detail || t("updater.preflight.blockedFallback"))
            }
          >
            <StatusBadge
              tone={macPerms.install_ready ? "ok" : "warn"}
              label={macPerms.install_ready ? t("updater.macPerms.statusGranted") : t("updater.macPerms.statusBlocked")}
            />
            <ActionButton
              size="sm"
              icon="external"
              variant={macPerms.install_ready ? "ghost" : "primary"}
              onClick={() => {
                onError(null);
                void berthApi.openMacSystemSettings("security").catch((e) => onError(classifyError(e as Error)));
              }}
            >
              {t("updater.macPerms.openSettingsBtn")}
            </ActionButton>
          </SettingRow>
        </SettingsGroup>
      ) : null}
    </>
  );
}
