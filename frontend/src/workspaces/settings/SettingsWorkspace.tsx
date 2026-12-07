import type { Appearance } from "../../api/types";
import type { LocalePref } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useNav } from "../../state/nav";
import { useSettingsStore } from "../../state/settings";
import { AppearanceControls } from "../../features/appearance/AppearanceControls";
import { SkeletonPanel } from "../../ui/overlays";
import { ViewStage } from "../../ui/shell";
import { AccountsSettingsView } from "./AccountsSettingsView";
import { ActivityWindowSettingsView } from "./ActivityWindowSettingsView";
import { StartupSettingsView } from "./StartupSettingsView";
import { StatusbarSettingsView } from "./StatusbarSettingsView";
import { SyncSettingsView } from "./SyncSettingsView";

/** 一级菜单「设置」：外观 / 设备监视条 / 活动与窗口 / 同步与恢复 / 账号 / 启动。 */
export function SettingsWorkspace({
  appearance,
  themeMode,
  onThemeModeChange,
  localePref,
  onLocalePrefChange,
  onAppearanceChange,
  onWallpaperChange,
}: {
  appearance: Appearance;
  themeMode: "light" | "dark" | "system";
  onThemeModeChange: (m: "light" | "dark" | "system") => void;
  localePref?: LocalePref;
  onLocalePrefChange?: (next: LocalePref) => void;
  onAppearanceChange: (patch: Partial<Appearance>) => void;
  onWallpaperChange: (file: File | null) => void;
}) {
  const navStore = useNav();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();

  if (!settingsStore.sync && navStore.settingsTab !== "appearance" && navStore.settingsTab !== "statusbar") {
    return <SkeletonPanel rows={4} error={feedbackStore.readErrors.sync} onRetry={() => void settingsStore.refreshSync(true)} />;
  }

  return (
    <ViewStage activeKey={navStore.settingsTab} className="set-stage">
      {navStore.settingsTab === "appearance" ? (
        <AppearanceControls
          appearance={appearance}
          themeMode={themeMode}
          onThemeModeChange={onThemeModeChange}
          localePref={localePref}
          onLocalePrefChange={onLocalePrefChange}
          onChange={onAppearanceChange}
          onWallpaper={onWallpaperChange}
        />
      ) : null}
      {navStore.settingsTab === "statusbar" ? (
        <StatusbarSettingsView
          layout={settingsStore.statusLayout}
          appearance={appearance}
          onLayoutChange={settingsStore.saveStatusLayout}
          onAppearanceChange={onAppearanceChange}
        />
      ) : null}
      {navStore.settingsTab === "activity_win" ? <ActivityWindowSettingsView /> : null}
      {navStore.settingsTab === "sync" ? <SyncSettingsView /> : null}
      {navStore.settingsTab === "accounts" ? <AccountsSettingsView /> : null}
      {navStore.settingsTab === "startup" ? <StartupSettingsView /> : null}
    </ViewStage>
  );
}
