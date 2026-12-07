import { MeterRow } from "./MeterRow";
import { StatusBadge } from "./StatusBadge";
import { TagPill } from "./TagPill";
import { PathChip } from "./PathChip";
import { RelativeTime } from "./RelativeTime";
import { CopyPill } from "./CopyPill";
import { DistroBadge } from "./DistroBadge";
import { StatusLeds } from "./StatusLeds";
import { SegMeter } from "./SegMeter";
import { Readout } from "./Readout";
import { PerfGraph } from "./PerfGraph";
import { AppIcon } from "./AppIcon";
import { HeatCell } from "./HeatCell";
import { DeviceFace } from "./DeviceFace";
import { GalleryRow, GallerySection, GalleryStack } from "../../gallery/layout";

const LEDS = [
  { tone: "ok" as const, label: "PWR" },
  { tone: "warn" as const, label: "NET" },
  { tone: "danger" as const, label: "ALM" },
];
const CPU_SERIES = [31, 36, 42, 47, 43, 55, 62, 59, 66, 73, 81, 78, 84, 91, 88, 91];
const MEM_SERIES = [55, 57, 58, 61, 60, 63, 64, 67, 66, 69, 71, 72, 74, 75, 77, 78];
const GAP_POINTS = [
  { ts: 1000, value: 42 },
  { ts: 1300, value: 58 },
  { ts: 1600, value: null },
  { ts: 2200, value: null },
  { ts: 2500, value: 64 },
  { ts: 2800, value: 79, culprits: [{ id: "gopls", cpuPct: 68 }, { id: "berth-sandbox", cpuPct: 9 }] },
];

export function ReadoutsGallery() {
  const iso = new Date(Date.now() - 17 * 60_000).toISOString();
  return (
    <GallerySection title="readouts" note="等宽读数、状态灯、十段表、性能曲线、机身面板、标签、路径与发行版标识。">
      <GalleryRow label="StatusLeds">
        <StatusLeds leds={LEDS} size="sm" />
        <StatusLeds leds={LEDS} />
        <StatusLeds leds={LEDS} size="lg" />
        <StatusLeds leds={[{ tone: "off", label: "PWR" }, { tone: "off", label: "NET" }, { tone: "off", label: "ALM" }]} />
      </GalleryRow>
      <GalleryRow label="SegMeter" align="start">
        <GalleryStack>
          <SegMeter value={42} />
          <SegMeter value={83} />
          <SegMeter value={94} />
          <SegMeter value={null} />
        </GalleryStack>
      </GalleryRow>
      <GalleryRow label="Readout" align="start">
        <div style={{ width: 81 }}><Readout value={37} unit="%" meter={37} /></div>
        <div style={{ width: 81 }}><Readout value={83} unit="%" meter={83} /></div>
        <div style={{ width: 81 }}><Readout value={94} unit="%" meter={94} /></div>
        <div style={{ width: 81 }}><Readout value={null} meter={null} /></div>
        <div style={{ width: 81 }}><Readout value="23" unit="ms" tone="muted" /></div>
      </GalleryRow>
      <GalleryRow label="PerfGraph" align="start">
        <div style={{ width: 241 }}><PerfGraph title="CPU" value={91} unit="%" series={CPU_SERIES} tone="danger" threshold={90} footerStart="4 核 · 负载 3.71" footerEnd="60s" /></div>
        <div style={{ width: 241 }}><PerfGraph title="内存" value="6.2" unit="/8G" series={MEM_SERIES} footerStart="缓存 1.1G" footerEnd="交换 0" /></div>
        <div style={{ width: 241 }}><PerfGraph title="24h 趋势" value={79} unit="%" points={GAP_POINTS} gapLabel="休眠断档" footerStart="24h RingStore" footerEnd="罪魁追踪" /></div>
      </GalleryRow>
      <GalleryRow label="AppIcon">
        <AppIcon fallback="runtime" />
        <AppIcon fallback="code" size="md" />
      </GalleryRow>
      <GalleryRow label="HeatCell">
        <HeatCell value={18.4} unit="%" />
        <HeatCell value={41.2} unit="%" />
        <HeatCell value={83.6} unit="%" />
        <HeatCell value={91.2} unit="%" />
        <HeatCell value={null} />
      </GalleryRow>
      <GalleryRow label="DeviceFace" align="start">
        <div style={{ width: 491, maxWidth: "100%" }}>
          <DeviceFace
            leds={LEDS}
            name="api-prod-02"
            lines={["Ubuntu 24.04 · 4C 8G", "Hetzner CX31 · 运行 41 天"]}
            bays={[{ label: "/", percent: 58 }, { label: "/data", percent: 34 }]}
          />
        </div>
      </GalleryRow>
      <GalleryRow label="MeterRow" align="start">
        <GalleryStack>
          <MeterRow label="CPU" pct={42} valueText="42%" tone="accent" />
          <MeterRow label="内存" pct={87} valueText="87%" />
          <MeterRow label="磁盘" pct={96} valueText="96%" />
        </GalleryStack>
      </GalleryRow>
      <GalleryRow label="StatusBadge">
        <StatusBadge tone="ok" label="运行中" tooltip="进程健康" />
        <StatusBadge tone="starting" label="启动中" />
        <StatusBadge tone="warn" label="需处理" />
        <StatusBadge tone="danger" label="失败" />
        <StatusBadge tone="drift" label="配置漂移" />
        <StatusBadge tone="info" label="信息" />
        <StatusBadge tone="neutral" label="未知" />
      </GalleryRow>
      <GalleryRow label="TagPill">
        <TagPill label="项目" />
        <TagPill label="生产" tone="warn" />
        <TagPill label="过期" tone="danger" />
        <TagPill label="已核验" tone="ok" />
        <TagPill label="远程" tone="accent" />
        <TagPill label="Docker" tone="teal" />
        <TagPill label="受管" tone="indigo" title="由 Berth 管理" />
        <TagPill label="归档" tone="muted" />
      </GalleryRow>
      <GalleryRow label="PathChip">
        <PathChip path="C:\workspace\berth\frontend\src\ui\readouts\Gallery.tsx" />
      </GalleryRow>
      <GalleryRow label="RelativeTime">
        <RelativeTime iso={iso} />
        <RelativeTime />
      </GalleryRow>
      <GalleryRow label="CopyPill">
        <CopyPill value="https://example.com/api" label="example.com/api" />
        <CopyPill value="BRTH-2846" tone="accent" />
        <CopyPill value="C:\workspace\berth" tone="ok" />
      </GalleryRow>
      <GalleryRow label="DistroBadge">
        <DistroBadge distroId="ubuntu" osText="Ubuntu 24.04" dotTone="ok" />
        <DistroBadge distroId="debian" osText="Debian 12" compact />
        <DistroBadge distroId="arch" osText="Arch Linux" />
        <DistroBadge distroId="rocky" osText="Rocky Linux 9" dotTone="warn" />
      </GalleryRow>
    </GallerySection>
  );
}
