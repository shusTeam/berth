import { FONT_WEIGHT, MOTION_MS } from "../ui/designTokens";
import { useMemo } from "react";
import type { EChartsCoreOption } from "echarts/core";
import { formatBytes, type TreemapNode } from "../api/viewModels";
import { SwiftChart, swiftTooltipStyle, useSwiftPalette } from "./SwiftChart";

export function StorageTreemap({
  nodes,
  selectedIds,
  onLocateNode,
}: {
  nodes: TreemapNode[];
  selectedIds: Set<string>;
  onLocateNode: (node: TreemapNode) => void;
}) {
  const pal = useSwiftPalette();

  const { option, byId } = useMemo(() => {
    const map = new Map<string, TreemapNode>();
    for (const n of nodes) map.set(n.id, n);

    const catColor: Record<TreemapNode["category"], string> = {
      "tool-cache": pal.teal,
      artifact: pal.indigo,
      "docker-image": pal.blue,
      "docker-build-cache": pal.orange,
    };

    const treeData = nodes.map((n) => {
      const selected = selectedIds.has(n.id);
      const baseColor = n.locked ? pal.muted : catColor[n.category];
      return {
        name: n.label,
        value: Math.max(1, n.bytes),
        nodeId: n.id,
        bytes: n.bytes,
        reclaim: n.estimatedReclaimBytes,
        sublabel: n.sublabel,
        locked: n.locked,
        lockReason: n.lockReason ?? "",
        selected,
        itemStyle: {
          color: baseColor,
          colorAlpha: n.locked ? 0.38 : selected ? 0.96 : 0.78,
          borderColor: selected ? pal.text : pal.panel,
          borderWidth: selected ? 3 : 2,
          borderRadius: 7,
        },
      };
    });

    const opt: EChartsCoreOption = {
      animationDuration: MOTION_MS.normal,
      tooltip: {
        ...swiftTooltipStyle(pal),
        formatter: (params: { data?: Record<string, unknown> }) => {
          const d = params.data ?? {};
          if (!d.nodeId) return "";
          const lockLine = d.locked
            ? `<div style="color:${pal.orange};margin-top:3px">保护锁定：${d.lockReason}</div>`
            : `<div style="color:${pal.green};margin-top:3px">${d.selected ? "已列入清理清单" : "点击定位清单"}</div>`;
          return `<div style="font-weight:${FONT_WEIGHT.strong};margin-bottom:3px">${d.name}</div>
            <div style="opacity:0.82">${d.sublabel}</div>
            <div style="margin-top:3px">逻辑体积：<strong>${formatBytes(Number(d.bytes ?? 0))}</strong> · 预计释放：<strong>${typeof d.reclaim === "number" ? formatBytes(d.reclaim) : "未知"}</strong></div>
            ${lockLine}`;
        },
      },
      series: [
        {
          type: "treemap",
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          roam: false,
          nodeClick: false,
          visibleMin: 2400,
          childrenVisibleMin: 2400,
          breadcrumb: { show: false },
          levels: [
            {
              itemStyle: {
                borderColor: pal.panel,
                borderWidth: 2,
                gapWidth: 3,
              },
            },
          ],
          itemStyle: {
            borderColor: pal.panel,
            gapWidth: 3,
            borderRadius: 7,
          },
          label: {
            show: true,
            position: "insideTopLeft",
            padding: [9, 11],
            formatter: (params: { data?: Record<string, unknown>; treeAncestors?: unknown[] }) => {
              const d = params.data ?? {};
              const bytes = Number(d.bytes ?? 0);
              if (bytes < 350 * 1024 * 1024) {
                return "";
              }
              const prefix = d.locked ? "受保护 · " : d.selected ? "已选 · " : "";
              return `{title|${prefix}${d.name ?? ""}}\n{size|${formatBytes(bytes)}}`;
            },
            rich: {
              title: {
                color: "#ffffff",
                fontSize: 12,
                fontWeight: FONT_WEIGHT.strong,
                lineHeight: 17,
              },
              size: {
                color: "rgba(255,255,255,0.88)",
                fontSize: 11,
                fontFamily: '"SF Mono", Consolas, monospace',
                lineHeight: 16,
              },
            },
          },
          data: treeData,
        },
      ],
    };

    return { option: opt, byId: map };
  }, [nodes, pal, selectedIds]);

  return (
    <SwiftChart
      option={option}
      heightVar="var(--chart-h-lg)"
      ariaLabel="可回收空间分布矩形树图"
      onClickItem={(p) => {
        const id = String(p.data?.nodeId ?? "");
        const hit = byId.get(id);
        if (hit) onLocateNode(hit);
      }}
    />
  );
}
