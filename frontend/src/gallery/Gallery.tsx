import { useEffect, useState } from "react";
import { SegmentedPicker } from "../ui/form/SegmentedFilter";
import { ShellGallery } from "../ui/shell/Gallery";
import { ButtonsGallery } from "../ui/buttons/Gallery";
import { FormGallery } from "../ui/form/Gallery";
import { DataGallery } from "../ui/data/Gallery";
import { ReadoutsGallery } from "../ui/readouts/Gallery";
import { InspectorGallery } from "../ui/inspector/Gallery";
import { OverlaysGallery } from "../ui/overlays/Gallery";

type ThemeChoice = "light" | "dark";
type RenderChoice = "standard" | "low";
type WidthChoice = "699" | "1079" | "1599";

export function Gallery() {
  const [theme, setTheme] = useState<ThemeChoice>("dark");
  const [renderMode, setRenderMode] = useState<RenderChoice>("standard");
  const [widthChoice, setWidthChoice] = useState<WidthChoice>("1079");
  const width = Number(widthChoice);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);
  useEffect(() => {
    document.documentElement.setAttribute("data-render", renderMode);
  }, [renderMode]);

  return (
    <div style={{ minHeight: "100vh", background: "var(--color-panel)", color: "var(--color-text)" }}>
      <div
        style={{
          position: "sticky",
          top: 0,
          zIndex: "var(--z-sticky)",
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 13,
          padding: "9px 17px",
          background: "var(--mat-chrome)",
          borderBottom: "1px solid var(--mat-border-hairline)",
          backdropFilter: "blur(18px)",
        }}
      >
        <strong style={{ fontSize: 14 }}>Berth 组件样板</strong>
        <span style={{ color: "var(--color-muted)", fontSize: 12 }}>主题</span>
        <SegmentedPicker ariaLabel="主题" value={theme} onChange={setTheme} size="sm" options={[{ value: "light", label: "亮色" }, { value: "dark", label: "暗色" }]} />
        <span style={{ color: "var(--color-muted)", fontSize: 12 }}>渲染档</span>
        <SegmentedPicker ariaLabel="渲染档" value={renderMode} onChange={setRenderMode} size="sm" options={[{ value: "standard", label: "标准" }, { value: "low", label: "低功耗" }]} />
        <span style={{ color: "var(--color-muted)", fontSize: 12 }}>画布宽度</span>
        <SegmentedPicker ariaLabel="画布宽度" value={widthChoice} onChange={setWidthChoice} size="sm" options={[{ value: "699", label: "699" }, { value: "1079", label: "1079" }, { value: "1599", label: "1599" }]} />
      </div>
      <div
        style={{
          width: `${width}px`,
          margin: "0 auto",
          minHeight: "calc(100vh - 47px)",
          borderLeft: "1px solid var(--mat-border-hairline)",
          borderRight: "1px solid var(--mat-border-hairline)",
          background: "var(--color-panel)",
          boxSizing: "border-box",
        }}
      >
        <ShellGallery />
        <ButtonsGallery />
        <FormGallery />
        <DataGallery />
        <ReadoutsGallery />
        <InspectorGallery />
        <OverlaysGallery />
      </div>
    </div>
  );
}
