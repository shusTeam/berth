import { useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useSettingsStore } from "../../state/settings";
import { EdgeView } from "../../ui/data";
import { SegmentedPicker, SettingRow, Switch } from "../../ui/form";
import { FeedbackBanner, Tooltip } from "../../ui/overlays";
import { SettingsGroup } from "./SettingsGroup";
import { getPopupKinds } from "./settingsUtils";

export function ActivityWindowSettingsView() {
  const { t } = useI18n();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const policy = settingsStore.activityPolicy ?? {
    popup_by_kind: {},
    close_behavior: "tray",
    pin_tool_windows: true,
    remember_geometry: true,
    middle_click_new_window: true,
  };

  const updatePolicy = async (patch: Record<string, unknown>) => {
    setLocalError(null);
    try {
      await berthApi.saveActivityPolicy({ ...policy, ...patch });
      await settingsStore.refreshSync(false);
      feedbackStore.showToast(t("settings.activityWin.toastSaved"));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    }
  };

  return (
    <EdgeView>
      <div className="set-page">
        <FeedbackBanner error={localError ?? feedbackStore.readErrors.sync ?? null} onDismiss={() => setLocalError(null)} />
        <SettingsGroup title={t("settings.v2.activityWin.autoOpenTitle")}>
          {getPopupKinds().map((item) => {
            const current = (policy.popup_by_kind?.[item.key] as "merged" | "separate" | "record") || "merged";
            return (
              <SettingRow
                key={item.key}
                title={
                  item.tooltip ? (
                    <Tooltip label={item.tooltip}>
                      <span>{item.label}</span>
                    </Tooltip>
                  ) : (
                    item.label
                  )
                }
              >
                <SegmentedPicker
                  ariaLabel={t("settings.activityWin.popupPolicyAria", { label: item.label })}
                  value={current}
                  onChange={(mode) => {
                    void updatePolicy({ popup_by_kind: { ...policy.popup_by_kind, [item.key]: mode } });
                  }}
                  options={[
                    { value: "merged", label: t("settings.v2.activityWin.modeMergedShort") },
                    { value: "separate", label: t("settings.activityWin.modeSeparate") },
                    { value: "record", label: t("settings.activityWin.modeRecord") },
                  ]}
                />
              </SettingRow>
            );
          })}
        </SettingsGroup>

        <SettingsGroup title={t("settings.activityWin.behaviorPanel")}>
          <SettingRow title={t("settings.activityWin.closeRow")}>
            <SegmentedPicker
              ariaLabel={t("settings.activityWin.closeAria")}
              value={(policy.close_behavior as "tray" | "quit") || "tray"}
              onChange={(close_behavior) => void updatePolicy({ close_behavior })}
              options={[
                { value: "tray", label: t("settings.activityWin.closeTray") },
                { value: "quit", label: t("settings.activityWin.closeQuit") },
              ]}
            />
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.activityWin.pinToolsDesc")}>
                <span>{t("settings.activityWin.pinTools")}</span>
              </Tooltip>
            }
          >
            <Switch
              label={t("settings.activityWin.pinTools")}
              checked={policy.pin_tool_windows}
              onChange={(pin_tool_windows) => void updatePolicy({ pin_tool_windows })}
            />
          </SettingRow>
          <SettingRow title={t("settings.v2.activityWin.rememberSizePos")}>
            <Switch
              label={t("settings.activityWin.rememberGeometry")}
              checked={policy.remember_geometry}
              onChange={(remember_geometry) => void updatePolicy({ remember_geometry })}
            />
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.activityWin.middleClickNewWinDesc")}>
                <span>{t("settings.v2.activityWin.middleClickOpen")}</span>
              </Tooltip>
            }
          >
            <Switch
              label={t("settings.activityWin.middleClickNewWin")}
              checked={policy.middle_click_new_window}
              onChange={(middle_click_new_window) => void updatePolicy({ middle_click_new_window })}
            />
          </SettingRow>
        </SettingsGroup>
      </div>
    </EdgeView>
  );
}
