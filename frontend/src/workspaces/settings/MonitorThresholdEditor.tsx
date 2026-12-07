import type { MonitorThresholds } from "../../api/types";
import { useI18n } from "../../i18n";
import { Slider } from "../../ui/form";

export const DEFAULT_THRESHOLDS: MonitorThresholds = {
  cpu_warn_pct: 85,
  cpu_danger_pct: 95,
  mem_warn_pct: 85,
  mem_danger_pct: 93,
  temp_warn_c: 80,
  temp_danger_c: 90,
  gpu_warn_pct: 95,
  battery_warn_pct: 20,
  battery_danger_pct: 10,
  self_cpu_max_pct: 3,
};

export function hasEditableThresholds(metric: string): boolean {
  return metric === "cpu" || metric === "memory" || metric === "sensors" || metric === "gpu" || metric === "battery";
}

export function resetMetricThresholdsMap(thresholds: MonitorThresholds, metric: string): MonitorThresholds {
  const next = { ...thresholds };
  if (metric === "cpu") {
    next.cpu_warn_pct = DEFAULT_THRESHOLDS.cpu_warn_pct;
    next.cpu_danger_pct = DEFAULT_THRESHOLDS.cpu_danger_pct;
  } else if (metric === "memory") {
    next.mem_warn_pct = DEFAULT_THRESHOLDS.mem_warn_pct;
    next.mem_danger_pct = DEFAULT_THRESHOLDS.mem_danger_pct;
  } else if (metric === "sensors") {
    next.temp_warn_c = DEFAULT_THRESHOLDS.temp_warn_c;
    next.temp_danger_c = DEFAULT_THRESHOLDS.temp_danger_c;
  } else if (metric === "gpu") {
    next.gpu_warn_pct = DEFAULT_THRESHOLDS.gpu_warn_pct;
  } else if (metric === "battery") {
    next.battery_warn_pct = DEFAULT_THRESHOLDS.battery_warn_pct;
    next.battery_danger_pct = DEFAULT_THRESHOLDS.battery_danger_pct;
  }
  return next;
}

/** 指标阈值滑动条编辑器（CPU/内存/温度/GPU/电池）。 */
export function MonitorThresholdEditor({
  metric,
  thresholds,
  onChange,
}: {
  metric: string;
  thresholds: MonitorThresholds;
  onChange: (next: MonitorThresholds) => void;
}) {
  const { t } = useI18n();
  if (!hasEditableThresholds(metric)) return null;

  return (
    <div className="set-threshold-grid">
      {metric === "cpu" ? (
        <>
          <div className="set-threshold-row">
            <span className="set-threshold-label">{t("settings.v2.monitor.cpuWarn")}</span>
            <Slider
              label={t("settings.v2.monitor.cpuWarn")}
              min={40}
              max={95}
              step={1}
              unit="%"
              value={thresholds.cpu_warn_pct}
              onCommit={(val) =>
                onChange({
                  ...thresholds,
                  cpu_warn_pct: val,
                  cpu_danger_pct: Math.max(thresholds.cpu_danger_pct, val),
                })
              }
            />
          </div>
          <div className="set-threshold-row">
            <span className="set-threshold-label">{t("settings.v2.monitor.cpuDanger")}</span>
            <Slider
              label={t("settings.v2.monitor.cpuDanger")}
              min={50}
              max={100}
              step={1}
              unit="%"
              value={thresholds.cpu_danger_pct}
              onCommit={(val) =>
                onChange({
                  ...thresholds,
                  cpu_danger_pct: val,
                  cpu_warn_pct: Math.min(thresholds.cpu_warn_pct, val),
                })
              }
            />
          </div>
        </>
      ) : null}

      {metric === "memory" ? (
        <>
          <div className="set-threshold-row">
            <span className="set-threshold-label">{t("settings.v2.monitor.memWarn")}</span>
            <Slider
              label={t("settings.v2.monitor.memWarn")}
              min={40}
              max={95}
              step={1}
              unit="%"
              value={thresholds.mem_warn_pct}
              onCommit={(val) =>
                onChange({
                  ...thresholds,
                  mem_warn_pct: val,
                  mem_danger_pct: Math.max(thresholds.mem_danger_pct, val),
                })
              }
            />
          </div>
          <div className="set-threshold-row">
            <span className="set-threshold-label">{t("settings.v2.monitor.memDanger")}</span>
            <Slider
              label={t("settings.v2.monitor.memDanger")}
              min={50}
              max={100}
              step={1}
              unit="%"
              value={thresholds.mem_danger_pct}
              onCommit={(val) =>
                onChange({
                  ...thresholds,
                  mem_danger_pct: val,
                  mem_warn_pct: Math.min(thresholds.mem_warn_pct, val),
                })
              }
            />
          </div>
        </>
      ) : null}

      {metric === "sensors" ? (
        <>
          <div className="set-threshold-row">
            <span className="set-threshold-label">{t("settings.v2.monitor.tempWarn")}</span>
            <Slider
              label={t("settings.v2.monitor.tempWarn")}
              min={50}
              max={95}
              step={1}
              unit="°C"
              value={thresholds.temp_warn_c}
              onCommit={(val) =>
                onChange({
                  ...thresholds,
                  temp_warn_c: val,
                  temp_danger_c: Math.max(thresholds.temp_danger_c, val),
                })
              }
            />
          </div>
          <div className="set-threshold-row">
            <span className="set-threshold-label">{t("settings.v2.monitor.tempDanger")}</span>
            <Slider
              label={t("settings.v2.monitor.tempDanger")}
              min={60}
              max={105}
              step={1}
              unit="°C"
              value={thresholds.temp_danger_c}
              onCommit={(val) =>
                onChange({
                  ...thresholds,
                  temp_danger_c: val,
                  temp_warn_c: Math.min(thresholds.temp_warn_c, val),
                })
              }
            />
          </div>
        </>
      ) : null}

      {metric === "gpu" ? (
        <div className="set-threshold-row">
          <span className="set-threshold-label">{t("settings.v2.monitor.gpuWarn")}</span>
          <Slider
            label={t("settings.v2.monitor.gpuWarn")}
            min={50}
            max={100}
            step={1}
            unit="%"
            value={thresholds.gpu_warn_pct}
            onCommit={(val) =>
              onChange({
                ...thresholds,
                gpu_warn_pct: val,
              })
            }
          />
        </div>
      ) : null}

      {metric === "battery" ? (
        <>
          <div className="set-threshold-row">
            <span className="set-threshold-label">{t("settings.v2.monitor.batteryWarn")}</span>
            <Slider
              label={t("settings.v2.monitor.batteryWarn")}
              min={10}
              max={50}
              step={1}
              unit="%"
              value={thresholds.battery_warn_pct}
              onCommit={(val) =>
                onChange({
                  ...thresholds,
                  battery_warn_pct: val,
                  battery_danger_pct: Math.min(thresholds.battery_danger_pct, val),
                })
              }
            />
          </div>
          <div className="set-threshold-row">
            <span className="set-threshold-label">{t("settings.v2.monitor.batteryDanger")}</span>
            <Slider
              label={t("settings.v2.monitor.batteryDanger")}
              min={5}
              max={30}
              step={1}
              unit="%"
              value={thresholds.battery_danger_pct}
              onCommit={(val) =>
                onChange({
                  ...thresholds,
                  battery_danger_pct: val,
                  battery_warn_pct: Math.max(thresholds.battery_warn_pct, val),
                })
              }
            />
          </div>
        </>
      ) : null}
    </div>
  );
}
