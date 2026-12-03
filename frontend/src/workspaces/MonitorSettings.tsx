import { FEEDBACK_MS } from "../ui/designTokens";
import { useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  Appearance,
  ExtPluginView,
  OpenerSpec,
  OpenerView,
  PluginState,
  StatusLayoutConfig,
  StripStatus,
} from "../api/types";
import { buildMonitorReadoutCards, MONITOR_METRIC_META } from "../api/viewModels";
import { useI18n } from "../i18n";
import { useBerthStore } from "../state/BerthStore";
import { CopyPill } from "../ui/CopyPill";
import { PluginHint } from "../ui/PluginHint";
import { DirectoryPicker, IconTile, InlineCollapse, SearchField, Select, SettingRow, Switch, TextField } from "../ui/controls";
import { SortableChipGrid } from "../ui/SortableChipGrid";
import {
  ActionButton,
  EmptyState,
  FeedbackBanner,
  SegmentedPicker,
  SkeletonPanel,
  StatusBadge,
  SurfacePanel,
  TagPill,
  Tooltip,
  ViewStage,
} from "../ui/primitives";

type CustomOpenerSpec = OpenerSpec & {
  candidates?: Record<string, string[]>;
};

function MetricGlyph({ metric }: { metric: string }) {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {metric === "cpu" ? <><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.2" /><path d="M6 0.8v1.4M6 9.8v1.4M0.8 6h1.4M9.8 6h1.4" /></> : null}
      {metric === "gpu" ? <><rect x="1.2" y="2.6" width="9.6" height="6.8" rx="1.2" /><circle cx="4.6" cy="6" r="1.6" /><path d="M7.8 4.8h1.8M7.8 7.2h1.8" /></> : null}
      {metric === "memory" ? <><rect x="1.2" y="3.3" width="9.6" height="5.4" rx="1" /><path d="M4.4 3.3v5.4M7.6 3.3v5.4" /></> : null}
      {metric === "sensors" ? <><path d="M6 1.6v5.8" /><circle cx="6" cy="8.9" r="1.9" /></> : null}
      {metric === "fan" ? <><circle cx="6" cy="6" r="1.1" /><path d="M6 4.7L7.6 1.8M7.3 6L10.2 7.6M6 7.3L4.4 10.2M4.7 6L1.8 4.4" /></> : null}
      {metric === "network" ? <path d="M4 2.2v7.6M2.2 7.8L4 9.8l1.8-2M8 9.8V2.2M6.2 4.2L8 2.2l1.8 2" /> : null}
      {metric === "disk" ? <><rect x="2" y="2.2" width="8" height="7.6" rx="1.2" /><path d="M2 5.2h8" /></> : null}
      {metric === "ssd" ? <><rect x="1.2" y="2.8" width="9.6" height="6.4" rx="1.2" /><path d="M3 6h2.8" /><circle cx="8.6" cy="6" r="0.8" fill="currentColor" /></> : null}
      {metric === "services" ? <path d="M1.6 4.3L6 2l4.4 2.3L6 6.6zM1.6 7.6L6 9.9l4.4-2.3" /> : null}
      {metric === "wild" ? <><circle cx="6" cy="6" r="4.5" /><path d="M6 3.6v2.8M6 8.5h.01" /></> : null}
      {metric === "task" ? <><circle cx="6" cy="6" r="4.4" /><path d="M6 3.6V6l1.8 1.2" /></> : null}
      {metric === "agent" ? <path d="M2 2.2h8v5.6H6.2L3.6 10l.6-2.2H2z" /> : null}
    </svg>
  );
}

