import { FONT_WEIGHT, MOTION_MS } from "../ui/designTokens";
import { useMemo } from "react";
import type { EChartsCoreOption } from "echarts/core";
import type { DiskGauge, MediaFlowEdge, MemorySample } from "../api/types";
import { useI18n } from "../i18n";
import { useChartPreview } from "../ui/useChartPreview";
import { SwiftChart, swiftTooltipStyle, useSwiftPalette } from "./SwiftChart";

export function MediaFlowSankey({
  disks,
  flows,
  onSelectProblemFlow,
}: {
  disks: DiskGauge[];
  flows: MediaFlowEdge[];
  onSelectProblemFlow: (flow: MediaFlowEdge) => void;
}) {
  const { t, locale } = useI18n();
  const pal = useSwiftPalette();

  const { option, flowByName } = useMemo(() => {
    const normMount = (m: string) => m.replace(/[\\/]+$/, "").toUpperCase();
    const sorted = [...flows].sort((a, b) => {
      if (a.problem !== b.problem) return a.problem ? -1 : 1;
      if ((a.media === "hdd") !== (b.media === "hdd")) return a.media === "hdd" ? -1 : 1;
      return 0;
    });
    const visible = sorted.slice(0, 20);
    const bySource = new Map<string, MediaFlowEdge>();

    const diskLabels = new Map<string, string>();
    for (const d of disks) {
      const k = normMount(d.mount);
      diskLabels.set(k, t("common.chart.sankeyDiskFree", { mount: k, media: d.media.toUpperCase(), gb: d.free_gb.toFixed(0) }));
    }

    const nodeSet = new Map<string, Record<string, unknown>>();
    const links: Array<Record<string, unknown>> = [];

    for (const fl of visible) {
      const srcName = fl.source_label;
      bySource.set(srcName, fl);
      const dkKey = normMount(fl.target_disk);
      const dstName = diskLabels.get(dkKey) ?? `${dkKey || t("common.chart.diskFallback")} (${fl.media.toUpperCase()})`;

      nodeSet.set(srcName, {
        name: srcName,
        label: { position: "right", color: fl.problem ? pal.orange : pal.text, fontWeight: fl.problem ? FONT_WEIGHT.strong : FONT_WEIGHT.regular },
        itemStyle: {
          color: fl.problem ? pal.orange : fl.media === "ssd" ? pal.green : pal.muted,
          borderRadius: 3,
        },
      });
      if (!nodeSet.has(dstName)) {
        const isSSD = dstName.includes("SSD");
        nodeSet.set(dstName, {
          name: dstName,
          label: { position: "left", color: pal.text, fontWeight: FONT_WEIGHT.strong, fontSize: 12 },
          itemStyle: {
            color: isSSD ? pal.blue : pal.muted,
            borderRadius: 3,
          },
        });
      }
      links.push({
        source: srcName,
        target: dstName,
        value: fl.problem ? 3 : 1,
        realPath: fl.real_path,
        problem: fl.problem,
        lineStyle: {
          color: fl.problem ? pal.orange : "gradient",
          opacity: fl.problem ? 0.72 : 0.28,
        },
      });
    }

    const opt: EChartsCoreOption = {
      animationDuration: MOTION_MS.normal,
      tooltip: {
        ...swiftTooltipStyle(pal),
        trigger: "item",
        formatter: (params: { dataType?: string; data?: Record<string, unknown>; name?: string }) => {
          if (params.dataType === "edge" && params.data) {
            return `<div style="font-weight:${FONT_WEIGHT.strong}">${params.data.source} → ${params.data.target}</div>
              <div style="opacity:0.82;font-family:monospace;margin-top:3px">${params.data.realPath ?? ""}</div>`;
          }
          return `<strong>${params.name ?? ""}</strong>`;
        },
      },
      series: [
        {
          type: "sankey",
          left: 15,
          right: 25,
          top: 13,
          bottom: 13,
          nodeWidth: 11,
          nodeGap: 9,
          draggable: false,
          emphasis: { focus: "adjacency" },
          lineStyle: { curveness: 0.48 },
          label: {
            color: pal.text,
            fontSize: 11.5,
          },
          data: Array.from(nodeSet.values()),
          links,
        },
      ],
    };

    return { option: opt, flowByName: bySource };
  }, [disks, flows, pal, locale, t]);

  return (
    <SwiftChart
      option={option}
      heightVar="var(--chart-h-lg)"
      ariaLabel={t("common.chart.sankeyAria")}
      onClickItem={(p) => {
        const hit = p.name ? flowByName.get(p.name) : undefined;
        if (hit && hit.problem) onSelectProblemFlow(hit);
      }}
    />
  );
}

