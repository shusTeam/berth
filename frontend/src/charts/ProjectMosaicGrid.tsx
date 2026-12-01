import { FONT_WEIGHT, MOTION_MS } from "../ui/designTokens";
import { useMemo } from "react";
import type { EChartsCoreOption } from "echarts/core";
import type { ProjectSummary } from "../api/types";
import { formatBytes } from "../api/viewModels";
import { SurfacePanel } from "../ui/primitives";
import { SwiftChart, swiftTooltipStyle, useSwiftPalette } from "./SwiftChart";

export function FleetOverviewCharts({
  projects,
  onSelectProject,
  onFilterByChart,
}: {
  projects: ProjectSummary[];
  onSelectProject: (proj: ProjectSummary) => void;
  onFilterByChart?: (kind: "all" | "dirty") => void;
}) {
  const pal = useSwiftPalette();

  const { statusOption, barOption, topArtProjects } = useMemo(() => {
    let cleanCnt = 0;
    let dirtyCnt = 0;
    let unpushedCnt = 0;
    let nonGitCnt = 0;
    for (const p of projects) {
      if (!p.git.is_git_repo) nonGitCnt++;
      else if (p.git.dirty_count > 0) dirtyCnt++;
      else if (p.git.unpushed_count > 0) unpushedCnt++;
      else cleanCnt++;
    }

    const stOpt: EChartsCoreOption = {
      animationDuration: MOTION_MS.normal,
      tooltip: {
        ...swiftTooltipStyle(pal),
        trigger: "item",
      },
      legend: {
        orient: "vertical",
        right: 15,
        top: "middle",
        itemWidth: 9,
        itemHeight: 9,
        textStyle: { color: pal.textSec, fontSize: 12 },
      },
      series: [
        {
          type: "pie",
          radius: ["54%", "78%"],
          center: ["34%", "50%"],
          itemStyle: { borderRadius: 5, borderColor: pal.panel, borderWidth: 2 },
          label: {
            show: true,
            position: "center",
            formatter: `{total|${projects.length}}\n{sub|本机仓库}`,
            rich: {
              total: { color: pal.text, fontSize: 23, fontWeight: FONT_WEIGHT.strong, lineHeight: 27 },
              sub: { color: pal.muted, fontSize: 11, lineHeight: 15 },
            },
          },
          data: [
            { name: `工作区干净 (${cleanCnt})`, value: cleanCnt, itemStyle: { color: pal.green } },
            { name: `含未提交改动 (${dirtyCnt})`, value: dirtyCnt, itemStyle: { color: pal.orange } },
            { name: `含未推送提交 (${unpushedCnt})`, value: unpushedCnt, itemStyle: { color: pal.blue } },
            ...(nonGitCnt > 0 ? [{ name: `非 Git 目录 (${nonGitCnt})`, value: nonGitCnt, itemStyle: { color: pal.muted } }] : []),
          ],
        },
      ],
    };

    const withArt = [...projects]
      .filter((p) => p.artifact_bytes > 0)
      .sort((a, b) => b.artifact_bytes - a.artifact_bytes)
      .slice(0, 6);

    const bOpt: EChartsCoreOption = {
      animationDuration: MOTION_MS.normal,
      grid: { left: 105, right: 65, top: 9, bottom: 9 },
      tooltip: {
        ...swiftTooltipStyle(pal),
        trigger: "axis",
        axisPointer: { type: "shadow" },
        formatter: (params: Array<{ name: string; value: number }>) => {
          const item = params[0];
          return item ? `<strong>${item.name}</strong>：${formatBytes(item.value)}` : "";
        },
      },
      xAxis: {
        type: "value",
        show: false,
      },
      yAxis: {
        type: "category",
        inverse: true,
        data: withArt.map((p) => p.name),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: pal.text, fontSize: 12, fontWeight: FONT_WEIGHT.regular },
      },
      series: [
        {
          type: "bar",
          barWidth: 13,
          itemStyle: {
            color: pal.indigo,
            borderRadius: [0, 5, 5, 0],
          },
          label: {
            show: true,
            position: "right",
            formatter: (p: { value: number }) => formatBytes(p.value),
            color: pal.textSec,
            fontSize: 11,
          },
          data: withArt.map((p) => ({ name: p.name, value: p.artifact_bytes, projId: p.id })),
        },
      ],
    };

    return { statusOption: stOpt, barOption: bOpt, topArtProjects: withArt };
  }, [pal, projects]);

  return (
    <div className="split-grid-2">
      <SurfacePanel title="仓库状态">
        <SwiftChart
          option={statusOption}
          heightVar="var(--chart-h-sm)"
          ariaLabel="仓库状态环图"
          onClickItem={(p) => {
            if (!onFilterByChart) return;
            if (p.name?.includes("未提交") || p.name?.includes("未推送")) {
              onFilterByChart("dirty");
            } else {
              onFilterByChart("all");
            }
          }}
        />
      </SurfacePanel>
      <SurfacePanel title="构建产物体积">
        {topArtProjects.length === 0 ? (
          <div style={{ color: "var(--color-muted)", padding: "var(--space-6) 0" }}>
            当前扫描仓库均无大型构建产物残留。
          </div>
        ) : (
          <SwiftChart
            option={barOption}
            heightVar="var(--chart-h-sm)"
            ariaLabel="构建产物体积排行柱状图"
            onClickItem={(param) => {
              const hit = topArtProjects.find((p) => p.name === param.name);
              if (hit) onSelectProject(hit);
            }}
          />
        )}
      </SurfacePanel>
    </div>
  );
}
