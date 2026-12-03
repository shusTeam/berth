import type { Appearance } from "../api/types";
import type { StructuredUIError } from "../api/client";
import { useI18n, type LocalePref } from "../i18n";
import { ColorSwatchPicker, FilePicker, InlineCollapse, Select, SettingRow, Slider, Switch } from "./controls";
import { ActionButton, FeedbackBanner, SegmentedPicker, SurfacePanel } from "./primitives";

export const appearanceDefaults: Appearance = {
  accent: "", text_size: 100, blur: 0, veil: 76, sidebar: 199, collapsed: false, compact_rows: false,
  pinned: false, status_bar: false, wallpaper: "", taskbar: true, taskbar_side: "tray", strip_bars: true, strip_rows: 2, strip_mono: false,
  locale: "system",
};

export function AppearanceControls({
  appearance,
  themeMode,
  onThemeModeChange,
  localePref,
  onLocalePrefChange,
  onChange,
  onWallpaper,
  error = null,
  onDismissError,
}: {
  error?: StructuredUIError | null;
  onDismissError?: () => void;
  appearance: Appearance;
  themeMode?: "light" | "dark" | "system";
  onThemeModeChange?: (mode: "light" | "dark" | "system") => void;
  localePref?: LocalePref;
  onLocalePrefChange?: (next: LocalePref) => void;
  onChange: (patch: Partial<Appearance>) => void;
  onWallpaper: (file: File | null) => void;
}) {
  const { pref: currentPref, setLocalePref, t } = useI18n();
  const effectiveLocalePref = localePref ?? currentPref;
  const handleLocaleChange = (next: LocalePref) => {
    if (onLocalePrefChange) {
      onLocalePrefChange(next);
    } else {
      setLocalePref(next);
      onChange({ locale: next });
    }
  };

  return (
    <div className="appearance-settings workspace-stack">
      <FeedbackBanner error={error} onDismiss={() => onDismissError?.()} />
      <SurfacePanel title={t("settings.appearance.panel")} flush>
        {themeMode && onThemeModeChange ? (
          <SettingRow title={t("settings.appearance.themeMode")} hint={t("settings.appearance.themeHint")}>
            <SegmentedPicker
              ariaLabel={t("settings.appearance.themeMode")}
              value={themeMode}
              onChange={onThemeModeChange}
              options={[
                { value: "system", label: t("common.theme.system") },
                { value: "light", label: t("common.theme.light") },
                { value: "dark", label: t("common.theme.dark") },
              ]}
            />
          </SettingRow>
        ) : null}
        <SettingRow title={t("settings.appearance.language")} hint={t("settings.appearance.languageHint")}>
          <SegmentedPicker
            ariaLabel={t("settings.appearance.language")}
            value={effectiveLocalePref}
            onChange={handleLocaleChange}
            options={[
              { value: "system", label: t("common.locale.system") },
              { value: "zh-CN", label: t("common.locale.zh") },
              { value: "en-US", label: t("common.locale.en") },
            ]}
          />
        </SettingRow>
        <SettingRow title={t("settings.appearance.wallpaper")} hint={t("settings.appearance.wallpaperHint")}>
          <FilePicker label={t("settings.appearance.pickImage")} accept="image/png,image/jpeg,image/gif,image/webp" onPick={onWallpaper} />
          {appearance.wallpaper ? (
            <ActionButton size="sm" onClick={() => onWallpaper(null)}>
              {t("settings.appearance.remove")}
            </ActionButton>
          ) : null}
        </SettingRow>
        <SettingRow title={t("settings.appearance.accent")} hint={t("settings.appearance.accentHint")}>
          <ColorSwatchPicker label={t("settings.appearance.accent")} value={appearance.accent} onChange={(accent) => onChange({ accent })} />
          {appearance.accent ? (
            <ActionButton size="sm" onClick={() => onChange({ accent: "" })}>
              {t("settings.appearance.restoreDefault")}
            </ActionButton>
          ) : null}
        </SettingRow>
        <SettingRow title={t("settings.appearance.textSize")}>
          <Select
            label={t("settings.appearance.textSize")}
            value={String(appearance.text_size)}
            onChange={(next) => onChange({ text_size: Number(next) })}
            options={[90, 100, 110, 120].map((size) => ({ value: String(size), label: size + "%" }))}
          />
        </SettingRow>
        <SettingRow title={t("settings.appearance.compactRows")} hint={t("settings.appearance.compactRowsHint")}>
          <Switch
            label={t("settings.appearance.compactRows")}
            checked={Boolean(appearance.compact_rows)}
            onChange={(next) => onChange({ compact_rows: next })}
          />
        </SettingRow>
        <SettingRow title={t("settings.appearance.pinned")}>
          <Switch
            label={t("settings.appearance.pinned")}
            checked={appearance.pinned}
            onChange={(next) => onChange({ pinned: next })}
          />
        </SettingRow>
      </SurfacePanel>
      <InlineCollapse open={Boolean(appearance.wallpaper)}>
        <SurfacePanel title={t("settings.appearance.wallpaperPanel")} flush>
          <SettingRow title={t("settings.appearance.wallpaperPreview")}>
            {appearance.wallpaper ? (
              <img className="wallpaper-preview" src={appearance.wallpaper} alt={t("settings.appearance.wallpaperPreview")} />
            ) : null}
          </SettingRow>
          <SettingRow title={t("settings.appearance.wallpaperBlur")}>
            <Slider label={t("settings.appearance.wallpaperBlur")} min={0} max={31} value={appearance.blur} unit="px" onCommit={(blur) => onChange({ blur })} />
          </SettingRow>
          <SettingRow title={t("settings.appearance.wallpaperVeil")}>
            <Slider label={t("settings.appearance.wallpaperVeil")} min={35} max={100} value={appearance.veil} unit="%" onCommit={(veil) => onChange({ veil })} />
          </SettingRow>
        </SurfacePanel>
      </InlineCollapse>
    </div>
  );
}