export function MemoryBreakdownBar({
  sample,
  platform = "windows",
}: {
  sample: MemorySample;
  platform?: "windows" | "darwin";
}) {
  const { t } = useI18n();
  const preview = useChartPreview();
  const isWindows = platform === "windows";
  const totalGB = Math.max(sample.total_gb, 0.1);
  const availGB = Math.min(totalGB, Math.max(0, sample.available_gb));
  const usedGB = Math.max(0, totalGB - availGB);
  const wslGB = isWindows ? Math.min(usedGB, Math.max(0, sample.vmmem_wsl_mb / 1024)) : 0;
  const hostGB = Math.max(0, usedGB - wslGB);

  const rawParts = [
    { id: "host", label: isWindows ? t("common.chart.memHostWindows") : t("common.chart.memHostOther"), gb: hostGB, category: "artifact" },
    ...(isWindows && wslGB > 0.05 ? [{ id: "wsl", label: t("common.chart.memWslVm"), gb: wslGB, category: "toolchain" }] : []),
    { id: "free", label: t("common.chart.memAvailable"), gb: availGB, category: "free" },
  ];

  let acc = 0;
  const parts = rawParts.map((p) => {
    const startPct = (acc / totalGB) * 100;
    const widthPct = (p.gb / totalGB) * 100;
    acc += p.gb;
    const centerPct = Math.min(92, Math.max(8, startPct + widthPct / 2));
    return { ...p, widthPct, centerPct };
  });

  const activePart = parts.find((p) => p.id === preview.active);

  return (
    <div className="volume-row">
      <div className="macos-storage-top">
        <div className="toolbar-row">
          <strong>{isWindows ? t("common.chart.memTitleWindows") : t("common.chart.memTitleOther")}</strong>
          {sample.verdict ? <span className="collection-note">{sample.verdict}</span> : null}
        </div>
        <span className="macos-storage-readout tabular-nums">
          {activePart ? (
            <span className="volume-hover-readout">
              <span className="legend-dot volume-segment" data-category={activePart.category} />
              <strong>{activePart.label}</strong>
              <span>· {activePart.gb.toFixed(1)} GB</span>
              <span className="collection-note">({((activePart.gb / totalGB) * 100).toFixed(0)}%)</span>
            </span>
          ) : (
            <span>
              {t("common.chart.memUsed")} {usedGB.toFixed(1)} GB · {t("common.chart.memAvailShort")}{" "}
              <strong>{availGB.toFixed(1)} GB</strong> / {totalGB.toFixed(1)} GB
            </span>
          )}
        </span>
      </div>

      <div className="volume-bar-stage">
        {activePart ? (
          <div
            className="volume-callout-anchor"
            style={{ transform: `translateX(${activePart.centerPct.toFixed(1)}%)` }}
            aria-hidden="true"
          >
            <div className="volume-callout tabular-nums">
              <span className="legend-dot volume-segment" data-category={activePart.category} />
              <strong>{activePart.label}</strong>
              <span>{activePart.gb.toFixed(1)} GB</span>
            </div>
          </div>
        ) : null}

        <div
          className="macos-storage-bar volume-bar"
          data-has-active={activePart ? "true" : undefined}
          role="img"
          aria-label={isWindows ? t("common.chart.memBarAriaWindows") : t("common.chart.memBarAriaOther")}
        >
          {parts.map((part) => (
            <span
              key={part.id}
              className="volume-segment"
              data-category={part.category}
              data-active={part.id === activePart?.id ? "true" : "false"}
              style={{ flexBasis: `${part.widthPct}%` }}
              {...preview.pointer(part.id)}
            />
          ))}
        </div>
      </div>

      <ul className="macos-storage-legend" data-has-active={activePart ? "true" : undefined}>
        {parts.map((part) => (
          <li
            key={part.id}
            className="legend-item"
            data-active={part.id === activePart?.id ? "true" : "false"}
            {...preview.pointer(part.id)}
          >
            <span className="legend-dot volume-segment" data-category={part.category} />
            <span>
              {part.label} <strong className="tabular-nums">{part.gb.toFixed(1)} GB</strong>
            </span>
          </li>
        ))}
        {sample.wsl_cache_gb ? (
          <li className="legend-item">
            <span className="collection-note">{t("common.chart.memWslCache", { gb: sample.wsl_cache_gb.toFixed(1) })}</span>
          </li>
        ) : null}
        {sample.containers && sample.containers.length > 0
          ? sample.containers.slice(0, 3).map((c) => (
              <li key={c.name} className="legend-item">
                <code className="inline-code-pill">
                  {c.name} {c.mem_mb.toFixed(0)} MB
                </code>
              </li>
            ))
          : null}
      </ul>
    </div>
  );
}
