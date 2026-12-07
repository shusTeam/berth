import { useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { Appearance, MonitorThresholds, MonitorView, StatusLayoutConfig, StripStatus } from "../../api/types";
import { buildMonitorReadoutCards, MONITOR_METRIC_META } from "../../api/viewModels";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useMachine } from "../../state/machine";
import { useSettingsStore } from "../../state/settings";
import { ActionButton, MorphIcon } from "../../ui/buttons";
import { EdgeView } from "../../ui/data";
import { SegmentedPicker, SettingRow, SortableChipGrid, Switch } from "../../ui/form";
import { FeedbackBanner, SkeletonPanel, Tooltip } from "../../ui/overlays";
import { PluginHint } from "../../features/plugins/PluginHint";
import {
  DEFAULT_THRESHOLDS,
  hasEditableThresholds,
  MonitorThresholdEditor,
  resetMetricThresholdsMap,
} from "./MonitorThresholdEditor";
import { SettingsGroup } from "./SettingsGroup";

type TranslateFn = ReturnType<typeof useI18n>["t"];

function MetricGlyph({ metric }: { metric: string }) {
  return (
    <svg className="set-metric-glyph" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {metric === "cpu" ? <><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.2" /><path d="M6 0.8v1.4M6 9.8v1.4M0.8 6h1.4M9.8 6h1.4" /></> : null}
      {metric === "gpu" ? <><rect x="1.2" y="2.6" width="9.6" height="6.8" rx="1.2" /><circle cx="4.6" cy="6" r="1.6" /><path d="M7.8 4.8h1.8M7.8 7.2h1.8" /></> : null}
      {metric === "memory" ? <><rect x="1.2" y="3.3" width="9.6" height="5.4" rx="1" /><path d="M4.4 3.3v5.4M7.6 3.3v5.4" /></> : null}
      {metric === "sensors" ? <><path d="M6 1.6v5.8" /><circle cx="6" cy="8.9" r="1.9" /></> : null}
      {metric === "fan" ? <><circle cx="6" cy="6" r="1.1" /><path d="M6 4.7L7.6 1.8M7.3 6L10.2 7.6M6 7.3L4.4 10.2M4.7 6L1.8 4.4" /></> : null}
      {metric === "network" ? <path d="M4 2.2v7.6M2.2 7.8L4 9.8l1.8-2M8 9.8V2.2M6.2 4.2L8 2.2l1.8 2" /> : null}
      {metric === "disk" ? <><rect x="2" y="2.2" width="8" height="7.6" rx="1.2" /><path d="M2 5.2h8" /></> : null}
      {metric === "ssd" ? <><rect x="1.2" y="2.8" width="9.6" height="6.4" rx="1.2" /><path d="M3 6h2.8" /><circle cx="8.6" cy="6" r="0.8" fill="currentColor" /></> : null}
      {metric === "battery" ? <><rect x="1.2" y="3.4" width="8.6" height="5.2" rx="1" /><path d="M10.8 4.9v2.2M3.2 5v2" /></> : null}
      {metric === "services" ? <path d="M1.6 4.3L6 2l4.4 2.3L6 6.6zM1.6 7.6L6 9.9l4.4-2.3" /> : null}
      {metric === "wild" ? <><circle cx="6" cy="6" r="4.5" /><path d="M6 3.6v2.8M6 8.5h.01" /></> : null}
      {metric === "task" ? <><circle cx="6" cy="6" r="4.4" /><path d="M6 3.6V6l1.8 1.2" /></> : null}
      {metric === "agent" ? <path d="M2 2.2h8v5.6H6.2L3.6 10l.6-2.2H2z" /> : null}
    </svg>
  );
}

const DEFAULT_ROWS: [string[], string[]] = [
  ["cpu", "gpu", "network", "disk", "fan", "services", "task"],
  ["memory", "sensors", "ssd", "battery", "wild", "agent"],
];
const DEFAULT_DARWIN_ORDER = ["cpu", "gpu", "memory", "ssd", "sensors", "fan", "network", "battery", "disk", "services", "wild", "task", "agent"];
const ALL_METRICS = Object.keys(MONITOR_METRIC_META);
const DEFAULT_ENABLED = ["cpu", "memory", "network", "gpu", "sensors"];
const DEFAULT_DARWIN_ENABLED = ["cpu", "gpu", "memory", "ssd", "sensors", "fan", "network"];

function metricLabel(metric: string, translate: TranslateFn): string {
  switch (metric) {
    case "cpu": return translate("settings.monitor.metric.cpu");
    case "gpu": return translate("settings.monitor.metric.gpu");
    case "memory": return translate("settings.monitor.metric.memory");
    case "sensors": return translate("settings.monitor.metric.sensors");
    case "fan": return translate("settings.monitor.metric.fan");
    case "network": return translate("settings.monitor.metric.network");
    case "disk": return translate("settings.monitor.metric.disk");
    case "ssd": return translate("settings.monitor.metric.ssd");
    case "battery": return translate("settings.v2.monitor.metric.battery");
    case "services": return translate("settings.monitor.metric.services");
    case "wild": return translate("settings.monitor.metric.wild");
    case "task": return translate("settings.monitor.metric.task");
    case "agent": return translate("settings.monitor.metric.agent");
    default: return MONITOR_METRIC_META[metric]?.label ?? metric;
  }
}

function metricUnavailableHint(metric: string, monitor: MonitorView | null, translate: TranslateFn): string | undefined {
  if (!monitor) return undefined;
  switch (metric) {
    case "gpu":
      return monitor.gpu_pct == null ? translate("settings.v2.monitor.unavailGpu") : undefined;
    case "sensors":
      return monitor.cpu_temp_c == null && monitor.gpu_temp_c == null
        ? translate("settings.v2.monitor.unavailSensors")
        : undefined;
    case "fan":
      return monitor.fan_rpm == null ? translate("settings.v2.monitor.unavailFan") : undefined;
    case "ssd":
      return monitor.ssd_free_gb == null ? translate("settings.v2.monitor.unavailSsd") : undefined;
    case "battery":
      return monitor.battery_pct == null ? translate("settings.v2.monitor.unavailBattery") : undefined;
    default:
      return undefined;
  }
}

export function normalizeRows(rows: string[][]): [string[], string[]] {
  const seen = new Set<string>();
  const out: [string[], string[]] = [[], []];
  for (const row of [0, 1] as const) {
    for (const metric of rows[row] ?? []) {
      if (MONITOR_METRIC_META[metric] && !seen.has(metric)) {
        seen.add(metric);
        out[row].push(metric);
      }
    }
  }
  for (const row of [0, 1] as const) {
    for (const metric of DEFAULT_ROWS[row]) {
      if (!seen.has(metric)) {
        seen.add(metric);
        out[row].push(metric);
      }
    }
  }
  return out;
}

export function moveMetric(rows: string[][], metric: string, row: 0 | 1, index: number): [string[], string[]] {
  const next = normalizeRows(rows).map((items) => items.filter((item) => item !== metric)) as [string[], string[]];
  next[row].splice(Math.max(0, Math.min(index, next[row].length)), 0, metric);
  return next;
}

export function StatusbarSettingsView({
  layout,
  appearance,
  onLayoutChange,
  onAppearanceChange,
}: {
  layout: StatusLayoutConfig | null;
  appearance: Appearance;
  onLayoutChange: (patch: Partial<StatusLayoutConfig>) => Promise<void>;
  onAppearanceChange: (patch: Partial<Appearance>) => void;
}) {
  const { t } = useI18n();
  const machineStore = useMachine();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const [targetSurface, setTargetSurface] = useState<"bar" | "float">("bar");
  const [selectedMetric, setSelectedMetric] = useState<string | null>(null);
  const [stripStatus, setStripStatus] = useState<StripStatus | null>(null);
  const [stripStatusError, setStripStatusError] = useState<StructuredUIError | null>(null);
  const [thresholds, setThresholds] = useState<MonitorThresholds>(DEFAULT_THRESHOLDS);
  const [saveError, setSaveError] = useState<StructuredUIError | null>(null);
  const lastSave = useRef(0);

  const saveThresholds = (next: MonitorThresholds, toast = t("settings.v2.monitor.toastThresholdsSaved")) => {
    setThresholds(next);
    void berthApi
      .saveMonitorThresholds(next)
      .then((saved) => {
        setThresholds(saved);
        setSaveError(null);
        feedbackStore.showToast(toast);
      })
      .catch((error: Error) => {
        setSaveError(classifyError(error));
      });
  };

  const saveLayout = (patch: Partial<StatusLayoutConfig>) => {
    const attempt = ++lastSave.current;
    void onLayoutChange(patch)
      .then(() => {
        if (attempt !== lastSave.current) return;
        setSaveError(null);
        feedbackStore.showToast(t("settings.monitor.saved"));
      })
      .catch((error: Error) => {
        if (attempt === lastSave.current) setSaveError(classifyError(error));
      });
  };

  useEffect(() => {
    void berthApi
      .getStripStatus()
      .then((status) => {
        setStripStatus(status);
        setStripStatusError(null);
      })
      .catch((err: Error) => setStripStatusError(classifyError(err)));
    void berthApi
      .getMonitorThresholds()
      .then((loaded) => {
        if (loaded && typeof loaded.cpu_warn_pct === "number") {
          setThresholds({ ...DEFAULT_THRESHOLDS, ...loaded });
        }
      })
      .catch(() => undefined);
  }, []);

  const readouts = useMemo(() => buildMonitorReadoutCards(machineStore.monitor), [machineStore.monitor]);

  if (!layout) {
    return <SkeletonPanel rows={4} error={feedbackStore.readErrors.statusLayout} onRetry={() => void settingsStore.refreshSync(true)} />;
  }

  const isMac = machineStore.platform === "darwin";
  const activeRows = normalizeRows(targetSurface === "bar" ? layout.rows : layout.float_rows);
  const activeEnabled = targetSurface === "bar" ? layout.enabled_metrics : layout.float_enabled_metrics;
  const chipItems = ALL_METRICS.map((key) => {
    const meta = MONITOR_METRIC_META[key];
    const card = readouts.find((item) => item.key === key);
    return {
      key,
      label: metricLabel(key, t),
      valuePreview: card?.stripValue ?? "--",
      icon: <MetricGlyph metric={key} />,
      badge: !isMac && meta.pairRows ? t("settings.monitor.pairRows") : undefined,
      group: meta.group,
      unavailableHint: isMac ? metricUnavailableHint(key, machineStore.monitor, t) : undefined,
    };
  });
  const whereValue: "bar" | "float" | "off" = appearance.taskbar ? "bar" : appearance.status_bar ? "float" : "off";
  const positionProblem = appearance.taskbar && !isMac && stripStatusError
    ? t("settings.monitor.stripStatusErr", { message: stripStatusError.message })
    : stripStatus && !stripStatus.taskbar_attached && appearance.taskbar && !isMac
      ? t("settings.monitor.taskbarUnavailable", { reason: stripStatus.reason ?? t("settings.monitor.fallbackToFloat") })
      : undefined;

  return (
    <EdgeView>
      <div className="set-page">
        {saveError ? <FeedbackBanner error={saveError} onDismiss={() => setSaveError(null)} /> : null}
        <SettingsGroup
          title={t("settings.monitor.layoutTitle")}
          actions={
            !isMac ? (
              <SegmentedPicker
                ariaLabel={t("settings.monitor.targetAria")}
                value={targetSurface}
                onChange={(next) => {
                  setTargetSurface(next);
                  setSelectedMetric(null);
                }}
                options={[
                  { value: "bar", label: t("settings.monitor.taskbar") },
                  { value: "float", label: t("settings.monitor.floating") },
                ]}
              />
            ) : undefined
          }
        >
          <SortableChipGrid
            key={isMac ? "mac-bar" : targetSurface}
            items={chipItems}
            rows={activeRows}
            order={layout.bar_order}
            enabledKeys={activeEnabled}
            selectedKey={selectedMetric}
            showIcons={layout.label_mode !== "text"}
            mode={isMac ? "single-row" : "two-row"}
            showLogoPreview={isMac && layout.show_logo}
            logoPreview={<MorphIcon name="berth-mark" size={13} />}
            bannerNote={
              isMac && layout.split_items
                ? t("settings.v2.monitor.splitItemsBanner")
                : undefined
            }
            onSelectKey={setSelectedMetric}
            onChange={(nextRows, nextEnabled) => {
              if (targetSurface === "bar") saveLayout({ rows: nextRows, enabled_metrics: nextEnabled });
              else saveLayout({ float_rows: nextRows, float_enabled_metrics: nextEnabled });
            }}
            onOrderChange={(nextOrder, nextEnabled) => {
              saveLayout({ bar_order: nextOrder, enabled_metrics: nextEnabled });
            }}
            onReset={() => {
              if (isMac) {
                saveLayout({
                  bar_order: [...DEFAULT_DARWIN_ORDER],
                  rows: DEFAULT_ROWS.map((row) => [...row]),
                  enabled_metrics: [...DEFAULT_DARWIN_ENABLED],
                });
                return;
              }
              const resetPatch =
                targetSurface === "bar"
                  ? { rows: DEFAULT_ROWS.map((row) => [...row]), enabled_metrics: [...DEFAULT_ENABLED] }
                  : { float_rows: DEFAULT_ROWS.map((row) => [...row]), float_enabled_metrics: [...DEFAULT_ENABLED] };
              saveLayout(resetPatch);
            }}
            detailSlot={
              selectedMetric ? (
                <div className="set-metric-detail-box">
                  <div className="set-metric-detail">
                    <Tooltip
                      label={
                        selectedMetric === "network"
                          ? isMac
                            ? t("settings.v2.monitor.detailNetworkMac")
                            : t("settings.monitor.detailNetwork")
                          : selectedMetric === "ssd"
                            ? t("settings.v2.monitor.detailSsd", { gb: machineStore.monitor?.min_free_gb ?? 200 })
                            : selectedMetric === "battery"
                              ? t("settings.v2.monitor.detailBattery")
                              : MONITOR_METRIC_META[selectedMetric]?.group === "dev"
                                ? t("settings.monitor.detailDev")
                                : t("settings.monitor.detailHardware")
                      }
                    >
                      <strong>{metricLabel(selectedMetric, t)}</strong>
                    </Tooltip>
                    {selectedMetric === "sensors" || selectedMetric === "fan" || selectedMetric === "gpu" ? (
                      <PluginHint
                        pluginId={isMac ? "sensors-darwin" : selectedMetric === "gpu" ? "sensors-nvidia" : "sensors-lhm"}
                        feature={t("settings.monitor.sensorFeature", { label: metricLabel(selectedMetric, t) })}
                      />
                    ) : null}
                    <div className="set-metric-detail-actions">
                      {hasEditableThresholds(selectedMetric) ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => saveThresholds(resetMetricThresholdsMap(thresholds, selectedMetric), t("settings.v2.monitor.toastThresholdsReset"))}
                        >
                          {t("settings.v2.monitor.resetThresholdsBtn")}
                        </ActionButton>
                      ) : null}
                      <ActionButton size="sm" variant="ghost" onClick={() => setSelectedMetric(null)}>
                        {t("settings.common.done")}
                      </ActionButton>
                    </div>
                  </div>
                  <MonitorThresholdEditor
                    metric={selectedMetric}
                    thresholds={thresholds}
                    onChange={(next) => saveThresholds(next)}
                  />
                </div>
              ) : null
            }
          />
        </SettingsGroup>

        <SettingsGroup title={t("settings.monitor.displayStyleTitle")}>
          <SettingRow
            title={
              <Tooltip label={positionProblem}>
                <span>{t("settings.monitor.showOn")}</span>
              </Tooltip>
            }
          >
            <SegmentedPicker
              ariaLabel={t("settings.monitor.whereAria")}
              value={isMac && whereValue === "float" ? "bar" : whereValue}
              onChange={(value) => {
                onAppearanceChange({ taskbar: value === "bar", status_bar: value === "float" });
                saveLayout({ enabled: value !== "off" });
              }}
              options={
                isMac
                  ? [
                      { value: "bar", label: t("settings.monitor.menuBar") },
                      { value: "off", label: t("settings.monitor.hidden") },
                    ]
                  : [
                      { value: "bar", label: t("settings.monitor.taskbar") },
                      { value: "float", label: t("settings.monitor.floating") },
                      { value: "off", label: t("settings.monitor.hidden") },
                    ]
              }
            />
          </SettingRow>
          {!isMac && appearance.taskbar ? (
            <SettingRow title={t("settings.monitor.taskbarSide")}>
              <SegmentedPicker
                ariaLabel={t("settings.monitor.taskbarSide")}
                value={appearance.taskbar_side}
                onChange={(side) => {
                  onAppearanceChange({ taskbar_side: side });
                  feedbackStore.showToast(t("settings.monitor.saved"));
                }}
                options={[
                  { value: "tray", label: t("settings.monitor.sideTray") },
                  { value: "left", label: t("settings.monitor.sideLeft") },
                ]}
              />
            </SettingRow>
          ) : null}
          <SettingRow title={isMac ? t("settings.v2.monitor.showLogoMac") : t("settings.v2.monitor.showLogoWin")}>
            <Switch
              label={t("settings.v2.monitor.showLogoLabel")}
              checked={layout.show_logo}
              onChange={(show_logo) => saveLayout({ show_logo })}
            />
          </SettingRow>
          <SettingRow title={t("settings.v2.monitor.showWhileOpen")}>
            <Switch
              label={t("settings.v2.monitor.showWhileOpen")}
              checked={layout.show_while_window_open}
              onChange={(show_while_window_open) => saveLayout({ show_while_window_open })}
            />
          </SettingRow>
          <SettingRow title={t("settings.monitor.narrowLayout")}>
            <SegmentedPicker
              ariaLabel={t("settings.monitor.compressionAria")}
              value={isMac ? (layout.compression_mode === "compact" ? "compact" : "standard") : layout.compression_mode}
              onChange={(mode) => saveLayout({ compression_mode: mode })}
              options={
                isMac
                  ? [
                      { value: "standard", label: t("settings.v2.monitor.densityStandard") },
                      { value: "compact", label: t("settings.v2.monitor.densityCompact") },
                    ]
                  : [
                      { value: "auto", label: t("settings.monitor.compressAuto") },
                      { value: "standard", label: t("settings.monitor.compressStandard") },
                      { value: "compact", label: t("settings.monitor.compressCompact") },
                    ]
              }
            />
          </SettingRow>
          <SettingRow title={t("settings.monitor.labelMode")}>
            <SegmentedPicker
              ariaLabel={t("settings.monitor.labelModeAria")}
              value={layout.label_mode}
              onChange={(mode) => saveLayout({ label_mode: mode })}
              options={[
                { value: "icon", label: isMac ? t("settings.v2.monitor.labelMicroEn") : t("settings.monitor.labelIcon") },
                { value: "text", label: t("settings.monitor.labelText") },
              ]}
            />
          </SettingRow>
          {isMac ? (
            <SettingRow title={t("settings.monitor.splitItems")}>
              <Switch label={t("settings.monitor.splitItems")} checked={layout.split_items} onChange={(split_items) => saveLayout({ split_items })} />
            </SettingRow>
          ) : null}
          <SettingRow title={t("settings.monitor.colorTitle")}>
            <SegmentedPicker
              ariaLabel={t("settings.monitor.colorAria")}
              value={layout.color_mode}
              onChange={(mode) => {
                saveLayout({ color_mode: mode });
                onAppearanceChange({ strip_mono: mode === "mono" });
              }}
              options={[
                { value: "anomaly", label: t("settings.monitor.colorAnomaly") },
                { value: "always", label: t("settings.monitor.colorAlways") },
                { value: "mono", label: t("settings.monitor.colorMono") },
              ]}
            />
          </SettingRow>
          {!isMac ? (
            <SettingRow title={t("settings.monitor.floatPos")}>
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  void berthApi
                    .resetFloatPosition()
                    .then(() => feedbackStore.showToast(t("settings.monitor.floatPosResetToast")))
                    .catch((err) => setSaveError(classifyError(err as Error)));
                }}
              >
                {t("settings.monitor.resetFloatPos")}
              </ActionButton>
            </SettingRow>
          ) : null}
        </SettingsGroup>
      </div>
    </EdgeView>
  );
}
