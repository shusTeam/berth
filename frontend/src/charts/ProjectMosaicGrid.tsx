import { FONT_WEIGHT, MOTION_MS } from "../ui/designTokens";
import { useMemo } from "react";
import type { EChartsCoreOption } from "echarts/core";
import type { ProjectSummary } from "../api/types";
import { formatBytes } from "../api/viewModels";
import { useI18n } from "../i18n";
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
  const { t, locale } = useI18n();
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
            formatter: `{total|${projects.length}}\n{sub|${t("common.chart.fleetLocalRepos")}}`,
            rich: {
              total: { color: pal.text, fontSize: 23, fontWeight: FONT_WEIGHT.strong, lineHeight: 27 },
              sub: { color: pal.muted, fontSize: 11, lineHeight: 15 },
            },
          },
          data: [
            { name: t("common.chart.fleetClean", { count: cleanCnt }), value: cleanCnt, filterKind: "all", itemStyle: { color: pal.green } },
            { name: t("common.chart.fleetDirty", { count: dirtyCnt }), value: dirtyCnt, filterKind: "dirty", itemStyle: { color: pal.orange } },
            { name: t("common.chart.fleetUnpushed", { count: unpushedCnt }), value: unpushedCnt, filterKind: "dirty", itemStyle: { color: pal.blue } },
            ...(nonGitCnt > 0 ? [{ name: t("common.chart.fleetNonGit", { count: nonGitCnt }), value: nonGitCnt, filterKind: "all", itemStyle: { color: pal.muted } }] : []),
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
          return item ? `<strong>${item.name}</strong>${t("common.colon")}${formatBytes(item.value)}` : "";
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
  }, [pal, projects, locale, t]);

  return (
    <div className="split-grid-2">
      <SurfacePanel title={t("common.chart.fleetStatusTitle")}>
        <SwiftChart
          option={statusOption}
          heightVar="var(--chart-h-sm)"
          ariaLabel={t("common.chart.fleetStatusAria")}
          onClickItem={(p) => {
            if (!onFilterByChart) return;
            const kind = p.data?.filterKind;
            if (
              kind === "dirty" ||
              p.name?.includes(t("common.chart.fleetDirtyToken")) ||
              p.name?.includes(t("common.chart.fleetUnpushedToken"))
            ) {
              onFilterByChart("dirty");
            } else {
              onFilterByChart("all");
            }
          }}
        />
      </SurfacePanel>
      <SurfacePanel title={t("common.chart.fleetArtifactsTitle")}>
        {topArtProjects.length === 0 ? (
          <div style={{ color: "var(--color-muted)", padding: "var(--space-6) 0" }}>
            {t("common.chart.fleetArtifactsEmpty")}
          </div>
        ) : (
          <SwiftChart
            option={barOption}
            heightVar="var(--chart-h-sm)"
            ariaLabel={t("common.chart.fleetArtifactsAria")}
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
