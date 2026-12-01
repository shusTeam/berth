import { useEffect, useRef, useState } from "react";
import * as echarts from "echarts/core";
import type { EChartsCoreOption } from "echarts/core";
import {
  BarChart,
  GraphChart,
  LineChart,
  PieChart,
  SankeyChart,
  ScatterChart,
  TreemapChart,
} from "echarts/charts";
import {
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  ScatterChart,
  SankeyChart,
  TreemapChart,
  GraphChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  MarkLineComponent,
  CanvasRenderer,
]);

export interface SwiftPalette {
  dark: boolean;
  blue: string;
  green: string;
  orange: string;
  red: string;
  indigo: string;
  teal: string;
  text: string;
  textSec: string;
  muted: string;
  panel: string;
  sunken: string;
  border: string;
  grid: string;
  glass: string;
}

function readSwiftPalette(): SwiftPalette {
  if (typeof document === "undefined") {
    return {
      dark: false,
      blue: "#007aff",
      green: "#34c759",
      orange: "#ff9500",
      red: "#ff3b30",
      indigo: "#5856d6",
      teal: "#30b0c7",
      text: "#1d1d1f",
      textSec: "#515154",
      muted: "#86868b",
      panel: "#ffffff",
      sunken: "#e5e5ea",
      border: "rgba(0,0,0,0.08)",
      grid: "rgba(0,0,0,0.06)",
      glass: "rgba(255,255,255,0.9)",
    };
  }
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const pick = (k: string, fb: string) => css.getPropertyValue(k).trim() || fb;
  return {
    dark: root.getAttribute("data-theme") === "dark",
    blue: pick("--chart-blue", "#007aff"),
    green: pick("--chart-green", "#34c759"),
    orange: pick("--chart-orange", "#ff9500"),
    red: pick("--chart-red", "#ff3b30"),
    indigo: pick("--chart-indigo", "#5856d6"),
    teal: pick("--chart-teal", "#30b0c7"),
    text: pick("--color-text", "#1d1d1f"),
    textSec: pick("--color-text", "#515154"),
    muted: pick("--color-muted", "#86868b"),
    panel: pick("--color-panel", "#ffffff"),
    sunken: pick("--color-canvas", "#e5e5ea"),
    border: pick("--color-border", "rgba(0,0,0,0.08)"),
    grid: pick("--chart-grid", "rgba(0,0,0,0.06)"),
    glass: pick("--mat-glass", "rgba(255,255,255,0.88)"),
  };
}

export function useSwiftPalette(): SwiftPalette {
  const [pal, setPal] = useState<SwiftPalette>(() => readSwiftPalette());

  useEffect(() => {
    const sync = () => setPal(readSwiftPalette());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  return pal;
}

export function swiftTooltipStyle(pal: SwiftPalette) {
  return {
    backgroundColor: pal.glass,
    borderColor: pal.border,
    borderWidth: 1,
    padding: [9, 13],
    textStyle: {
      color: pal.text,
      fontSize: 12,
      fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif',
    },
    extraCssText: "backdrop-filter: blur(15px); border-radius: 9px; box-shadow: 0 9px 29px rgba(0,0,0,0.18);",
  };
}

export interface ChartClickParam {
  name?: string;
  data?: Record<string, unknown>;
}

export function SwiftChart({
  option,
  heightVar = "var(--chart-h-md)",
  ariaLabel,
  onClickItem,
}: {
  option: EChartsCoreOption;
  heightVar?: string;
  ariaLabel: string;
  onClickItem?: (p: ChartClickParam) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const clickRef = useRef(onClickItem);
  clickRef.current = onClickItem;

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const inst = echarts.init(el, undefined, { renderer: "canvas" });
    chartRef.current = inst;
    const handleClick = (params: { name?: string; data?: unknown }) => {
      clickRef.current?.({
        name: params.name,
        data: typeof params.data === "object" && params.data !== null ? (params.data as Record<string, unknown>) : undefined,
      });
    };
    inst.on("click", handleClick);
    const ro =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            if (el.clientWidth > 0 && el.clientHeight > 0) {
              inst.resize();
            }
          })
        : null;
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      inst.off("click", handleClick);
      inst.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    chartRef.current?.setOption(option, { notMerge: true, lazyUpdate: true });
  }, [option]);

  return (
    <div
      ref={boxRef}
      className="echart-box"
      role="img"
      aria-label={ariaLabel}
      style={{ height: heightVar }}
    />
  );
}
