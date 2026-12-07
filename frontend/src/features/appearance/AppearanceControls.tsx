import type { ReactNode } from "react";
import type { Appearance } from "../../api/types";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import { useI18n, type LocalePref } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { ColorSwatchPicker, FilePicker, Select, SettingRow, Slider, Switch } from "../../ui/form";
import { InlineCollapse, EdgeView } from "../../ui/data";
import { ActionButton } from "../../ui/buttons";
import { SegmentedPicker } from "../../ui/form";
import { FeedbackBanner, Tooltip } from "../../ui/overlays";
import { toBackendRenderTier, useRenderMode, type RenderModeSetting } from "../../ui/tokens";

export const appearanceDefaults: Appearance = {
  accent: "", text_size: 100, blur: 0, veil: 76, sidebar: 199, collapsed: false, compact_rows: false,
  pinned: false, status_bar: false, wallpaper: "", taskbar: true, taskbar_side: "tray", strip_bars: true, strip_rows: 2, strip_mono: false,
  locale: "system",
};

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="set-group">
      <header className="set-group-head">
        <h2>{title}</h2>
      </header>
      <div className="set-group-body">{children}</div>
    </section>
  );
}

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
  const renderMode = useRenderMode();
  const feedbackStore = useFeedback();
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
    <EdgeView>
      <div className="set-page">
        <FeedbackBanner error={error} onDismiss={() => onDismissError?.()} />
        <Group title={t("settings.appearance.panel")}>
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
          <SettingRow
            title={
              <Tooltip label={t("common.v2.appearance.renderHint")}>
                <span>{t("common.v2.appearance.renderMode")}</span>
              </Tooltip>
            }
          >
            <SegmentedPicker<RenderModeSetting>
              ariaLabel={t("common.v2.appearance.renderMode")}
              value={renderMode.setting}
              onChange={(next) => {
                const prev = renderMode.setting;
                renderMode.setSetting(next);
                void berthApi.setWindowRenderTier(toBackendRenderTier(next)).catch((cause) => {
                  renderMode.setSetting(prev);
                  feedbackStore.setError(classifyError(cause as Error));
                });
              }}
              options={[
                { value: "auto", label: t("common.v2.appearance.renderAuto") },
                { value: "standard", label: t("common.v2.appearance.renderStandard") },
                { value: "low", label: t("common.v2.appearance.renderLow") },
              ]}
            />
          </SettingRow>
          <SettingRow title={t("settings.appearance.textSize")}>
            <Select
              label={t("settings.appearance.textSize")}
              value={String(appearance.text_size)}
              onChange={(next) => onChange({ text_size: Number(next) })}
              options={[90, 100, 110, 120].map((size) => ({ value: String(size), label: `${size}%` }))}
            />
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.appearance.compactRowsHint")}>
                <span>{t("settings.appearance.compactRows")}</span>
              </Tooltip>
            }
          >
            <Switch label={t("settings.appearance.compactRows")} checked={Boolean(appearance.compact_rows)} onChange={(next) => onChange({ compact_rows: next })} />
          </SettingRow>
          <SettingRow title={t("settings.appearance.pinned")}>
            <Switch label={t("settings.appearance.pinned")} checked={appearance.pinned} onChange={(next) => onChange({ pinned: next })} />
          </SettingRow>
        </Group>

        <Group title={t("common.v2.appearance.personalizePanel")}>
          <SettingRow title={t("settings.appearance.accent")} hint={t("settings.appearance.accentHint")}>
            <ColorSwatchPicker label={t("settings.appearance.accent")} value={appearance.accent} onChange={(accent) => onChange({ accent })} />
            {appearance.accent ? (
              <ActionButton size="sm" variant="ghost" onClick={() => onChange({ accent: "" })}>
                {t("settings.appearance.restoreDefault")}
              </ActionButton>
            ) : null}
          </SettingRow>
          <SettingRow
            title={
              <Tooltip label={t("settings.appearance.wallpaperHint")}>
                <span>{t("settings.appearance.wallpaper")}</span>
              </Tooltip>
            }
          >
            <FilePicker label={t("settings.appearance.pickImage")} accept="image/png,image/jpeg,image/gif,image/webp" onPick={onWallpaper} />
            {appearance.wallpaper ? (
              <ActionButton size="sm" variant="ghost" onClick={() => onWallpaper(null)}>
                {t("settings.appearance.remove")}
              </ActionButton>
            ) : null}
          </SettingRow>
        </Group>

        <InlineCollapse open={Boolean(appearance.wallpaper)}>
          <Group title={t("settings.appearance.wallpaperPanel")}>
            {appearance.wallpaper ? (
              <div className="set-wallpaper-preview-wrap">
                <img className="set-wallpaper-preview" src={appearance.wallpaper} alt={t("settings.appearance.wallpaperPreview")} />
              </div>
            ) : null}
            <SettingRow title={t("settings.appearance.wallpaperBlur")}>
              <Slider label={t("settings.appearance.wallpaperBlur")} min={0} max={31} value={appearance.blur} unit="px" onCommit={(blur) => onChange({ blur })} />
            </SettingRow>
            <SettingRow title={t("settings.appearance.wallpaperVeil")}>
              <Slider label={t("settings.appearance.wallpaperVeil")} min={35} max={100} value={appearance.veil} unit="%" onCommit={(veil) => onChange({ veil })} />
            </SettingRow>
          </Group>
        </InlineCollapse>
      </div>
    </EdgeView>
  );
}