const DEFAULT_ROWS: [string[], string[]] = [
  ["cpu", "gpu", "network", "disk", "fan", "services", "task"],
  ["memory", "sensors", "ssd", "wild", "agent"],
];
const ALL_METRICS = Object.keys(MONITOR_METRIC_META);
/** 与后端 monitor.DefaultEnabled 保持一致：新安装与“恢复默认”只启用这几项。 */
const DEFAULT_ENABLED = ["cpu", "memory", "network", "gpu", "sensors"];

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
  for (const r of [0, 1] as const) {
    for (const metric of DEFAULT_ROWS[r]) {
      if (!seen.has(metric)) {
        seen.add(metric);
        out[r].push(metric);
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

export function MonitorSettings({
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
  const store = useBerthStore();
  const { t, locale } = useI18n();
  const [targetSurface, setTargetSurface] = useState<"bar" | "float">("bar");
  const [selectedMetric, setSelectedMetric] = useState<string | null>(null);
  const [stripStatus, setStripStatus] = useState<StripStatus | null>(null);
  const [stripStatusError, setStripStatusError] = useState<StructuredUIError | null>(null);
  const [saveError, setSaveError] = useState<StructuredUIError | null>(null);
  const lastSave = useRef(0);

  const metricLabel = (key: string): string => {
    switch (key) {
      case "cpu":
        return t("settings.monitor.metric.cpu");
      case "gpu":
        return t("settings.monitor.metric.gpu");
      case "memory":
        return t("settings.monitor.metric.memory");
      case "sensors":
        return t("settings.monitor.metric.sensors");
      case "fan":
        return t("settings.monitor.metric.fan");
      case "network":
        return t("settings.monitor.metric.network");
      case "disk":
        return t("settings.monitor.metric.disk");
      case "ssd":
        return t("settings.monitor.metric.ssd");
      case "services":
        return t("settings.monitor.metric.services");
      case "wild":
        return t("settings.monitor.metric.wild");
      case "task":
        return t("settings.monitor.metric.task");
      case "agent":
        return t("settings.monitor.metric.agent");
      default:
        return MONITOR_METRIC_META[key]?.label ?? key;
    }
  };

  const saveLayout = (patch: Partial<StatusLayoutConfig>) => {
    const attempt = ++lastSave.current;
    void onLayoutChange(patch)
      .then(() => {
        if (attempt !== lastSave.current) return;
        setSaveError(null);
        store.showToast(t("settings.monitor.saved"));
      })
      .catch((error: Error) => {
        if (attempt === lastSave.current) setSaveError(classifyError(error));
      });
  };

  useEffect(() => {
    void berthApi
      .getStripStatus()
      .then((st) => {
        setStripStatus(st);
        setStripStatusError(null);
      })
      .catch((err: Error) => setStripStatusError(classifyError(err)));
  }, []);

  const readouts = useMemo(() => buildMonitorReadoutCards(store.monitor), [store.monitor, locale]);

  if (!layout) {
    return <SkeletonPanel rows={4} error={store.readErrors.statusLayout} onRetry={() => void store.refreshSync(true)} />;
  }

  const activeRows = normalizeRows(targetSurface === "bar" ? layout.rows : layout.float_rows);
  const activeEnabled = targetSurface === "bar" ? layout.enabled_metrics : layout.float_enabled_metrics;

  const chipItems = ALL_METRICS.map((key) => {
    const meta = MONITOR_METRIC_META[key];
    const card = readouts.find((r) => r.key === key);
    return {
      key,
      label: metricLabel(key),
      valuePreview: card?.stripValue ?? "--",
      icon: <MetricGlyph metric={key} />,
      badge: meta.pairRows ? t("settings.monitor.pairRows") : undefined,
    };
  });

  const whereValue: "bar" | "float" | "off" = appearance.taskbar ? "bar" : appearance.status_bar ? "float" : "off";
  const isMac = store.platform === "darwin";

  return (
    <div className="workspace-stack">
      <SurfacePanel title={t("settings.monitor.layoutTitle")}>
        {saveError ? (
          <div className="toolbar-row">
            <FeedbackBanner error={saveError} onDismiss={() => setSaveError(null)} />
            <ActionButton size="sm" variant="ghost" onClick={() => saveLayout({})}>
              {t("settings.monitor.retrySave")}
            </ActionButton>
          </div>
        ) : null}
        <SortableChipGrid
          key={targetSurface}
          items={chipItems}
          rows={activeRows}
          enabledKeys={activeEnabled}
          selectedKey={selectedMetric}
          showIcons={layout.label_mode !== "text"}
          onSelectKey={setSelectedMetric}
          headerSlot={
            <SegmentedPicker
              ariaLabel={t("settings.monitor.targetAria")}
              value={targetSurface}
              onChange={(next) => {
                setTargetSurface(next);
                setSelectedMetric(null);
              }}
              options={[
                { value: "bar", label: isMac ? t("settings.monitor.menuBar") : t("settings.monitor.taskbar") },
                { value: "float", label: t("settings.monitor.floatCollapsed") },
              ]}
            />
          }
          onChange={(nextRows, nextEnabled) => {
            if (targetSurface === "bar") {
              saveLayout({ rows: nextRows, enabled_metrics: nextEnabled });
            } else {
              saveLayout({ float_rows: nextRows, float_enabled_metrics: nextEnabled });
            }
          }}
          onReset={() => {
            const resetPatch =
              targetSurface === "bar"
                ? { rows: DEFAULT_ROWS.map((r) => [...r]), enabled_metrics: [...DEFAULT_ENABLED] }
                : { float_rows: DEFAULT_ROWS.map((r) => [...r]), float_enabled_metrics: [...DEFAULT_ENABLED] };
            saveLayout(resetPatch);
          }}
          detailSlot={
            selectedMetric ? (
              <div className="sunken-groove">
                <div className="groove-row">
                  <div>
                    <strong>{metricLabel(selectedMetric)}</strong>
                    <div className="collection-note">
                      {selectedMetric === "network"
                        ? t("settings.monitor.detailNetwork")
                        : MONITOR_METRIC_META[selectedMetric]?.group === "dev"
                          ? t("settings.monitor.detailDev")
                          : t("settings.monitor.detailHardware")}
                    </div>
                  </div>
                  <ActionButton size="sm" variant="ghost" onClick={() => setSelectedMetric(null)}>
                    {t("settings.common.done")}
                  </ActionButton>
                </div>
                {selectedMetric === "sensors" || selectedMetric === "fan" || selectedMetric === "gpu" ? (
                  <PluginHint
                    pluginId={isMac ? "sensors-darwin" : selectedMetric === "gpu" ? "sensors-nvidia" : "sensors-lhm"}
                    feature={t("settings.monitor.sensorFeature", { label: metricLabel(selectedMetric) })}
                  />
                ) : null}
              </div>
            ) : null
          }
        />
      </SurfacePanel>

      <SurfacePanel title={t("settings.monitor.displayStyleTitle")} flush>
        <SettingRow
          title={t("settings.monitor.showOn")}
          description={
            appearance.taskbar && !isMac && stripStatusError
              ? t("settings.monitor.stripStatusErr", { message: stripStatusError.message })
              : stripStatus && !stripStatus.taskbar_attached && appearance.taskbar && !isMac
                ? t("settings.monitor.taskbarUnavailable", {
                    reason: stripStatus.reason ?? t("settings.monitor.fallbackToFloat"),
                  })
                : undefined
          }
        >
          <SegmentedPicker
            ariaLabel={t("settings.monitor.whereAria")}
            value={whereValue}
            onChange={(v) => {
              onAppearanceChange({ taskbar: v === "bar", status_bar: v === "float" });
              saveLayout({ enabled: v !== "off" });
            }}
            options={[
              { value: "bar", label: isMac ? t("settings.monitor.menuBar") : t("settings.monitor.taskbar") },
              { value: "float", label: t("settings.monitor.floating") },
              { value: "off", label: t("settings.monitor.hidden") },
            ]}
          />
        </SettingRow>
        {!isMac && appearance.taskbar ? (
          <SettingRow title={t("settings.monitor.taskbarSide")}>
            <SegmentedPicker
              ariaLabel={t("settings.monitor.taskbarSide")}
              value={appearance.taskbar_side}
              onChange={(side) => {
                onAppearanceChange({ taskbar_side: side });
                store.showToast(t("settings.monitor.saved"));
              }}
              options={[
                { value: "tray", label: t("settings.monitor.sideTray") },
                { value: "left", label: t("settings.monitor.sideLeft") },
              ]}
            />
          </SettingRow>
        ) : null}
        <SettingRow title={t("settings.monitor.narrowLayout")} description={t("settings.monitor.narrowLayoutDesc")}>
          <SegmentedPicker
            ariaLabel={t("settings.monitor.compressionAria")}
            value={layout.compression_mode}
            onChange={(mode) => {
              saveLayout({ compression_mode: mode });
            }}
            options={[
              { value: "auto", label: t("settings.monitor.compressAuto") },
              { value: "standard", label: t("settings.monitor.compressStandard") },
              { value: "compact", label: t("settings.monitor.compressCompact") },
            ]}
          />
        </SettingRow>
        <SettingRow title={t("settings.monitor.labelMode")}>
          <SegmentedPicker
            ariaLabel={t("settings.monitor.labelModeAria")}
            value={layout.label_mode}
            onChange={(mode) => {
              saveLayout({ label_mode: mode });
            }}
            options={[
              { value: "icon", label: t("settings.monitor.labelIcon") },
              { value: "text", label: t("settings.monitor.labelText") },
            ]}
          />
        </SettingRow>
        {isMac ? (
          <SettingRow title={t("settings.monitor.splitItems")} description={t("settings.monitor.splitItemsDesc")}>
            <Switch
              label={t("settings.monitor.splitItems")}
              checked={layout.split_items}
              onChange={(split_items) => {
                saveLayout({ split_items });
              }}
            />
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
        <SettingRow title={t("settings.monitor.floatPos")}>
          <ActionButton
            size="sm"
            variant="ghost"
            onClick={() => {
              void berthApi
                .resetFloatPosition()
                .then(() => store.showToast(t("settings.monitor.floatPosResetToast")))
                .catch((err) => setSaveError(classifyError(err as Error)));
            }}
          >
            {t("settings.monitor.resetFloatPos")}
          </ActionButton>
        </SettingRow>
      </SurfacePanel>
    </div>
  );
}

function toCustomOpenerSpec(view: OpenerView, platform: "windows" | "darwin"): CustomOpenerSpec {
  return {
    id: view.id,
    label: view.label,
    kind: view.kind,
    platforms: view.platforms,
    args_template: view.args_template,
    candidates: view.detected_bin ? { [platform]: [view.detected_bin] } : undefined,
  };
}

/**
 * 一级菜单「扩展 · 插件」工作区（ADR 0024）：
 * 包含「发现 / 已安装 / 打开方式」三个页签，支持第一方内嵌组件、外部启动器与默认打开方式。
 */
export function PluginsWorkspace() {
  const store = useBerthStore();
  const { t, locale } = useI18n();
  const [query, setQuery] = useState("");
  const [customSource, setCustomSource] = useState("");
  const [customOpenerOpen, setCustomOpenerOpen] = useState(false);
  const [customLabel, setCustomLabel] = useState("");
  const [customKind, setCustomKind] = useState<"editor" | "terminal" | "ssh" | "database" | "browser">("editor");
  const [customBin, setCustomBin] = useState("");
  const [customArgs, setCustomArgs] = useState("{dir}");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [localErr, setLocalErr] = useState<StructuredUIError | null>(null);

  const extList = store.extPlugins?.plugins ?? [];
  const useMirror = store.extPlugins?.use_mirror ?? true;
  const builtins = store.builtinPlugins ?? [];
  const extReadError = store.readErrors.extPlugins ?? null;
  const builtinReadError = store.readErrors.builtinPlugins ?? null;
  // 已有数据时横幅说明“可能不是最新”；列表为空时由空态就地说明并重试，不重复提示。
  const staleReadError =
    (extList.length > 0 ? extReadError : null) ?? (builtins.length > 0 ? builtinReadError : null);
  const retryPluginReads = () => void Promise.all([store.refreshExtPlugins(), store.refreshBuiltinPlugins()]);
  const openers = store.openersOverview?.openers ?? [];
  const openerPref = store.openersOverview?.preference ?? { defaults: {}, project_overrides: {} };
  const customOpeners = openers.filter((o) => o.id.startsWith("custom-"));
  const [focusedPluginId, setFocusedPluginId] = useState<string | null>(null);

  // 功能入口缺插件时 PluginHint 带 pluginId 跳来：滚动到对应卡片并短暂高亮。
  useEffect(() => {
    const target = store.pluginFocusId;
    if (!target) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(`plugin-card-${target}`)?.scrollIntoView?.({ block: "center", behavior: "smooth" });
      setFocusedPluginId(target);
      store.clearPluginFocus();
    });
    const timer = window.setTimeout(() => setFocusedPluginId(null), FEEDBACK_MS.focus);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [store.pluginFocusId, store.pluginsTab]);

  const filteredDiscover = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return extList;
    return extList.filter((p) => `${p.name} ${p.summary} ${p.category} ${p.publisher}`.toLowerCase().includes(q));
  }, [extList, query]);

  const categories = useMemo(() => {
    const groups = new Map<string, ExtPluginView[]>();
    const names: Record<string, string> = {
      editor: t("settings.plugins.cat.editor"),
      git: t("settings.plugins.cat.git"),
      ssh: t("settings.plugins.cat.ssh"),
      docker: t("settings.plugins.cat.docker"),
      database: t("settings.plugins.cat.database"),
      search: t("settings.plugins.cat.search"),
      page: t("settings.plugins.cat.page"),
    };
    const fallbackLabel = t("settings.plugins.cat.other");
    for (const item of filteredDiscover) {
      const label = names[item.category] ?? fallbackLabel;
      const list = groups.get(label) ?? [];
      list.push(item);
      groups.set(label, list);
    }
    return [...groups.entries()];
  }, [filteredDiscover, locale, t]);

  const refreshMarket = async (nextMirror: boolean, toastText: string) => {
    setBusyId("__market__");
    setLocalErr(null);
    try {
      await berthApi.refreshExtPluginMarket("", nextMirror);
      await store.refreshExtPlugins();
      store.showToast(toastText);
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const toggleExt = async (plugin: ExtPluginView, nextEnabled: boolean, download = false) => {
    setBusyId(plugin.id);
    setLocalErr(null);
    try {
      await berthApi.setExtPlugin(plugin.id, nextEnabled, "", download);
      await store.refreshExtPlugins();
      store.showToast(t(nextEnabled ? "settings.plugins.toastEnabled" : "settings.plugins.toastDisabled", { name: plugin.name }));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const locateExternalPlugin = async (plugin: ExtPluginView) => {
    setBusyId(`locate:${plugin.id}`);
    setLocalErr(null);
    try {
      const picked = await berthApi.pickExecutable(t("settings.plugins.pickExecTitle", { name: plugin.name }));
      if (!picked) return;
      await berthApi.setExtPlugin(plugin.id, true, picked, false);
      await store.refreshExtPlugins();
      store.showToast(t("settings.plugins.toastLocatedEnabled", { name: plugin.name }));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const openPluginPageWindow = (ep: ExtPluginView) => {
    const title = ep.page?.title || ep.name;
    void berthApi
      .openToolWindow(
        `plugin-${ep.id}`,
        `/?view=plugin-page&id=${encodeURIComponent(ep.id)}&title=${encodeURIComponent(title)}`,
        title,
        885,
        625,
        true,
      )
      .catch((err) => setLocalErr(classifyError(err as Error)));
  };

  const toggleBuiltin = async (p: PluginState, next: boolean) => {
    setBusyId(p.id);
    setLocalErr(null);
    try {
      const updated = await berthApi.setPlugin(p.id, next, null);
      store.setBuiltinPlugins(updated);
      store.showToast(t(next ? "settings.plugins.toastEnabled" : "settings.plugins.toastTurnedOff", { name: p.name }));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const installFolder = async () => {
    const src = customSource.trim();
    if (!src) return;
    setBusyId("__custom__");
    setLocalErr(null);
    try {
      await berthApi.setExtPlugin(src, true, "", false);
      setCustomSource("");
      await store.refreshExtPlugins();
      store.showToast(t("settings.plugins.toastPackageLoaded"));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const addCustomOpener = async () => {
    const label = customLabel.trim();
    const bin = customBin.trim();
    if (!label || !bin) return;
    setBusyId("__custom_opener__");
    setLocalErr(null);
    try {
      const slug = label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      const id = `custom-${slug || Date.now().toString(36)}`;
      const parsedArgs = customArgs
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const existingCustom: CustomOpenerSpec[] = customOpeners
        .filter((o) => o.id !== id)
        .map((o) => toCustomOpenerSpec(o, store.platform));
      const created: CustomOpenerSpec = {
        id,
        label,
        kind: customKind,
        platforms: [store.platform],
        candidates: { [store.platform]: [bin] },
        args_template: parsedArgs.length > 0 ? parsedArgs : ["{dir}"],
      };
      const nextCustom = [...existingCustom, created];
      const overview = await berthApi.saveOpenersPreference(openerPref, nextCustom);
      store.acceptOpenersOverview(overview);
      setCustomLabel("");
      setCustomBin("");
      setCustomArgs("{dir}");
      setCustomOpenerOpen(false);
      store.showToast(t("settings.plugins.toastOpenerAdded", { label }));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const removeCustomOpener = async (targetId: string, label: string) => {
    setBusyId(`rm-opener:${targetId}`);
    setLocalErr(null);
    try {
      const nextCustom: CustomOpenerSpec[] = customOpeners
        .filter((o) => o.id !== targetId)
        .map((o) => toCustomOpenerSpec(o, store.platform));
      const overview = await berthApi.saveOpenersPreference(openerPref, nextCustom);
      store.acceptOpenersOverview(overview);
      store.showToast(t("settings.plugins.toastOpenerRemoved", { label }));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const openerKinds: { kind: "editor" | "terminal" | "ssh" | "database" | "browser"; title: string }[] = [
    { kind: "editor", title: t("settings.plugins.openerKind.editor") },
    { kind: "terminal", title: t("settings.plugins.openerKind.terminal") },
    { kind: "ssh", title: t("settings.plugins.openerKind.ssh") },
    { kind: "database", title: t("settings.plugins.openerKind.database") },
    { kind: "browser", title: t("settings.plugins.openerKind.browser") },
  ];

  return (
    <ViewStage activeKey={store.pluginsTab} className="workspace-stack">
      <div className="workspace-stack">
      <FeedbackBanner
        error={localErr ?? (staleReadError ? { ...staleReadError, message: t("settings.plugins.staleList", { message: staleReadError.message }) } : null)}
        onDismiss={localErr ? () => setLocalErr(null) : undefined}
      />

      {store.pluginsTab === "discover" ? (
        <>
          <div className="desktop-toolbar">
            <div className="desktop-toolbar-lead">
              <SearchField label={t("settings.plugins.searchLabel")} value={query} onChange={setQuery} placeholder={t("settings.plugins.searchPlaceholder")} />
            </div>
            <div className="desktop-toolbar-actions">
              <span className="collection-note">{t("settings.plugins.mirrorLabel")}</span>
              <Switch
                label={t("settings.plugins.mirrorLabel")}
                checked={useMirror}
                disabled={busyId === "__market__"}
                onChange={(next) =>
                  void refreshMarket(next, t(next ? "settings.plugins.toastMirrorOn" : "settings.plugins.toastMirrorOff"))
                }
              />
              <ActionButton
                size="sm"
                variant="ghost"
                icon="refresh"
                busy={busyId === "__market__"}
                onClick={() => void refreshMarket(useMirror, t("settings.plugins.toastMarketRefreshed"))}
              >
                {t("settings.plugins.refreshCatalog")}
              </ActionButton>
            </div>
          </div>

          {categories.length === 0 ? (
            extList.length === 0 && extReadError ? (
              <div role="alert">
                <EmptyState
                  summary={t("settings.plugins.catalogReadErr", { message: extReadError.message })}
                  actionLabel={t("settings.common.retry")}
                  onAction={() => void store.refreshExtPlugins()}
                />
              </div>
            ) : (
              <EmptyState
                summary={extList.length === 0 ? t("settings.plugins.catalogEmpty") : t("settings.plugins.catalogNoMatch")}
                actionLabel={extList.length === 0 ? t("settings.plugins.refreshNow") : t("settings.common.clearSearch")}
                onAction={
                  extList.length === 0
                    ? () => void refreshMarket(useMirror, t("settings.plugins.toastMarketRefreshed"))
                    : () => setQuery("")
                }
              />
            )
          ) : (
            categories.map(([catName, items]) => (
              <SurfacePanel key={catName} title={catName} meta={t("settings.plugins.categoryCount", { count: items.length })}>
                <div className="plugin-cards-grid">
                  {items.map((p) => {
                    const isOfficial = p.official_seed || /官方|official/i.test(p.publisher);
                    const uiLong =
                      p.ui === "embedded" ? t("settings.plugins.uiEmbeddedLong") : t("settings.plugins.uiExternalLong");
                    return (
                      <article
                        key={p.id}
                        id={`plugin-card-${p.id}`}
                        className="plugin-tile"
                        data-focus={focusedPluginId === p.id ? "true" : undefined}
                      >
                        <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
                          <div className="toolbar-row">
                            <IconTile icon="puzzle" tone={isOfficial ? "accent" : "neutral"} />
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <Tooltip label={`${p.name}${p.version ? ` v${p.version}` : ""} · ${p.id}`}>
                                <strong style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {p.name}
                                </strong>
                              </Tooltip>
                              <span className="collection-note">
                                {isOfficial ? t("settings.plugins.officialPublisher") : p.publisher || t("settings.plugins.communityPublisher")}
                              </span>
                            </div>
                            {p.installed ? (
                              <StatusBadge
                                tone={p.enabled ? "ok" : "neutral"}
                                label={p.enabled ? t("settings.plugins.badgeEnabled") : t("settings.plugins.badgeInstalled")}
                                tooltip={
                                  p.status_note ||
                                  (p.enabled
                                    ? t("settings.plugins.statusEnabledTip", { name: p.name, ui: uiLong })
                                    : t("settings.plugins.statusDisabledTip", { name: p.name }))
                                }
                              />
                            ) : (
                              <ActionButton
                                size="sm"
                                variant="secondary"
                                busy={busyId === p.id}
                                onClick={() => void toggleExt(p, true, p.portable_available)}
                              >
                                {p.portable_available ? t("settings.common.install") : t("settings.common.enable")}
                              </ActionButton>
                            )}
                          </div>
                          <div className="collection-note">{p.summary}</div>
                        </div>
                        <div className="toolbar-row">
                          <Tooltip
                            label={
                              p.ui === "embedded"
                                ? t("settings.plugins.sandboxTip")
                                : t("settings.plugins.externalTip")
                            }
                          >
                            <span className="slot-role-pill">
                              {p.ui === "embedded" ? t("settings.plugins.uiEmbeddedShort") : t("settings.plugins.uiExternalShort")}
                            </span>
                          </Tooltip>
                          {(p.permissions ?? []).slice(0, 2).map((perm) => (
                            <Tooltip
                              key={perm}
                              label={t("settings.plugins.declaredPerms", {
                                perms: (p.permissions ?? []).join(t("settings.plugins.listSep")),
                              })}
                            >
                              <span className="slot-role-pill">
                                {perm}
                              </span>
                            </Tooltip>
                          ))}
                          {p.version ? <span className="collection-note tabular-nums">v{p.version}</span> : null}
                          <span className="toolbar-spacer" />
                          {p.ui === "external" ? (
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              busy={busyId === `locate:${p.id}`}
                              onClick={() => void locateExternalPlugin(p)}
                            >
                              {t("settings.plugins.locateExec")}
                            </ActionButton>
                          ) : null}
                          {p.installed ? (
                            <Switch
                              label={t("settings.plugins.enableNamed", { name: p.name })}
                              checked={p.enabled}
                              disabled={busyId === p.id}
                              onChange={(next) => void toggleExt(p, next)}
                            />
                          ) : null}
                        </div>
                      </article>
                    );
                  })}
                </div>
              </SurfacePanel>
            ))
          )}

          <SurfacePanel title={t("settings.plugins.loadLocalPanel")}>
            <div className="toolbar-row">
              <DirectoryPicker
                value={customSource}
                onChange={setCustomSource}
                placeholder={t("settings.plugins.localDirPlaceholder")}
                title={t("settings.plugins.localDirTitle")}
              />
              <ActionButton
                variant="primary"
                size="sm"
                disabled={!customSource.trim()}
                disabledReason={!customSource.trim() ? t("settings.plugins.localDirRequired") : undefined}
                busy={busyId === "__custom__"}
                onClick={() => void installFolder()}
              >
                {t("settings.plugins.loadPlugin")}
              </ActionButton>
            </div>
          </SurfacePanel>
        </>
      ) : null}

      {store.pluginsTab === "installed" ? (
        <>
          <SurfacePanel title={t("settings.plugins.installedPanel")} flush>
            {builtins.map((bp) => (
              <SettingRow
                key={bp.id}
                id={`plugin-card-${bp.id}`}
                focused={focusedPluginId === bp.id}
                title={t("settings.plugins.builtinTitle", { name: bp.name })}
                description={
                  <Tooltip
                    label={
                      bp.reason
                        ? t("settings.plugins.builtinDescWithReason", { desc: bp.description, reason: bp.reason })
                        : bp.description
                    }
                  >
                    <span>{bp.reason || bp.description}</span>
                  </Tooltip>
                }
              >
                <StatusBadge
                  tone={bp.status === "active" ? "ok" : bp.status === "failed" ? "danger" : "neutral"}
                  label={
                    bp.status === "active"
                      ? t("settings.plugins.statusActive")
                      : bp.status === "failed"
                        ? t("settings.plugins.statusFailed")
                        : t("settings.plugins.statusOff")
                  }
                  tooltip={
                    bp.reason
                      ? t("settings.plugins.builtinReasonTip", { name: bp.name, reason: bp.reason })
                      : bp.status === "active"
                        ? t("settings.plugins.builtinActiveTip", { id: bp.id })
                        : bp.status === "failed"
                          ? t("settings.plugins.builtinFailedTip", { id: bp.id })
                          : t("settings.plugins.builtinOffTip", { id: bp.id })
                  }
                />
                <Switch
                  label={t("settings.plugins.enableNamed", { name: bp.name })}
                  checked={bp.enabled}
                  disabled={busyId === bp.id}
                  onChange={(next) => void toggleBuiltin(bp, next)}
                />
              </SettingRow>
            ))}
            {extList
              .filter((p) => p.installed)
              .map((ep) => {
                const uiLong =
                  ep.ui === "embedded" ? t("settings.plugins.uiEmbeddedLong") : t("settings.plugins.uiExternalLong");
                return (
                  <SettingRow
                    key={ep.id}
                    id={`plugin-card-${ep.id}`}
                    focused={focusedPluginId === ep.id}
                    title={ep.name}
                    description={
                      <Tooltip label={ep.status_note ? `${ep.status_note} · ${ep.summary}` : ep.summary}>
                        <span>{ep.status_note || ep.summary}</span>
                      </Tooltip>
                    }
                  >
                    <Tooltip
                      label={
                        (ep.permissions?.length ?? 0) > 0
                          ? t("settings.plugins.extPermTip", {
                              ui: uiLong,
                              perms: ep.permissions!.join(t("settings.plugins.listSep")),
                            })
                          : uiLong
                      }
                    >
                      <span className="slot-role-pill">
                        {ep.ui === "embedded" ? t("settings.plugins.uiEmbeddedSlot") : t("settings.plugins.uiExternalShort")}
                      </span>
                    </Tooltip>
                    {ep.version ? <span className="collection-note tabular-nums">v{ep.version}</span> : null}
                    {ep.ui === "external" ? (
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        busy={busyId === `locate:${ep.id}`}
                        onClick={() => void locateExternalPlugin(ep)}
                      >
                        {t("settings.plugins.locateExec")}
                      </ActionButton>
                    ) : null}
                    {ep.installed && ep.enabled && ep.page ? (
                      <span
                        onAuxClick={(ev) => {
                          if (ev.button === 1 && store.middleClickNewWindow) {
                            ev.preventDefault();
                            openPluginPageWindow(ep);
                          }
                        }}
                      >
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          icon="external"
                          title={t("settings.plugins.openInWindowTitle", { name: ep.page?.title || ep.name })}
                          shortcut={store.middleClickNewWindow ? t("settings.plugins.middleClickHint") : undefined}
                          onClick={() => openPluginPageWindow(ep)}
                        >
                          {t("settings.plugins.openWindow")}
                        </ActionButton>
                      </span>
                    ) : ep.installed && !ep.enabled && ep.page ? (
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        icon="external"
                        disabled
                        disabledReason={t("settings.plugins.enableBeforeOpen", { name: ep.name })}
                      >
                        {t("settings.plugins.openWindow")}
                      </ActionButton>
                    ) : null}
                    <Switch
                      label={t("settings.plugins.enableNamed", { name: ep.name })}
                      checked={ep.enabled}
                      disabled={busyId === ep.id}
                      onChange={(next) => void toggleExt(ep, next)}
                    />
                    {!ep.official_seed ? (
                      <span className="row-hover-actions">
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={busyId === `rm:${ep.id}`}
                          onClick={() => {
                            setBusyId(`rm:${ep.id}`);
                            setLocalErr(null);
                            void berthApi
                              .removeExtPlugin(ep.id)
                              .then(() => store.refreshExtPlugins())
                              .then(() => store.showToast(t("settings.plugins.toastUninstalled", { name: ep.name })))
                              .catch((err) => setLocalErr(classifyError(err as Error)))
                              .finally(() => setBusyId(null));
                          }}
                        >
                          {t("settings.plugins.uninstall")}
                        </ActionButton>
                      </span>
                    ) : null}
                  </SettingRow>
                );
              })}
            {builtins.length === 0 && extList.filter((p) => p.installed).length === 0 ? (
              builtinReadError || extReadError ? (
                <div role="alert">
                  <EmptyState
                    summary={t("settings.plugins.installedReadErr", { message: (builtinReadError ?? extReadError)!.message })}
                    actionLabel={t("settings.common.retry")}
                    onAction={retryPluginReads}
                  />
                </div>
              ) : (
                <EmptyState
                  summary={t("settings.plugins.installedEmpty")}
                  actionLabel={t("settings.plugins.browseDiscover")}
                  onAction={() => store.setPluginsTab("discover")}
                />
              )
            ) : null}
          </SurfacePanel>
        </>
      ) : null}

      {store.pluginsTab === "openers" ? (
        <>
          <SurfacePanel title={t("settings.plugins.defaultOpenersPanel")} flush>
            {openerKinds.map(({ kind, title }) => {
              const candidates = openers.filter((o) => o.kind === kind);
              const current = openerPref.defaults?.[kind] ?? candidates[0]?.id ?? "";
              if (candidates.length === 0) return null;
              const selectedOpener = candidates.find((c) => c.id === current) ?? candidates[0];
              const selectedCmd = selectedOpener
                ? `${selectedOpener.detected_bin || t("settings.plugins.noExecutable")} ${(selectedOpener.args_template ?? []).join(" ")}`.trim()
                : "";
              return (
                <SettingRow
                  key={kind}
                  title={title}
                  description={
                    <Tooltip
                      label={
                        selectedOpener
                          ? t("settings.plugins.selectedOpenerTip", { label: selectedOpener.label, cmd: selectedCmd })
                          : undefined
                      }
                    >
                      <span>{t("settings.plugins.readyRatio", { ready: candidates.filter((c) => c.ready).length, total: candidates.length })}</span>
                    </Tooltip>
                  }
                >
                  {candidates.length > 3 ? (
                    <Select
                      label={t("settings.plugins.defaultAppLabel", { title })}
                      value={current}
                      onChange={(nextId) => {
                        setLocalErr(null);
                        const nextPref = {
                          ...openerPref,
                          defaults: { ...openerPref.defaults, [kind]: nextId },
                        };
                        void berthApi
                          .saveOpenersPreference(nextPref)
                          .then((overview) => {
                            store.acceptOpenersOverview(overview);
                            store.showToast(t("settings.plugins.toastDefaultOpenerSaved"));
                          })
                          .catch((err) => setLocalErr(classifyError(err as Error)));
                      }}
                      options={candidates.map((c) => ({
                        value: c.id,
                        label: c.ready ? c.label : t("settings.plugins.notInstalledSuffix", { label: c.label }),
                      }))}
                    />
                  ) : (
                    <SegmentedPicker
                      ariaLabel={t("settings.plugins.defaultAppLabel", { title })}
                      value={current}
                      onChange={(nextId) => {
                        setLocalErr(null);
                        const nextPref = {
                          ...openerPref,
                          defaults: { ...openerPref.defaults, [kind]: nextId },
                        };
                        void berthApi
                          .saveOpenersPreference(nextPref)
                          .then((overview) => {
                            store.acceptOpenersOverview(overview);
                            store.showToast(t("settings.plugins.toastDefaultOpenerSaved"));
                          })
                          .catch((err) => setLocalErr(classifyError(err as Error)));
                      }}
                      options={candidates.map((c) => ({
                        value: c.id,
                        label: c.ready ? c.label : t("settings.plugins.notInstalledSuffix", { label: c.label }),
                      }))}
                    />
                  )}
                </SettingRow>
              );
            })}
          </SurfacePanel>

          <SurfacePanel
            title={t("settings.plugins.customOpenersPanel")}
            meta={t("settings.plugins.templateVarsMeta")}
            actions={
              <ActionButton
                size="sm"
                variant={customOpenerOpen ? "ghost" : "primary"}
                onClick={() => setCustomOpenerOpen((v) => !v)}
              >
                {customOpenerOpen ? t("settings.plugins.collapseForm") : t("settings.plugins.addCustom")}
              </ActionButton>
            }
            flush
          >
            <InlineCollapse open={customOpenerOpen}>
              <div className="sunken-groove" style={{ padding: "var(--space-3)" }}>
                <div className="workspace-stack">
                  <div className="toolbar-row">
                    <TextField
                      type="text"
                      aria-label={t("settings.plugins.openerNameAria")}
                      placeholder={t("settings.plugins.openerNamePlaceholder")}
                      value={customLabel}
                      onChange={(e) => setCustomLabel(e.target.value)}
                    />
                    <Select
                      label={t("settings.plugins.openerTypeLabel")}
                      value={customKind}
                      onChange={setCustomKind}
                      options={openerKinds.map((k) => ({ value: k.kind, label: k.title }))}
                    />
                    <TextField
                      type="text"
                      style={{ flex: 1 }}
                      aria-label={t("settings.plugins.argsTemplateAria")}
                      placeholder={t("settings.plugins.argsTemplatePlaceholder")}
                      value={customArgs}
                      onChange={(e) => setCustomArgs(e.target.value)}
                    />
                  </div>
                  <div className="toolbar-row">
                    <TextField
                      type="text"
                      style={{ flex: 1 }}
                      aria-label={t("settings.plugins.binPathAria")}
                      placeholder={t("settings.plugins.binPathPlaceholder")}
                      value={customBin}
                      onChange={(e) => setCustomBin(e.target.value)}
                    />
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void berthApi
                          .pickExecutable(t("settings.plugins.pickCustomExecTitle"))
                          .then((picked) => {
                            if (picked) setCustomBin(picked);
                          })
                          .catch((err) => setLocalErr(classifyError(err as Error)));
                      }}
                    >
                      {t("settings.plugins.pickProgram")}
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={busyId === "__custom_opener__"}
                      disabled={!customLabel.trim() || !customBin.trim()}
                      disabledReason={
                        !customLabel.trim()
                          ? t("settings.plugins.missingOpenerName")
                          : !customBin.trim()
                            ? t("settings.plugins.missingOpenerBin")
                            : undefined
                      }
                      onClick={() => void addCustomOpener()}
                    >
                      {t("settings.plugins.saveOpener")}
                    </ActionButton>
                  </div>
                </div>
              </div>
            </InlineCollapse>

            {customOpeners.length === 0 ? (
              <EmptyState summary={t("settings.plugins.noCustomOpeners")} />
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>{t("settings.plugins.colName")}</th>
                    <th className="col-center">{t("settings.plugins.colType")}</th>
                    <th>{t("settings.plugins.colCmdTemplate")}</th>
                    <th className="col-center">{t("settings.plugins.colStatus")}</th>
                    <th className="col-actions">{t("settings.plugins.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {customOpeners.map((co) => {
                    const cmdText = `${co.detected_bin || t("settings.plugins.notDetected")} ${(co.args_template ?? []).join(" ")}`.trim();
                    return (
                      <tr key={co.id}>
                        <td><strong>{co.label}</strong></td>
                        <td className="col-center">
                          <span className="slot-role-pill">{co.kind}</span>
                        </td>
                        <td>
                          <Tooltip label={t("settings.plugins.fullCmdTemplateTip", { cmd: cmdText })}>
                            <span style={{ display: "inline-flex" }}>
                              <CopyPill value={cmdText} />
                            </span>
                          </Tooltip>
                        </td>
                        <td className="col-center">
                          {co.ready ? (
                            <StatusBadge
                              tone="ok"
                              label={t("settings.plugins.statusReady")}
                              tooltip={
                                co.detected_bin
                                  ? t("settings.plugins.detectedBinTip", { bin: co.detected_bin })
                                  : t("settings.plugins.binReadyTip")
                              }
                            />
                          ) : (
                            <TagPill
                              tone="muted"
                              label={t("settings.plugins.pathNotFound")}
                              title={t("settings.plugins.pathNotFoundTip")}
                            />
                          )}
                        </td>
                        <td className="col-actions">
                          <span className="table-row-actions row-hover-actions">
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              busy={busyId === `rm-opener:${co.id}`}
                              onClick={() => void removeCustomOpener(co.id, co.label)}
                            >
                              {t("settings.common.delete")}
                            </ActionButton>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </SurfacePanel>
        </>
      ) : null}
      </div>
    </ViewStage>
  );
}
