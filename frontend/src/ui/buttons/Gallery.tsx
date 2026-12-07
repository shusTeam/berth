import { ActionButton } from "./ActionButton";
import { IconButton } from "./IconButton";
import { MacSpinner } from "./MacSpinner";
import { MorphIcon } from "./MorphIcon";
import type { IconName } from "./morphIconPaths";
import { GalleryRow, GallerySection } from "../../gallery/layout";

const ICONS: IconName[] = ["berth-mark", "runtime", "server", "storage", "search", "refresh", "copy", "check", "chevron-right", "chevron-down", "star", "star-filled"];

export function ButtonsGallery() {
  return (
    <GallerySection title="buttons" note="27px 扁平按钮、图标按钮、菊花加载与连续形变图标。">
      <GalleryRow label="ActionButton">
        <ActionButton variant="primary" icon="play" onClick={() => undefined}>主要操作</ActionButton>
        <ActionButton variant="secondary" icon="copy" onClick={() => undefined}>次要操作</ActionButton>
        <ActionButton variant="ghost" icon="search" onClick={() => undefined}>幽灵按钮</ActionButton>
        <ActionButton variant="danger" icon="trash" onClick={() => undefined}>危险</ActionButton>
        <ActionButton variant="danger-solid" icon="trash" onClick={() => undefined}>危险确认</ActionButton>
      </GalleryRow>
      <GalleryRow label="尺寸状态">
        <ActionButton size="sm" onClick={() => undefined}>小号 27</ActionButton>
        <ActionButton size="md" onClick={() => undefined}>中号 27</ActionButton>
        <ActionButton size="lg" onClick={() => undefined}>大号 33</ActionButton>
        <ActionButton disabled onClick={() => undefined}>禁用</ActionButton>
        <ActionButton disabled disabledReason="需要先完成前序步骤" onClick={() => undefined}>禁用带原因</ActionButton>
        <ActionButton busy onClick={() => undefined}>执行中</ActionButton>
        <ActionButton icon="copy" compactLabel="narrow" onClick={() => undefined}>窄容器收起</ActionButton>
      </GalleryRow>
      <GalleryRow label="IconButton">
        <IconButton icon="refresh" label="刷新" onClick={() => undefined} />
        <IconButton icon="pin" label="固定" pressed onClick={() => undefined} />
        <IconButton icon="copy" label="复制" disabled onClick={() => undefined} />
        <IconButton icon="logs" label="读取日志" busy onClick={() => undefined} />
        <IconButton icon="refresh" label="刷新中" spinning onClick={() => undefined} />
      </GalleryRow>
      <GalleryRow label="MacSpinner">
        <MacSpinner />
        <span style={{ color: "var(--color-muted)", fontSize: 12 }}>12 瓣原生加载指示</span>
      </GalleryRow>
      <GalleryRow label="MorphIcon">
        {ICONS.map((name, index) => (
          <span key={name} title={name} style={{ display: "inline-flex", padding: 5, border: "1px solid var(--mat-border-hairline)", borderRadius: 5 }}>
            <MorphIcon name={name} hovered={index % 2 === 1} />
          </span>
        ))}
      </GalleryRow>
    </GallerySection>
  );
}
