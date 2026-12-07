import { ActionButton, IconButton, MorphIcon } from "../buttons";
import { DeviceFace, DistroBadge, PerfGraph, TagPill } from "../readouts";
import { GalleryRow, GallerySection } from "../../gallery/layout";
import {
  InspectorActions,
  InspectorBody,
  InspectorHeader,
  InspectorLinkRow,
  InspectorSection,
  KeyValueRow,
  LedList,
} from "./index";

const LEDS = [
  { tone: "ok" as const, label: "PWR" },
  { tone: "ok" as const, label: "NET" },
  { tone: "danger" as const, label: "ALM" },
];
const CPU_SERIES = [42, 45, 51, 48, 57, 61, 59, 66, 72, 69, 78, 83, 81, 88, 91, 91];
const MEM_SERIES = [61, 62, 64, 63, 66, 68, 67, 70, 72, 71, 74, 75, 76, 78, 78, 78];
const DISK_SERIES = [18, 21, 17, 25, 29, 24, 31, 27, 35, 22, 19, 26, 23, 28, 24, 23];
const NET_SERIES = [21, 24, 19, 28, 31, 27, 35, 32, 29, 36, 31, 34, 30, 33, 31, 31];

function HostInspectorExample({ width }: { width: 521 | 381 }) {
  const narrow = width === 381;
  return (
    <div className="ui-inspector-gallery-frame" style={{ width }}>
      <InspectorBody>
        <InspectorHeader
          title="api-prod-02"
          tag={<TagPill tone="warn" label="生产" />}
          subtitle={narrow ? undefined : "10 秒前更新"}
          actions={(
            <>
              {narrow ? null : <IconButton icon="external" label="在独立窗口打开" onClick={() => undefined} />}
              <IconButton icon="pane-expand" label="应用内全屏" onClick={() => undefined} />
              <IconButton icon="close" label="关闭面板" onClick={() => undefined} />
            </>
          )}
        />
        <DeviceFace
          leds={LEDS}
          name="Hetzner CX31"
          lines={["Ubuntu 24.04 · 4C 8G", narrow ? "运行 41 天" : "KVM 虚拟化 · 运行 41 天"]}
          bays={[{ label: "/", percent: 58 }, { label: "/data", percent: 34 }]}
        />
        <InspectorActions trailing={<IconButton icon="menu" label="更多操作" onClick={() => undefined} />}>
          <ActionButton variant="primary" icon="terminal" onClick={() => undefined}>连接</ActionButton>
          <ActionButton icon="folder" onClick={() => undefined}>文件</ActionButton>
          <ActionButton variant="ghost" icon="activity" onClick={() => undefined}>检测连通</ActionButton>
        </InspectorActions>
        <div className="ui-inspector-perf-grid">
          <PerfGraph title="CPU" value={91} unit="%" series={CPU_SERIES} tone="danger" threshold={90} footerStart="4 核 · 负载 3.71" footerEnd="60s" />
          <PerfGraph title="内存" value="6.2" unit="/8G" series={MEM_SERIES} footerStart="缓存 1.1G" footerEnd="交换 0" />
          <PerfGraph title="磁盘 I/O" value="4.1" unit="MB/s" series={DISK_SERIES} footerStart="读 0.9 · 写 3.2" footerEnd="MB/s" />
          <PerfGraph title="网络" value="1.2" unit="MB/s" series={NET_SERIES} footerStart="↓ 1.2M · ↑ 341K" footerEnd="eth0" />
        </div>
        <InspectorSection title="运行中" meta="10 秒前">
          <InspectorLinkRow label="容器" value={<><span className="ui-inspector-warn-text">1 重启中</span> · 共 7</>} onClick={() => undefined} />
          <InspectorLinkRow label="进程" value="node 占 CPU 83%" onClick={() => undefined} />
          <InspectorLinkRow label="站点与反代" value="3" onClick={() => undefined} />
          <LedList
            ariaLabel="监听端口"
            items={[
              { label: ":22", tone: "ok" },
              { label: ":80", tone: "ok" },
              { label: ":443", tone: "ok" },
              { label: ":3000", tone: "warn" },
              { label: ":5432", tone: "ok" },
              { label: ":6379", tone: "off" },
            ]}
          />
        </InspectorSection>
        <InspectorSection title="连接">
          <KeyValueRow label="地址" value="deploy@203.0.113.22:22" mono copyValue="deploy@203.0.113.22:22" />
          <KeyValueRow label="认证" icon={<MorphIcon name="key" />} value="私钥 · ~/.ssh/id_ed25519" />
          <KeyValueRow
            label="主机指纹"
            icon={<MorphIcon name="shield" />}
            value={(
              <>
                <span className="ui-inspector-ok-text">已核验</span>
                {" "}
                <span className="ui-inspector-mono-faint">SHA256:q3Vb…T8wE</span>
              </>
            )}
          />
          <KeyValueRow
            label="续费"
            value="2027-01-14 · 43 天后"
            end={<ActionButton variant="ghost" size="sm" onClick={() => undefined}>去续费</ActionButton>}
          />
        </InspectorSection>
      </InspectorBody>
    </div>
  );
}

export function InspectorGallery() {
  return (
    <GallerySection title="inspector" note="右侧面板内容排版：标题只出现一次，正文用 DeviceFace 呈现设备名；521 与 381 两档共享同一套 13px 网格。">
      <GalleryRow label="完整检查器" align="start">
        <div className="ui-inspector-gallery-pair">
          <HostInspectorExample width={521} />
          <HostInspectorExample width={381} />
        </div>
      </GalleryRow>
      <GalleryRow label="禁用说明" align="start">
        <div className="ui-inspector-gallery-frame" style={{ width: 381 }}>
          <InspectorBody>
            <InspectorHeader
              title="离线主机"
              subtitle="leading 示例"
              leading={<DistroBadge distroId="debian" osText="Debian 12" compact />}
            />
            <InspectorActions disabledReason="主机离线，连接与文件操作不可用。">
              <ActionButton variant="primary" icon="terminal" disabled onClick={() => undefined}>连接</ActionButton>
              <ActionButton icon="folder" disabled onClick={() => undefined}>文件</ActionButton>
            </InspectorActions>
          </InspectorBody>
        </div>
      </GalleryRow>
    </GallerySection>
  );
}
