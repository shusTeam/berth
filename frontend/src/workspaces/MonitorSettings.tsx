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
  const [targetSurface, setTargetSurface] = useState<"bar" | "float">("bar");
  const [selectedMetric, setSelectedMetric] = useState<string | null>(null);
  const [stripStatus, setStripStatus] = useState<StripStatus | null>(null);
  const [stripStatusError, setStripStatusError] = useState<StructuredUIError | null>(null);
  const [saveError, setSaveError] = useState<StructuredUIError | null>(null);
  const lastSave = useRef(0);

  const saveLayout = (patch: Partial<StatusLayoutConfig>) => {
    const attempt = ++lastSave.current;
    void onLayoutChange(patch)
      .then(() => {
        if (attempt !== lastSave.current) return;
        setSaveError(null);
        store.showToast("已保存");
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

  const readouts = useMemo(() => buildMonitorReadoutCards(store.monitor), [store.monitor]);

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
      label: meta.label,
      valuePreview: card?.stripValue ?? "--",
      icon: <MetricGlyph metric={key} />,
      badge: meta.pairRows ? "占两行" : undefined,
    };
  });

  const whereValue: "bar" | "float" | "off" = appearance.taskbar ? "bar" : appearance.status_bar ? "float" : "off";
  const isMac = store.platform === "darwin";

  return (
    <div className="workspace-stack">
      <SurfacePanel title="指标编排">
        {saveError ? (
          <div className="toolbar-row">
            <FeedbackBanner error={saveError} onDismiss={() => setSaveError(null)} />
            <ActionButton size="sm" variant="ghost" onClick={() => saveLayout({})}>
              重试保存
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
              ariaLabel="选择编辑目标"
              value={targetSurface}
              onChange={(next) => {
                setTargetSurface(next);
                setSelectedMetric(null);
              }}
              options={[
                { value: "bar", label: isMac ? "菜单栏" : "任务栏" },
                { value: "float", label: "桌面悬浮收起时" },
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
                    <strong>{MONITOR_METRIC_META[selectedMetric]?.label ?? selectedMetric}</strong>
                    <div className="collection-note">
                      {selectedMetric === "network"
                        ? "下行与上行各占一行，共用同一列宽"
                        : MONITOR_METRIC_META[selectedMetric]?.group === "dev"
                          ? "开发治理指标：无异常时自动折叠，有事件立即展开"
                          : "硬件采样指标：常态单色，超出阈值时单独变黄或变红"}
                    </div>
                  </div>
                  <ActionButton size="sm" variant="ghost" onClick={() => setSelectedMetric(null)}>
                    完成
                  </ActionButton>
                </div>
                {selectedMetric === "sensors" || selectedMetric === "fan" || selectedMetric === "gpu" ? (
                  <PluginHint
                    pluginId={isMac ? "sensors-darwin" : selectedMetric === "gpu" ? "sensors-nvidia" : "sensors-lhm"}
                    feature={`${MONITOR_METRIC_META[selectedMetric]?.label ?? selectedMetric}读数`}
                  />
                ) : null}
              </div>
            ) : null
          }
        />
      </SurfacePanel>

      <SurfacePanel title="显示位置与样式" flush>
        <SettingRow
          title="显示在"
          description={
            appearance.taskbar && !isMac && stripStatusError
              ? `读不到任务栏挂载状态：${stripStatusError.message}`
              : stripStatus && !stripStatus.taskbar_attached && appearance.taskbar && !isMac
                ? `任务栏暂不可挂载（${stripStatus.reason ?? "已自动回退到桌面悬浮"}）`
                : undefined
          }
        >
          <SegmentedPicker
            ariaLabel="设备监视显示位置"
            value={whereValue}
            onChange={(v) => {
              onAppearanceChange({ taskbar: v === "bar", status_bar: v === "float" });
              saveLayout({ enabled: v !== "off" });
            }}
            options={[
              { value: "bar", label: isMac ? "菜单栏" : "任务栏" },
              { value: "float", label: "桌面悬浮" },
              { value: "off", label: "不显示" },
            ]}
          />
        </SettingRow>
        {!isMac && appearance.taskbar ? (
          <SettingRow title="任务栏贴靠侧">
            <SegmentedPicker
              ariaLabel="任务栏贴靠侧"
              value={appearance.taskbar_side}
              onChange={(side) => {
                onAppearanceChange({ taskbar_side: side });
                store.showToast("已保存");
              }}
              options={[
                { value: "tray", label: "托盘旁" },
                { value: "left", label: "最左侧" },
              ]}
            />
          </SettingRow>
        ) : null}
        <SettingRow title="窄空间布局" description="按宽度自动压缩，不隐藏指标">
          <SegmentedPicker
            ariaLabel="窄空间压缩策略"
            value={layout.compression_mode}
            onChange={(mode) => {
              saveLayout({ compression_mode: mode });
            }}
            options={[
              { value: "auto", label: "自动压缩" },
              { value: "standard", label: "固定标准" },
              { value: "compact", label: "固定紧凑" },
            ]}
          />
        </SettingRow>
        <SettingRow title="指标标签">
          <SegmentedPicker
            ariaLabel="指标标签样式"
            value={layout.label_mode}
            onChange={(mode) => {
              saveLayout({ label_mode: mode });
            }}
            options={[
              { value: "icon", label: "图标" },
              { value: "text", label: "中文短标签" },
            ]}
          />
        </SettingRow>
        {isMac ? (
          <SettingRow title="拆成多个状态项" description="每块可按住 ⌘ 拖动排序，刘海遮挡只影响其中一块">
            <Switch
              label="拆成多个状态项"
              checked={layout.split_items}
              onChange={(split_items) => {
                saveLayout({ split_items });
              }}
            />
          </SettingRow>
        ) : null}
        <SettingRow title="颜色">
          <SegmentedPicker
            ariaLabel="监视条着色策略"
            value={layout.color_mode}
            onChange={(mode) => {
              saveLayout({ color_mode: mode });
              onAppearanceChange({ strip_mono: mode === "mono" });
            }}
            options={[
              { value: "anomaly", label: "仅异常着色" },
              { value: "always", label: "始终着色" },
              { value: "mono", label: "单色" },
            ]}
          />
        </SettingRow>
        <SettingRow title="桌面悬浮位置">
          <ActionButton
            size="sm"
            variant="ghost"
            onClick={() => {
              void berthApi
                .resetFloatPosition()
                .then(() => store.showToast("已重置桌面悬浮位置"))
                .catch((err) => setSaveError(classifyError(err as Error)));
            }}
          >
            重置悬浮位置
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
      editor: "打开方式与编辑器",
      git: "Git 与代码审查",
      ssh: "SSH 与远程主机",
      docker: "容器编排",
      database: "数据库",
      search: "索引与工具",
      page: "插件页面",
    };
    for (const item of filteredDiscover) {
      const label = names[item.category] ?? "扩展插件";
      const list = groups.get(label) ?? [];
      list.push(item);
      groups.set(label, list);
    }
    return [...groups.entries()];
  }, [filteredDiscover]);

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
      store.showToast(nextEnabled ? `已启用 ${plugin.name}` : `已停用 ${plugin.name}`);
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
      const picked = await berthApi.pickExecutable(`定位 ${plugin.name} 可执行文件`);
      if (!picked) return;
      await berthApi.setExtPlugin(plugin.id, true, picked, false);
      await store.refreshExtPlugins();
      store.showToast(`已定位并启用 ${plugin.name}`);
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
      store.showToast(next ? `已启用 ${p.name}` : `已关闭 ${p.name}`);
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
      store.showToast("已加载插件包");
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
      store.showToast(`已添加自定义打开方式「${label}」`);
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
      store.showToast(`已移除自定义打开方式「${label}」`);
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const openerKinds: { kind: "editor" | "terminal" | "ssh" | "database" | "browser"; title: string }[] = [
    { kind: "editor", title: "打开目录 / 文件跳行" },
    { kind: "terminal", title: "本地终端" },
    { kind: "ssh", title: "SSH 交互终端" },
    { kind: "database", title: "数据库客户端" },
    { kind: "browser", title: "浏览器" },
  ];

  return (
    <ViewStage activeKey={store.pluginsTab} className="workspace-stack">
      <div className="workspace-stack">
      <FeedbackBanner
        error={localErr ?? (staleReadError ? { ...staleReadError, message: `插件列表可能不是最新：${staleReadError.message}` } : null)}
        onDismiss={localErr ? () => setLocalErr(null) : undefined}
      />

      {store.pluginsTab === "discover" ? (
        <>
          <div className="desktop-toolbar">
            <div className="desktop-toolbar-lead">
              <SearchField label="搜索插件" value={query} onChange={setQuery} placeholder="搜索官方与社区插件…" />
            </div>
            <div className="desktop-toolbar-actions">
              <span className="collection-note">国内镜像加速</span>
              <Switch
                label="国内镜像加速"
                checked={useMirror}
                disabled={busyId === "__market__"}
                onChange={(next) =>
                  void refreshMarket(next, next ? "已开启国内镜像加速并刷新目录" : "已切换为直连源并刷新目录")
                }
              />
              <ActionButton
                size="sm"
                variant="ghost"
                icon="refresh"
                busy={busyId === "__market__"}
                onClick={() => void refreshMarket(useMirror, "已刷新插件市场目录")}
              >
                刷新目录
              </ActionButton>
            </div>
          </div>

          {categories.length === 0 ? (
            extList.length === 0 && extReadError ? (
              <div role="alert">
                <EmptyState
                  summary={`暂时没读到插件目录：${extReadError.message}`}
                  actionLabel="重试"
                  onAction={() => void store.refreshExtPlugins()}
                />
              </div>
            ) : (
              <EmptyState
                summary={extList.length === 0 ? "尚未拉取插件目录" : "没有匹配的插件"}
                actionLabel={extList.length === 0 ? "立即刷新目录" : "清空搜索"}
                onAction={
                  extList.length === 0
                    ? () => void refreshMarket(useMirror, "已刷新插件市场目录")
                    : () => setQuery("")
                }
              />
            )
          ) : (
            categories.map(([catName, items]) => (
              <SurfacePanel key={catName} title={catName} meta={`${items.length} 个`}>
                <div className="plugin-cards-grid">
                  {items.map((p) => {
                    const isOfficial = p.publisher.includes("官方") || p.official_seed;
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
                                {isOfficial ? "Berth 官方" : p.publisher || "社区"}
                              </span>
                            </div>
                            {p.installed ? (
                              <StatusBadge
                                tone={p.enabled ? "ok" : "neutral"}
                                label={p.enabled ? "已启用" : "已安装"}
                                tooltip={
                                  p.status_note ||
                                  (p.enabled
                                    ? `${p.name} 已安装并启用（${p.ui === "embedded" ? "内嵌沙箱组件" : "外部可执行程序"}）`
                                    : `${p.name} 已安装，当前未启用`)
                                }
                              />
                            ) : (
                              <ActionButton
                                size="sm"
                                variant="secondary"
                                busy={busyId === p.id}
                                onClick={() => void toggleExt(p, true, p.portable_available)}
                              >
                                {p.portable_available ? "安装" : "启用"}
                              </ActionButton>
                            )}
                          </div>
                          <div className="collection-note">{p.summary}</div>
                        </div>
                        <div className="toolbar-row">
                          <Tooltip
                            label={
                              p.ui === "embedded"
                                ? "运行于 Berth 受限沙箱视图，按声明权限调用宿主能力"
                                : "按需调起本机外部可执行程序，不常驻占用后台内存"
                            }
                          >
                            <span className="slot-role-pill">{p.ui === "embedded" ? "内嵌" : "外部程序"}</span>
                          </Tooltip>
                          {(p.permissions ?? []).slice(0, 2).map((perm) => (
                            <Tooltip
                              key={perm}
                              label={`声明权限：${(p.permissions ?? []).join("、")}`}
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
                              定位程序…
                            </ActionButton>
                          ) : null}
                          {p.installed ? (
                            <Switch
                              label={`启用 ${p.name}`}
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

          <SurfacePanel title="从本机目录加载插件">
            <div className="toolbar-row">
              <DirectoryPicker
                value={customSource}
                onChange={setCustomSource}
                placeholder="选择本地插件目录…"
                title="选择本地插件文件夹"
              />
              <ActionButton
                variant="primary"
                size="sm"
                disabled={!customSource.trim()}
                disabledReason={!customSource.trim() ? "请先选择包含插件清单的本机目录" : undefined}
                busy={busyId === "__custom__"}
                onClick={() => void installFolder()}
              >
                加载插件
              </ActionButton>
            </div>
          </SurfacePanel>
        </>
      ) : null}

      {store.pluginsTab === "installed" ? (
        <>
          <SurfacePanel title="内置与已安装插件" flush>
            {builtins.map((bp) => (
              <SettingRow
                key={bp.id}
                id={`plugin-card-${bp.id}`}
                focused={focusedPluginId === bp.id}
                title={`${bp.name} · 内置`}
                description={
                  <Tooltip label={bp.reason ? `${bp.description} · 状态说明：${bp.reason}` : bp.description}>
                    <span>{bp.reason || bp.description}</span>
                  </Tooltip>
                }
              >
                <StatusBadge
                  tone={bp.status === "active" ? "ok" : bp.status === "failed" ? "danger" : "neutral"}
                  label={bp.status === "active" ? "运行中" : bp.status === "failed" ? "异常" : "未启用"}
                  tooltip={
                    bp.reason
                      ? `${bp.name}：${bp.reason}`
                      : bp.status === "active"
                        ? `内置插件 ${bp.id} 正在提供能力`
                        : bp.status === "failed"
                          ? `内置插件 ${bp.id} 采样或初始化异常`
                          : `内置插件 ${bp.id} 当前已关闭`
                  }
                />
                <Switch
                  label={`启用 ${bp.name}`}
                  checked={bp.enabled}
                  disabled={busyId === bp.id}
                  onChange={(next) => void toggleBuiltin(bp, next)}
                />
              </SettingRow>
            ))}
            {extList
              .filter((p) => p.installed)
              .map((ep) => (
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
                        ? `${ep.ui === "embedded" ? "内嵌沙箱组件" : "外部可执行程序"} · 权限：${ep.permissions!.join("、")}`
                        : ep.ui === "embedded"
                          ? "内嵌沙箱组件"
                          : "外部可执行程序"
                    }
                  >
                    <span className="slot-role-pill">{ep.ui === "embedded" ? "内嵌插槽" : "外部程序"}</span>
                  </Tooltip>
                  {ep.version ? <span className="collection-note tabular-nums">v{ep.version}</span> : null}
                  {ep.ui === "external" ? (
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      busy={busyId === `locate:${ep.id}`}
                      onClick={() => void locateExternalPlugin(ep)}
                    >
                      定位程序…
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
                        title={`在独立窗口打开 ${ep.page?.title || ep.name}`}
                        shortcut={store.middleClickNewWindow ? "中键新窗" : undefined}
                        onClick={() => openPluginPageWindow(ep)}
                      >
                        打开窗口
                      </ActionButton>
                    </span>
                  ) : ep.installed && !ep.enabled && ep.page ? (
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      icon="external"
                      disabled
                      disabledReason={`请先启用插件「${ep.name}」，再打开插件窗口`}
                    >
                      打开窗口
                    </ActionButton>
                  ) : null}
                  <Switch
                    label={`启用 ${ep.name}`}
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
                            .then(() => store.showToast(`已卸载插件 ${ep.name}`))
                            .catch((err) => setLocalErr(classifyError(err as Error)))
                            .finally(() => setBusyId(null));
                        }}
                      >
                        卸载
                      </ActionButton>
                    </span>
                  ) : null}
                </SettingRow>
              ))}
            {builtins.length === 0 && extList.filter((p) => p.installed).length === 0 ? (
              builtinReadError || extReadError ? (
                <div role="alert">
                  <EmptyState
                    summary={`暂时没读到已安装插件：${(builtinReadError ?? extReadError)!.message}`}
                    actionLabel="重试"
                    onAction={retryPluginReads}
                  />
                </div>
              ) : (
                <EmptyState
                  summary="暂无已安装插件"
                  actionLabel="去发现页浏览"
                  onAction={() => store.setPluginsTab("discover")}
                />
              )
            ) : null}
          </SurfacePanel>
        </>
      ) : null}

      {store.pluginsTab === "openers" ? (
        <>
          <SurfacePanel title="默认打开方式" flush>
            {openerKinds.map(({ kind, title }) => {
              const candidates = openers.filter((o) => o.kind === kind);
              const current = openerPref.defaults?.[kind] ?? candidates[0]?.id ?? "";
              if (candidates.length === 0) return null;
              const selectedOpener = candidates.find((c) => c.id === current) ?? candidates[0];
              const selectedCmd = selectedOpener
                ? `${selectedOpener.detected_bin || "未检测到可执行程序"} ${(selectedOpener.args_template ?? []).join(" ")}`.trim()
                : "";
              return (
                <SettingRow
                  key={kind}
                  title={title}
                  description={
                    <Tooltip label={selectedOpener ? `当前选用 ${selectedOpener.label}：${selectedCmd}` : undefined}>
                      <span>{`就绪 ${candidates.filter((c) => c.ready).length} / ${candidates.length}`}</span>
                    </Tooltip>
                  }
                >
                  {candidates.length > 3 ? (
                    <Select
                      label={`${title}默认应用`}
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
                            store.showToast("已更新默认打开方式");
                          })
                          .catch((err) => setLocalErr(classifyError(err as Error)));
                      }}
                      options={candidates.map((c) => ({
                        value: c.id,
                        label: c.ready ? c.label : `${c.label}（未装）`,
                      }))}
                    />
                  ) : (
                    <SegmentedPicker
                      ariaLabel={`${title}默认应用`}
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
                            store.showToast("已更新默认打开方式");
                          })
                          .catch((err) => setLocalErr(classifyError(err as Error)));
                      }}
                      options={candidates.map((c) => ({
                        value: c.id,
                        label: c.ready ? c.label : `${c.label}（未装）`,
                      }))}
                    />
                  )}
                </SettingRow>
              );
            })}
          </SurfacePanel>

          <SurfacePanel
            title="自定义打开方式"
            meta="模板变量：{dir} {file} {line} {host} {url}"
            actions={
              <ActionButton
                size="sm"
                variant={customOpenerOpen ? "ghost" : "primary"}
                onClick={() => setCustomOpenerOpen((v) => !v)}
              >
                {customOpenerOpen ? "收起表单" : "+ 添加自定义"}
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
                      aria-label="打开方式名称"
                      placeholder="显示名称（如 Neovim）"
                      value={customLabel}
                      onChange={(e) => setCustomLabel(e.target.value)}
                    />
                    <Select
                      label="打开方式类型"
                      value={customKind}
                      onChange={setCustomKind}
                      options={openerKinds.map((k) => ({ value: k.kind, label: k.title }))}
                    />
                    <TextField
                      type="text"
                      style={{ flex: 1 }}
                      aria-label="命令参数模板"
                      placeholder="参数模板，如 --goto {file}:{line} 或 {dir}"
                      value={customArgs}
                      onChange={(e) => setCustomArgs(e.target.value)}
                    />
                  </div>
                  <div className="toolbar-row">
                    <TextField
                      type="text"
                      style={{ flex: 1 }}
                      aria-label="可执行程序路径"
                      placeholder="可执行文件绝对路径或 PATH 命令名（如 code / nvim）"
                      value={customBin}
                      onChange={(e) => setCustomBin(e.target.value)}
                    />
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void berthApi
                          .pickExecutable("选择自定义打开方式程序")
                          .then((picked) => {
                            if (picked) setCustomBin(picked);
                          })
                          .catch((err) => setLocalErr(classifyError(err as Error)));
                      }}
                    >
                      选择程序
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={busyId === "__custom_opener__"}
                      disabled={!customLabel.trim() || !customBin.trim()}
                      disabledReason={
                        !customLabel.trim()
                          ? "请填写打开方式显示名称"
                          : !customBin.trim()
                            ? "请填写或选择可执行程序路径"
                            : undefined
                      }
                      onClick={() => void addCustomOpener()}
                    >
                      保存打开方式
                    </ActionButton>
                  </div>
                </div>
              </div>
            </InlineCollapse>

            {customOpeners.length === 0 ? (
              <EmptyState summary="尚未添加自定义打开方式" />
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th className="col-center">类型</th>
                    <th>程序与模板</th>
                    <th className="col-center">状态</th>
                    <th className="col-actions">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {customOpeners.map((co) => {
                    const cmdText = `${co.detected_bin || "未检测到"} ${(co.args_template ?? []).join(" ")}`.trim();
                    return (
                      <tr key={co.id}>
                        <td><strong>{co.label}</strong></td>
                        <td className="col-center">
                          <span className="slot-role-pill">{co.kind}</span>
                        </td>
                        <td>
                          <Tooltip label={`完整命令模板：${cmdText}`}>
                            <span style={{ display: "inline-flex" }}>
                              <CopyPill value={cmdText} />
                            </span>
                          </Tooltip>
                        </td>
                        <td className="col-center">
                          {co.ready ? (
                            <StatusBadge
                              tone="ok"
                              label="就绪"
                              tooltip={co.detected_bin ? `已命中可执行文件：${co.detected_bin}` : "可执行文件已就绪"}
                            />
                          ) : (
                            <TagPill
                              tone="muted"
                              label="路径未命中"
                              title="未在本机 PATH 或指定候选路径检测到可执行程序"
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
                              删除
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
