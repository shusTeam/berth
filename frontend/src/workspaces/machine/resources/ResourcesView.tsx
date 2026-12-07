import { useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { MonitorHistoryWindow, MonitorView } from "../../../api/types";
import { formatShortRate } from "../../../api/viewModels";
import { useMachine } from "../../../state/machine";
import { PerfGraph, Readout, buildPerfSegments } from "../../../ui/readouts";
import { ActionButton, Pressable } from "../../../ui/buttons";
import { SegmentedPicker } from "../../../ui/form";
import { FeedbackBanner } from "../../../ui/overlays";
import { PluginHint } from "../../../features/plugins/PluginHint";
import { TaskManager } from "./TaskManager";
import { useI18n } from "../../../i18n";
import {
  buildLocalMetricGraphData,
  useLocalHistory,
  type LocalMetricGraphData,
  type LocalResourceKey,
} from "./useLocalHistory";

function pctTone(value: number | null): "ok" | "warn" | "danger" | "muted" {
  if (value == null || !Number.isFinite(value)) return "muted";
  if (value >= 90) return "danger";
  if (value >= 80) return "warn";
  return "ok";
}

function resourceValue(
  monitor: MonitorView | null,
  key: LocalResourceKey,
  t: ReturnType<typeof useI18n>["t"],
): { value: number | null; unit?: string; detail: string } {
  if (!monitor) return { value: null, detail: t("runtime.v2.resources.waitingSample") };
  if (key === "cpu") {
    return {
      value: monitor.cpu_pct,
      unit: "%",
      detail: monitor.cpu_temp_c != null ? t("runtime.v2.resources.cpuTemp", { temp: Math.round(monitor.cpu_temp_c) }) : t("runtime.v2.resources.utilization"),
    };
  }
  if (key === "memory") return { value: monitor.mem_pct, unit: "%", detail: t("common.host.ring.mem") };
  if (key === "disk") {
    const total = monitor.disk_read_bps + monitor.disk_write_bps;
    return { value: total / 1024 / 1024, unit: "MB/s", detail: t("runtime.v2.resources.diskThroughput", { read: formatShortRate(monitor.disk_read_bps), write: formatShortRate(monitor.disk_write_bps) }) };
  }
  if (key === "network") {
    const total = monitor.net_rx_bps + monitor.net_tx_bps;
    return { value: total / 1024 / 1024, unit: "MB/s", detail: t("runtime.v2.resources.netThroughput", { rx: formatShortRate(monitor.net_rx_bps), tx: formatShortRate(monitor.net_tx_bps) }) };
  }
  return { value: monitor.gpu_pct, unit: "%", detail: monitor.gpu_name || "GPU" };
}

function labelFor(key: LocalResourceKey, t: ReturnType<typeof useI18n>["t"]): string {
  return key === "cpu" ? "CPU" : key === "memory" ? t("runtime.common.memory") : key === "disk" ? t("runtime.tasks.diskShort") : key === "network" ? t("runtime.tasks.netShort") : "GPU";
}

function rateMeterPct(graph: LocalMetricGraphData): number | null {
  for (let i = graph.points.length - 1; i >= 0; i -= 1) {
    const val = graph.points[i].value;
    if (val != null && Number.isFinite(val)) {
      return (val / Math.max(1, graph.maxValue)) * 100;
    }
  }
  return null;
}

function Sparkline({ graph, tone }: { graph: LocalMetricGraphData; tone: "ok" | "warn" | "danger" | "muted" }) {
  const { segments } = useMemo(
    () => buildPerfSegments(graph.points, graph.fromTs, graph.toTs, graph.maxValue),
    [graph.points, graph.fromTs, graph.toTs, graph.maxValue],
  );
  return (
    <svg className="mc-mini-spark" data-tone={tone} viewBox="0 0 300 51" preserveAspectRatio="none" aria-hidden="true">
      {segments.map((seg, idx) => (
        <polyline key={idx} points={seg.pointsAttr} />
      ))}
    </svg>
  );
}

/** 资源页上半部分采用任务管理器「性能」心智：RingStore 时序 + 左侧小格选择，右侧大图与罪魁轨。 */
export function ResourcesView() {
  const { t, locale } = useI18n();
  const machineStore = useMachine();
  const monitor = machineStore.monitor;
  const [selected, setSelected] = useState<LocalResourceKey>("cpu");
  const [timeWindow, setTimeWindow] = useState<MonitorHistoryWindow>("10m");
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const { view: historyView, series: localSeries } = useLocalHistory(timeWindow, monitor?.sampled_at);

  const keys = useMemo<LocalResourceKey[]>(() => {
    const list: LocalResourceKey[] = ["cpu", "memory", "disk", "network"];
    if (monitor?.gpu_name || monitor?.gpu_pct != null) list.push("gpu");
    return list;
  }, [monitor?.gpu_name, monitor?.gpu_pct]);

  useEffect(() => {
    if (!keys.includes(selected)) setSelected("cpu");
  }, [keys, selected]);

  const graphs = useMemo(() => {
    const out = {} as Record<LocalResourceKey, LocalMetricGraphData>;
    for (const key of keys) {
      out[key] = buildLocalMetricGraphData(localSeries, historyView, key, monitor);
    }
    return out;
  }, [keys, localSeries, historyView, monitor]);

  const current = resourceValue(monitor, selected, t);
  const currentGraph = graphs[selected] ?? buildLocalMetricGraphData(localSeries, historyView, selected, monitor);
  const graphValue =
    current.value == null
      ? null
      : selected === "disk" || selected === "network"
        ? current.value >= 10 ? current.value.toFixed(0) : current.value.toFixed(1)
        : Math.round(current.value);

  const currentTone = pctTone(
    selected === "disk" || selected === "network" ? rateMeterPct(currentGraph) : current.value,
  );

  return (
    <div className="mc-resources-page">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <div className="mc-resource-head">
        <h1>{t("runtime.v2.resources.heading")}</h1>
        <div className="mc-resource-head-actions">
          <SegmentedPicker<MonitorHistoryWindow>
            ariaLabel={t("runtime.v2.resources.windowAria")}
            size="sm"
            value={timeWindow}
            onChange={setTimeWindow}
            options={[
              { value: "10m", label: "10m" },
              { value: "1h", label: "1h" },
              { value: "24h", label: "24h" },
            ]}
          />
          <ActionButton
            size="sm"
            variant="ghost"
            icon="external"
            onClick={() =>
              void berthApi
                .openToolWindow("task-manager", "/?view=task-manager", t("common.win.taskManager"), 681, 581, true)
                .catch((err) => setLocalError(classifyError(err as Error)))
            }
          >
            {t("common.win.taskManager")}
          </ActionButton>
        </div>
      </div>
      <section className="mc-perf-layout" aria-label={t("runtime.v2.resources.heading")}>
        <div className="mc-perf-picker" role="listbox" aria-label={t("runtime.v2.resources.metricsAria")}>
          {keys.map((key) => {
            const item = resourceValue(monitor, key, t);
            const tileGraph = graphs[key];
            const meter =
              key === "disk" || key === "network"
                ? rateMeterPct(tileGraph)
                : item.value;
            return (
              <Pressable
                key={key}
                role="option"
                aria-selected={selected === key}
                className="mc-perf-tile"
                data-active={selected === key ? "true" : undefined}
                onClick={() => setSelected(key)}
              >
                <span className="mc-perf-tile-title">{labelFor(key, t)}</span>
                <Readout
                  value={
                    item.value == null
                      ? null
                      : key === "disk" || key === "network"
                        ? item.value >= 10 ? item.value.toFixed(0) : item.value.toFixed(1)
                        : Math.round(item.value)
                  }
                  unit={item.unit}
                />
                <Sparkline graph={tileGraph} tone={pctTone(meter)} />
                <span className="mc-perf-tile-detail">{item.detail}</span>
              </Pressable>
            );
          })}
        </div>
        <div className="mc-perf-detail">
          <PerfGraph
            title={`${labelFor(selected, t)} ${selected === "disk" ? t("runtime.v2.resources.activity") : selected === "network" ? t("runtime.v2.resources.throughput") : t("runtime.v2.resources.utilization")}`}
            value={graphValue}
            unit={current.unit}
            points={currentGraph.points}
            fromTs={currentGraph.fromTs}
            toTs={currentGraph.toTs}
            maxValue={currentGraph.maxValue}
            gapLabel={currentGraph.gapLabel}
            culprits={currentGraph.culprits}
            threshold={selected === "cpu" || selected === "memory" ? 90 : undefined}
            tone={currentTone}
            footerStart={current.detail}
            footerEnd={monitor?.sampled_at ? t("runtime.v2.resources.sampledAt", { time: new Date(monitor.sampled_at).toLocaleTimeString(locale, { hour12: false }) }) : t("runtime.common.unknown")}
          />
          <PluginHint pluginId="hardware-mon" feature={t("runtime.v2.resources.hwMonFeature")} className="mc-plugin-hint mc-perf-plugin" />
        </div>
      </section>
      <TaskManager embedded />
    </div>
  );
}
