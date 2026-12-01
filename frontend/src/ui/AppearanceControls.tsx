import type { Appearance } from "../api/types";
import type { StructuredUIError } from "../api/client";
import { ColorSwatchPicker, FilePicker, InlineCollapse, Select, SettingRow, Slider, Switch } from "./controls";
import { ActionButton, FeedbackBanner, SegmentedPicker, SurfacePanel } from "./primitives";

export const appearanceDefaults: Appearance = {
  accent: "", text_size: 100, blur: 0, veil: 76, sidebar: 199, collapsed: false, compact_rows: false,
  pinned: false, status_bar: false, wallpaper: "", taskbar: true, taskbar_side: "tray", strip_bars: true, strip_rows: 2, strip_mono: false,
};

export function AppearanceControls({ appearance, themeMode, onThemeModeChange, onChange, onWallpaper, error = null, onDismissError }: {
  error?: StructuredUIError | null;
  onDismissError?: () => void;
  appearance: Appearance;
  themeMode?: "light" | "dark" | "system";
  onThemeModeChange?: (mode: "light" | "dark" | "system") => void;
  onChange: (patch: Partial<Appearance>) => void;
  onWallpaper: (file: File | null) => void;
}) {
  return (
    <div className="appearance-settings workspace-stack">
      <FeedbackBanner error={error} onDismiss={() => onDismissError?.()} />
      <SurfacePanel title="外观" flush>
      {themeMode && onThemeModeChange ? (
        <SettingRow title="主题模式" hint="顶栏右上角单图标按钮也可随时切换">
          <SegmentedPicker
            ariaLabel="主题模式"
            value={themeMode}
            onChange={onThemeModeChange}
            options={[
              { value: "system", label: "跟随系统" },
              { value: "light", label: "浅色" },
              { value: "dark", label: "深色" },
            ]}
          />
        </SettingRow>
      ) : null}
      <SettingRow title="窗口背景图片" hint="支持 PNG、JPEG、GIF 或 WebP，仅存本机">
        <FilePicker label="选择图片" accept="image/png,image/jpeg,image/gif,image/webp" onPick={onWallpaper} />
        {appearance.wallpaper ? <ActionButton size="sm" onClick={() => onWallpaper(null)}>移除</ActionButton> : null}
      </SettingRow>
      <SettingRow title="自定义强调色" hint="留空或点击预设恢复主题默认强调色">
        <ColorSwatchPicker label="自定义强调色" value={appearance.accent} onChange={(accent) => onChange({ accent })} />
        {appearance.accent ? <ActionButton size="sm" onClick={() => onChange({ accent: "" })}>恢复预设</ActionButton> : null}
      </SettingRow>
      <SettingRow title="界面字号">
        <Select label="界面字号" value={String(appearance.text_size)} onChange={(next) => onChange({ text_size: Number(next) })}
          options={[90, 100, 110, 120].map((size) => ({ value: String(size), label: size + "%" }))} />
      </SettingRow>
      <SettingRow title="紧凑列表行高" hint="表格行高 29 → 25 px">
        <Switch label="紧凑列表行高" checked={Boolean(appearance.compact_rows)} onChange={(next) => onChange({ compact_rows: next })} />
      </SettingRow>
      <SettingRow title="窗口置顶">
        <Switch label="窗口置顶" checked={appearance.pinned} onChange={(next) => onChange({ pinned: next })} />
      </SettingRow>
      </SurfacePanel>
      <InlineCollapse open={Boolean(appearance.wallpaper)}>
        <SurfacePanel title="背景图片" flush>
          <SettingRow title="背景预览">
            {appearance.wallpaper ? <img className="wallpaper-preview" src={appearance.wallpaper} alt="背景预览" /> : null}
          </SettingRow>
          <SettingRow title="背景模糊度">
            <Slider label="背景模糊度" min={0} max={31} value={appearance.blur} unit="px" onCommit={(blur) => onChange({ blur })} />
          </SettingRow>
          <SettingRow title="表面遮罩浓度">
            <Slider label="表面遮罩浓度" min={35} max={100} value={appearance.veil} unit="%" onCommit={(veil) => onChange({ veil })} />
          </SettingRow>
        </SurfacePanel>
      </InlineCollapse>
    </div>
  );
}
