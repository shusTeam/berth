import { useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../api/client";
import type { Appearance, SyncDirection, SyncPreview } from "../api/types";
import { AppearanceControls } from "../ui/AppearanceControls";
import { RestorePipelineGraph } from "../charts/ConfigAndPipelineCharts";
import { useBerthStore } from "../state/BerthStore";
import { CopyPill } from "../ui/CopyPill";
import { GitHubDeviceAuth } from "../ui/GitHubDeviceAuth";
import { DirectoryPicker, FilePicker, InlineCollapse, SettingRow, Switch, TextField } from "../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  InlineActivity,
  InlineConfirmRow,
  PathChip,
  SegmentedPicker,
  SkeletonPanel,
  StatusBadge,
  SurfacePanel,
  TagPill,
  Tooltip,
  ViewStage,
} from "../ui/primitives";
import { MonitorSettings } from "./MonitorSettings";

const CONFIG_LAYERS = [
  { id: "builtin", label: "内置基线", desc: "随应用发布的通用识别与安全基线" },
  { id: "sync", label: "跨端同步", desc: "多台设备共用的个人规则与主机资产" },
  { id: "user", label: "个人偏好", desc: "当前账号的自定义规则" },
  { id: "projects", label: "项目配置", desc: "单个项目的服务、门禁与发版动作" },
  { id: "local", label: "本机覆盖", desc: "界面操作保存的最高优先级配置" },
] as const;

/**
 * 一级菜单「维护 · 开发环境」工作区（ADR 0020 / 0030）：
 * 子页签：工具链 / 环境规则（5 层 TOML + .berth/ 校验 + 忽略规则）/ PATH 与变量 / Agent。
 */
function restoreStageStatusLabel(status: string): string {
  switch (status) {
    case "done":
      return "完成";
    case "ready":
      return "就绪";
    case "skipped":
      return "跳过";
    case "failed":
      return "失败";
    default:
      return "待处理";
  }
}

function formatEffectiveValue(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (Array.isArray(v)) return `${v.length} 项`;
  if (typeof v === "object") {
    try {
      const text = JSON.stringify(v);
      return text.length > 60 ? text.slice(0, 57) + "…" : text;
    } catch {
      return "—";
    }
  }
  return String(v);
}

export function EnvWorkspace() {
  const store = useBerthStore();
  const [installOpen, setInstallOpen] = useState(false);
  const [installSpec, setInstallSpec] = useState("");
  const [checkResult, setCheckResult] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const toolchains = store.storage?.toolchains ?? [];
  const syncData = store.sync;
  const pathIssues = (store.storage?.placement.items ?? []).filter(
    (i) => i.kind === "path" || i.kind === "env" || i.kind === "dup",
  );

  const diagByLayer = new Map<string, number>();
  for (const d of syncData?.diagnostics ?? []) {
    diagByLayer.set(d.layer, (diagByLayer.get(d.layer) ?? 0) + 1);
  }
  const explainedByLayer = new Map<string, number>();
  for (const ex of syncData?.explained ?? []) {
    explainedByLayer.set(ex.winning_layer, (explainedByLayer.get(ex.winning_layer) ?? 0) + 1);
  }

  return (
    <ViewStage activeKey={store.envTab} className="workspace-stack">
      <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {store.envTab === "toolchains" ? (
        <SurfacePanel
          title="运行时与工具链"
          actions={
            <ActionButton
              size="sm"
              variant={installOpen ? "ghost" : "primary"}
              expanded={installOpen}
              onClick={() => setInstallOpen((v) => !v)}
            >
              {installOpen ? "收起" : "+ 安装版本"}
            </ActionButton>
          }
          flush
        >
          <InlineCollapse open={installOpen}>
            <div style={{ padding: "var(--space-3)" }} className="toolbar-row">
              <TextField
                type="text"
                aria-label="运行时规格"
                placeholder="安装版本，如 node@22 或 rust@1.82…"
                value={installSpec}
                onChange={(e) => setInstallSpec(e.target.value)}
                style={{ flex: 1 }}
              />
              <ActionButton
                size="sm"
                variant="primary"
                disabled={!installSpec.trim()}
                disabledReason={!installSpec.trim() ? "请先输入要安装的运行时与版本（如 node@22）" : undefined}
                busy={busyKey === "miseInstall"}
                onClick={() => {
                  setBusyKey("miseInstall");
                  setLocalError(null);
                  void berthApi
                    .miseInstall(installSpec.trim())
                    .then(() => {
                      setInstallSpec("");
                      setInstallOpen(false);
                      store.showToast("运行时安装完成");
                      return store.refreshStorage(true);
                    })
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                确认安装
              </ActionButton>
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  setInstallOpen(false);
                  setInstallSpec("");
                }}
              >
                取消
              </ActionButton>
            </div>
          </InlineCollapse>
          {toolchains.length === 0 ? (
            <InlineActivity label="正在探测本机工具链…" />
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>工具</th>
                  <th>已安装版本</th>
                  <th className="col-center">全局</th>
                  <th>介质 / 路径</th>
                  <th className="col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {toolchains.map((tc) => (
                  <tr key={tc.id}>
                    <td><strong>{tc.id}</strong></td>
                    <td>
                      {tc.installed ? (
                        <span className="tabular-nums">{tc.version || "已安装"}</span>
                      ) : (
                        <TagPill tone="muted" label="未安装" />
                      )}
                    </td>
                    <td className="col-center">
                      {tc.installed ? (
                        <span className="slot-role-pill tabular-nums">{tc.version || "默认"}</span>
                      ) : (
                        <span className="collection-note">—</span>
                      )}
                    </td>
                    <td>
                      <span className="table-cell-primary">
                        {tc.media ? (
                          <Tooltip
                            label={
                              tc.media.toLowerCase() === "hdd"
                                ? "当前位于机械硬盘（HDD），高频编译读写建议迁往 SSD"
                                : `存储介质：${tc.media.toUpperCase()}`
                            }
                          >
                            <span className="slot-role-pill">{tc.media.toUpperCase()}</span>
                          </Tooltip>
                        ) : null}
                        {tc.active_path ? (
                          <Tooltip label={`可执行文件路径：${tc.active_path}`}>
                            <span style={{ display: "inline-flex" }}>
                              <PathChip path={tc.active_path} maxChars={38} />
                            </span>
                          </Tooltip>
                        ) : (
                          <span className="collection-note">本机未检测到</span>
                        )}
                      </span>
                    </td>
                    <td className="col-actions">
                      <span className="table-row-actions row-hover-actions">
                        {tc.installed ? (
                          <>
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              busy={busyKey === `use:${tc.id}`}
                              onClick={() => {
                                setBusyKey(`use:${tc.id}`);
                                setLocalError(null);
                                void berthApi
                                  .miseUse(`${tc.id}@latest`)
                                  .then(() => store.refreshStorage(true))
                                  .then(() => store.showToast(`已切换 ${tc.id} 全局版本`))
                                  .catch((e) => setLocalError(classifyError(e as Error)))
                                  .finally(() => setBusyKey(null));
                              }}
                            >
                              设全局
                            </ActionButton>
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setInstallSpec(`${tc.id}@`);
                                setInstallOpen(true);
                              }}
                            >
                              + 版本
                            </ActionButton>
                          </>
                        ) : (
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `inst:${tc.id}`}
                            onClick={() => {
                              setBusyKey(`inst:${tc.id}`);
                              setLocalError(null);
                              void berthApi
                                .miseInstall(`${tc.id}@latest`)
                                .then(() => store.refreshStorage(true))
                                .then(() => store.showToast(`已安装 ${tc.id}`))
                                .catch((e) => setLocalError(classifyError(e as Error)))
                                .finally(() => setBusyKey(null));
                            }}
                          >
                            安装
                          </ActionButton>
                        )}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </SurfacePanel>
      ) : null}

      {store.envTab === "rules" ? (
        <>
          <SurfacePanel
            title="配置分层与规则校验"
            actions={
              <>
                <FilePicker
                  label="导入规则文件"
                  accept=".toml"
                  onPick={(file) => {
                    setLocalError(null);
                    void file
                      .text()
                      .then((raw) => berthApi.importRules(file.name, raw))
                      .then(() => store.refreshSync(true))
                      .then(() => store.showToast(`已导入规则 ${file.name}`))
                      .catch((e) => setLocalError(classifyError(e as Error)));
                  }}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "configCheck"}
                  onClick={() => {
                    setBusyKey("configCheck");
                    setLocalError(null);
                    void berthApi
                      .checkAllConfigs()
                      .then((diags) => {
                        setCheckResult(
                          diags.length === 0
                            ? "全部配置层级校验通过"
                            : `发现 ${diags.length} 项校验问题`,
                        );
                        return store.refreshSync(true);
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  运行校验
                </ActionButton>
              </>
            }
            flush
          >
            {checkResult ? (
              <SettingRow title="最近校验结果">
                <StatusBadge
                  tone={(syncData?.diagnostics.length ?? 0) > 0 ? "warn" : "ok"}
                  label={checkResult}
                />
              </SettingRow>
            ) : null}
            {CONFIG_LAYERS.map((layer) => {
              const errCount = diagByLayer.get(layer.id) ?? 0;
              const winCount = explainedByLayer.get(layer.id) ?? 0;
              return (
                <SettingRow
                  key={layer.id}
                  title={
                    <span className="toolbar-row">
                      <Tooltip label={`叠加优先级：builtin < sync < user < projects < local（当前层生效 ${winCount} 项）`}>
                        <span className="slot-role-pill">{layer.id}</span>
                      </Tooltip>
                      <strong>{layer.label}</strong>
                    </span>
                  }
                  description={`${layer.desc}${winCount > 0 ? ` · 当前生效 ${winCount} 项` : ""}`}
                >
                  <StatusBadge
                    tone={errCount > 0 ? "warn" : "ok"}
                    label={errCount > 0 ? `异常 ${errCount}` : "正常"}
                    tooltip={
                      errCount > 0
                        ? `${layer.label}层发现 ${errCount} 项语法或 Schema 校验问题`
                        : `${layer.label}层 TOML 配置校验正常`
                    }
                  />
                </SettingRow>
              );
            })}
            {(syncData?.diagnostics ?? []).map((diag, idx) => (
              <SettingRow key={idx} title={`${diag.file}:${diag.line}:${diag.column}`} description={diag.message}>
                <StatusBadge tone="danger" label={diag.layer} />
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    void store
                      .openWithWinc(diag.file, diag.line, diag.column)
                      .catch((e) => setLocalError(classifyError(e as Error)))
                  }
                >
                  跳至该行
                </ActionButton>
              </SettingRow>
            ))}
          </SurfacePanel>

          {(syncData?.explained ?? []).length > 0 ? (
            <SurfacePanel title="当前生效配置项" flush>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>配置键</th>
                    <th className="col-center">生效层</th>
                    <th>生效值</th>
                    <th>来源文件</th>
                  </tr>
                </thead>
                <tbody>
                  {(syncData?.explained ?? []).slice(0, 18).map((ex) => {
                    const sourceTooltip = `生效来源：${ex.winning_layer} 层 · ${ex.winning_file}`;
                    const rawValueTooltip =
                      typeof ex.effective === "object" && ex.effective !== null
                        ? JSON.stringify(ex.effective)
                        : typeof ex.effective === "string" && ex.effective.length > 48
                          ? ex.effective
                          : undefined;
                    return (
                      <tr key={ex.key}>
                        <td>
                          <Tooltip label={sourceTooltip}>
                            <span style={{ display: "inline-flex" }}>
                              <CopyPill value={ex.key} />
                            </span>
                          </Tooltip>
                        </td>
                        <td className="col-center">
                          <Tooltip label={sourceTooltip}>
                            <span className="slot-role-pill">{ex.winning_layer}</span>
                          </Tooltip>
                        </td>
                        <td>
                          <Tooltip label={rawValueTooltip}>
                            <code className="inline-code-pill">
                              {formatEffectiveValue(ex.effective)}
                            </code>
                          </Tooltip>
                        </td>
                        <td>
                          <Tooltip label={sourceTooltip}>
                            <span style={{ display: "inline-flex" }}>
                              <PathChip path={ex.winning_file} maxChars={36} />
                            </span>
                          </Tooltip>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </SurfacePanel>
          ) : null}

          {store.ignoredPatterns.length > 0 ? (
            <SurfacePanel title="未登记进程忽略规则" flush>
              {store.ignoredPatterns.map((pat) => (
                <SettingRow key={pat} title={<CopyPill value={pat} />} description="已忽略此类未登记进程提醒">
                  <span className="row-hover-actions">
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      busy={busyKey === `ign:${pat}`}
                      onClick={() => {
                        const next = store.ignoredPatterns.filter((x) => x !== pat);
                        setBusyKey(`ign:${pat}`);
                        setLocalError(null);
                        void berthApi
                          .setIgnoredPatterns(next)
                          .then(() => Promise.all([store.refreshSync(false), store.refreshRuntime(true)]))
                          .then(() => store.showToast(`已移除忽略规则 ${pat}`))
                          .catch((e) => setLocalError(classifyError(e as Error)))
                          .finally(() => setBusyKey(null));
                      }}
                    >
                      恢复提醒
                    </ActionButton>
                  </span>
                </SettingRow>
              ))}
            </SurfacePanel>
          ) : null}
        </>
      ) : null}

      {store.envTab === "path" ? (
        <SurfacePanel
          title="PATH 与环境变量"
          actions={
            <>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "cleanPath"}
                onClick={() => {
                  setBusyKey("cleanPath");
                  setLocalError(null);
                  void berthApi
                    .cleanUserPath()
                    .then(() => store.refreshStorage(true))
                    .then(() => store.showToast("已清理用户 PATH 中的重复与失效项"))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                清理用户 PATH
              </ActionButton>
              <ActionButton
                size="sm"
                variant="ghost"
                busy={busyKey === "cleanEnv"}
                onClick={() => {
                  setBusyKey("cleanEnv");
                  setLocalError(null);
                  void berthApi
                    .cleanUserEnvDuplicates()
                    .then(() => store.refreshStorage(true))
                    .then(() => store.showToast("已整理重复环境变量"))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                清理重复变量
              </ActionButton>
            </>
          }
          flush
        >
          {pathIssues.length === 0 ? (
            <EmptyState summary="未发现失效或重复的 PATH 与环境变量项" />
          ) : (
            pathIssues.map((it) => {
              const fullPathDetail = [it.current_path, ...(it.details ?? [])].filter(Boolean).join(" · ");
              const descText = (it.details ?? []).join(" · ") || it.current_path;
              return (
                <SettingRow
                  key={it.id}
                  title={it.label}
                  description={
                    descText ? (
                      <Tooltip label={fullPathDetail || descText}>
                        <span>{descText}</span>
                      </Tooltip>
                    ) : undefined
                  }
                >
                  <StatusBadge
                    tone={it.problem ? "warn" : "ok"}
                    label={it.problem ? "待清理" : "正常"}
                    tooltip={fullPathDetail || undefined}
                  />
                </SettingRow>
              );
            })
          )}
        </SurfacePanel>
      ) : null}

      {store.envTab === "agent" ? (
        <SurfacePanel title="外部 Agent 技能" flush>
          {(syncData?.skills.targets ?? []).length === 0 ? (
            <EmptyState summary="尚未检测到可注入的编码 Agent 目录" />
          ) : (
            (syncData?.skills.targets ?? []).map((target) => {
              const injected = target.state === "injected";
              return (
                <SettingRow
                  key={target.id}
                  title={target.label}
                  description={
                    <Tooltip label={`技能目标路径：${target.target_path}`}>
                      <span style={{ display: "inline-flex" }}>
                        <PathChip path={target.target_path} maxChars={44} />
                      </span>
                    </Tooltip>
                  }
                >
                  <StatusBadge
                    tone={injected ? "ok" : target.state === "conflict" ? "warn" : "neutral"}
                    label={injected ? "已接入" : target.state === "conflict" ? "存在冲突" : "未接入"}
                    tooltip={
                      injected
                        ? `已注入至 ${target.target_path}`
                        : target.state === "conflict"
                          ? `目标位置存在非受管同名文件：${target.target_path}，开启开关将受控覆盖`
                          : `尚未注入至 ${target.target_path}`
                    }
                  />
                  <Switch
                    label={`注入技能到 ${target.label}`}
                    checked={injected}
                    disabled={busyKey === target.id}
                    onChange={(next) => {
                      setBusyKey(target.id);
                      setLocalError(null);
                      const op = next ? berthApi.injectSkill([target.id], true) : berthApi.ejectSkill([target.id]);
                      void op
                        .then(() => store.refreshSync(true))
                        .then(() => store.showToast(next ? `已接入 ${target.label}` : `已移出 ${target.label}`))
                        .catch((e) => setLocalError(classifyError(e as Error)))
                        .finally(() => setBusyKey(null));
                    }}
                  />
                </SettingRow>
              );
            })
          )}
        </SurfacePanel>
      ) : null}
      </div>
    </ViewStage>
  );
}

const POPUP_KINDS: { key: string; label: string; desc?: string }[] = [
  { key: "agent_run", label: "Agent 运行", desc: "自动打开时不抢占前台窗口焦点" },
  { key: "release", label: "一键发版" },
  { key: "clean", label: "空间回收清理" },
  { key: "relocate", label: "目录无损迁移" },
  { key: "deep_scan", label: "深入扫描" },
  { key: "remote", label: "远程命令与配方" },
  { key: "sync", label: "同步与恢复" },
  { key: "service_log", label: "服务实时日志" },
];

/**
 * 一级菜单「设置」工作区（ADR 0021 / 0033）：
 * 6 个页签：外观 / 设备监视条 / 活动与窗口 / 同步与恢复 / 账号 / 启动（全部基于守护进程事件推送，零前端轮询）。
 */
export function SettingsWorkspace({
  appearance,
  themeMode,
  onThemeModeChange,
  onAppearanceChange,
  onWallpaperChange,
}: {
  appearance: Appearance;
  themeMode: "light" | "dark" | "system";
  onThemeModeChange: (m: "light" | "dark" | "system") => void;
  onAppearanceChange: (patch: Partial<Appearance>) => void;
  onWallpaperChange: (file: File | null) => void;
}) {
  const store = useBerthStore();
  const [syncRemoteInput, setSyncRemoteInput] = useState(store.sync?.sync.remote_url ?? "");
  const [syncPreview, setSyncPreview] = useState<SyncPreview | null>(null);
  const [confirmUndoPull, setConfirmUndoPull] = useState(false);
  const [undoPullError, setUndoPullError] = useState<StructuredUIError | null>(null);
  const [busyUndoPull, setBusyUndoPull] = useState(false);
  const [secretOpen, setSecretOpen] = useState(false);
  const [secretName, setSecretName] = useState("");
  const [secretVal, setSecretVal] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [wtRootDraft, setWtRootDraft] = useState(store.sync?.worktree?.root_dir ?? "");
  const [wtCopyDraft, setWtCopyDraft] = useState((store.sync?.worktree?.copy_files ?? [".env", ".env.local", ".env.*.local"]).join(", "));
  const [wtStrideDraft, setWtStrideDraft] = useState(String(store.sync?.worktree?.port_stride ?? 100));
  const [ghCloneRootDraft, setGhCloneRootDraft] = useState(store.sync?.github?.default_clone_root ?? "");
  const [ghStaleDaysDraft, setGhStaleDaysDraft] = useState(String(store.sync?.github?.stale_days ?? 365));

  if (!store.sync && store.settingsTab !== "appearance" && store.settingsTab !== "statusbar") {
    return <SkeletonPanel rows={4} error={store.readErrors.sync} onRetry={() => void store.refreshSync(true)} />;
  }

  const auth = store.githubAuth;
  const policy = store.activityPolicy ?? {
    popup_by_kind: {},
    close_behavior: "tray",
    pin_tool_windows: true,
    remember_geometry: true,
    middle_click_new_window: true,
  };

  const updatePolicy = async (patch: Record<string, unknown>) => {
    setLocalError(null);
    try {
      await berthApi.saveActivityPolicy({ ...policy, ...patch });
      await store.refreshSync(false);
      store.showToast("已保存窗口与活动设置");
    } catch (err) {
      setLocalError(classifyError(err as Error));
    }
  };

  return (
    <ViewStage activeKey={store.settingsTab} className="workspace-stack">
      <div className="workspace-stack">
      <FeedbackBanner error={localError ?? store.readErrors.sync ?? null} onDismiss={() => setLocalError(null)} />

      {store.settingsTab === "appearance" ? (
        <AppearanceControls
          appearance={appearance}
          themeMode={themeMode}
          onThemeModeChange={onThemeModeChange}
          onChange={onAppearanceChange}
          onWallpaper={onWallpaperChange}
        />
      ) : null}

      {store.settingsTab === "statusbar" ? (
        <MonitorSettings
          layout={store.statusLayout}
          appearance={appearance}
          onLayoutChange={store.saveStatusLayout}
          onAppearanceChange={onAppearanceChange}
        />
      ) : null}

      {store.settingsTab === "activity_win" ? (
        <>
          <SurfacePanel title="按操作类型设置自动开窗策略" flush>
            {POPUP_KINDS.map((item) => {
              const cur = (policy.popup_by_kind?.[item.key] as "merged" | "separate" | "record") || "merged";
              return (
                <SettingRow key={item.key} title={item.label} description={item.desc}>
                  <SegmentedPicker
                    ariaLabel={`${item.label}弹窗策略`}
                    value={cur}
                    onChange={(mode) => {
                      void updatePolicy({
                        popup_by_kind: { ...policy.popup_by_kind, [item.key]: mode },
                      });
                    }}
                    options={[
                      { value: "merged", label: "合并到活动窗口" },
                      { value: "separate", label: "独立窗口" },
                      { value: "record", label: "仅记录" },
                    ]}
                  />
                </SettingRow>
              );
            })}
          </SurfacePanel>

          <SurfacePanel title="窗口行为" flush>
            <SettingRow title="关闭主窗口时">
              <SegmentedPicker
                ariaLabel="关闭主窗口行为"
                value={(policy.close_behavior as "tray" | "quit") || "tray"}
                onChange={(close_behavior) => void updatePolicy({ close_behavior })}
                options={[
                  { value: "tray", label: "隐藏到托盘" },
                  { value: "quit", label: "退出" },
                ]}
              />
            </SettingRow>
            <SettingRow title="工具窗口默认置顶" description="实时日志、迷你任务管理器与独立任务窗口">
              <Switch
                label="工具窗口默认置顶"
                checked={policy.pin_tool_windows}
                onChange={(pin_tool_windows) => void updatePolicy({ pin_tool_windows })}
              />
            </SettingRow>
            <SettingRow title="记住每种窗口的大小和位置">
              <Switch
                label="记住每种窗口的大小和位置"
                checked={policy.remember_geometry}
                onChange={(remember_geometry) => void updatePolicy({ remember_geometry })}
              />
            </SettingRow>
            <SettingRow title="中键点击在新窗口打开" description="项目卡、主机卡与日志按钮">
              <Switch
                label="中键点击在新窗口打开"
                checked={policy.middle_click_new_window}
                onChange={(middle_click_new_window) => void updatePolicy({ middle_click_new_window })}
              />
            </SettingRow>
          </SurfacePanel>
        </>
      ) : null}

      {store.settingsTab === "sync" ? (
        <>
          <SurfacePanel title="跨设备配置同步" flush>
            <SettingRow
              title="同步仓库"
              description={
                store.sync?.sync.remote_url ? <CopyPill value={store.sync.sync.remote_url} /> : "尚未绑定远端私有同步仓库"
              }
            >
              {store.sync?.sync.initialized ? (
                <>
                  <StatusBadge
                    tone={store.sync.sync.behind > 0 ? "warn" : "ok"}
                    label={`领先 ${store.sync.sync.ahead} · 落后 ${store.sync.sync.behind}`}
                    tooltip={`远端分支：${store.sync.sync.branch || "main"}${store.sync.sync.remote_url ? ` · ${store.sync.sync.remote_url}` : ""}`}
                  />
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    title={
                      auth && auth.state !== "authorized"
                        ? "当前未连接 GitHub 账号；若使用 HTTPS 私有仓请先前往「账号」页授权"
                        : "拉取远端同步仓库提交并预览配置差异"
                    }
                    onClick={() => {
                      setLocalError(null);
                      void berthApi
                        .previewSync("pull")
                        .then(setSyncPreview)
                        .catch((e) => setLocalError(classifyError(e as Error)));
                    }}
                  >
                    拉取预览
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="primary"
                    title={
                      auth && auth.state !== "authorized"
                        ? "当前未连接 GitHub 账号；若使用 HTTPS 私有仓请先前往「账号」页授权"
                        : "对比本机跨端层配置改动并推送到远端仓库"
                    }
                    onClick={() => {
                      setLocalError(null);
                      void berthApi
                        .previewSync("push")
                        .then(setSyncPreview)
                        .catch((e) => setLocalError(classifyError(e as Error)));
                    }}
                  >
                    推送本机改动
                  </ActionButton>
                  {store.sync.sync.can_undo !== false || Boolean(syncPreview?.can_undo) ? (
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setUndoPullError(null);
                        setConfirmUndoPull(true);
                      }}
                    >
                      撤销上次拉取
                    </ActionButton>
                  ) : null}
                </>
              ) : (
                <div className="toolbar-row">
                  <TextField
                    type="text"
                    aria-label="同步仓库名称"
                    placeholder="owner/berth-state"
                    value={syncRemoteInput}
                    onChange={(e) => setSyncRemoteInput(e.target.value)}
                  />
                  <ActionButton
                    size="sm"
                    variant="primary"
                    disabled={!syncRemoteInput.trim()}
                    disabledReason={
                      !syncRemoteInput.trim()
                        ? auth?.state !== "authorized"
                          ? "请先输入远端同步仓库（如 owner/berth-state），私有仓需在「账号」页授权 GitHub"
                          : "请先输入远端私有同步仓库名称（如 owner/berth-state）"
                        : undefined
                    }
                    onClick={() => {
                      setLocalError(null);
                      void berthApi
                        .syncInit(syncRemoteInput.trim())
                        .then(() => store.refreshSync(true))
                        .then(() => store.showToast("已初始化同步仓库"))
                        .catch((e) => setLocalError(classifyError(e as Error)));
                    }}
                  >
                    绑定仓库
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    disabled
                    disabledReason={
                      auth?.state !== "authorized"
                        ? "尚未初始化同步仓库，且未完成 GitHub 账号授权"
                        : "尚未初始化同步仓库，请先绑定远端私有仓库"
                    }
                  >
                    拉取预览
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    disabled
                    disabledReason={
                      auth?.state !== "authorized"
                        ? "尚未初始化同步仓库，且未完成 GitHub 账号授权"
                        : "尚未初始化同步仓库，请先绑定远端私有仓库"
                    }
                  >
                    推送本机改动
                  </ActionButton>
                </div>
              )}
            </SettingRow>
            {syncPreview ? (
              <div className="sunken-groove" aria-label="同步变更明细">
                {syncPreview.changes.length === 0 ? (
                  <div className="groove-row">
                    <span className="collection-note">远端与本机无差异</span>
                  </div>
                ) : (
                  syncPreview.changes.map((ch) => (
                    <div key={`${ch.kind}:${ch.path}`} className="groove-row">
                      <PathChip path={ch.path} maxChars={56} />
                      <StatusBadge
                        tone={ch.kind === "deleted" ? "danger" : ch.kind === "added" ? "ok" : "info"}
                        label={ch.kind === "added" ? "新增" : ch.kind === "deleted" ? "删除" : "修改"}
                      />
                    </div>
                  ))
                )}
              </div>
            ) : null}
            <InlineConfirmRow
              open={Boolean(syncPreview)}
              danger={false}
              message={
                syncPreview
                  ? `预览完成：共 ${syncPreview.changes.length} 个配置文件变更，摘要 ${syncPreview.digest.slice(0, 10)}`
                  : ""
              }
              confirmLabel={syncPreview?.direction === "pull" ? "确认拉取合并" : "确认推送远端"}
              onConfirm={() => {
                if (!syncPreview) return;
                const d: SyncDirection = syncPreview.direction;
                const dig = syncPreview.digest;
                setLocalError(null);
                void berthApi
                  .startSync(d, dig, true)
                  .then((run) => {
                    setSyncPreview(null);
                    return actionApi.show(run.run_id);
                  })
                  .catch((e) => setLocalError(classifyError(e as Error)));
              }}
              onCancel={() => setSyncPreview(null)}
            />
            <ConfirmDialog
              open={confirmUndoPull}
              danger
              title="撤销上次拉取"
              items={store.sync?.sync.branch ? [`同步分支：${store.sync.sync.branch}`] : []}
              consequence="将同步仓库回退到上次拉取合并前的提交记录，并重新加载本机配置。"
              confirmLabel="确认撤销"
              busy={busyUndoPull}
              error={undoPullError}
              onCancel={() => {
                setConfirmUndoPull(false);
                setUndoPullError(null);
              }}
              onConfirm={() => {
                setBusyUndoPull(true);
                setUndoPullError(null);
                void berthApi
                  .undoSyncPull()
                  .then(async () => {
                    setConfirmUndoPull(false);
                    setSyncPreview(null);
                    await store.refreshSync(true);
                    store.showToast("已撤销上次同步拉取");
                  })
                  .catch((err) => setUndoPullError(classifyError(err as Error)))
                  .finally(() => setBusyUndoPull(false));
              }}
            />
            <SettingRow title="GitHub 授权与钥匙串密钥">
              <ActionButton size="sm" variant="ghost" onClick={() => store.setSettingsTab("accounts")}>
                前往账号页 →
              </ActionButton>
            </SettingRow>
          </SurfacePanel>

          <SurfacePanel
            title="新设备一键恢复流水线"
            actions={
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "restore"}
                onClick={() => {
                  setBusyKey("restore");
                  setLocalError(null);
                  void berthApi
                    .startRestore(true)
                    .then((run) => actionApi.show(run.run_id))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                执行恢复
              </ActionButton>
            }
            flush
          >
            {(store.sync?.restore_plan.stages ?? []).length > 0 ? (
              <div style={{ padding: "var(--space-3)" }}>
                <RestorePipelineGraph stages={store.sync?.restore_plan.stages ?? []} />
              </div>
            ) : null}
            {(store.sync?.restore_plan.stages ?? []).map((st) => (
              <SettingRow key={st.id} title={st.label} description={st.detail}>
                <StatusBadge
                  tone={st.status === "done" || st.status === "ready" ? "ok" : st.status === "failed" ? "danger" : "neutral"}
                  label={restoreStageStatusLabel(st.status)}
                />
              </SettingRow>
            ))}
          </SurfacePanel>
        </>
      ) : null}

      {store.settingsTab === "accounts" ? (
        <>
          <SurfacePanel title="平台账号与源认证" flush>
            <SettingRow
              title="GitHub"
              description={
                auth?.state === "authorized"
                  ? `已连接 @${auth.username ?? ""}`
                  : "用于配置同步、私有仓克隆与远端仓库管理"
              }
            >
              {auth?.state === "authorized" ? (
                <StatusBadge
                  tone="ok"
                  label={`已连接${auth.has_delete_scope ? " · 含删除权限" : ""}`}
                />
              ) : (
                <TagPill tone="muted" label="未授权" />
              )}
              {auth?.has_delete_scope ? (
                <ActionButton
                  size="sm"
                  variant="ghost"
                  busy={busyKey === "revokeDelScope"}
                  onClick={() => {
                    setBusyKey("revokeDelScope");
                    setLocalError(null);
                    void berthApi
                      .revokeGitHubDeleteScope()
                      .then(() => store.refreshGitHubAuth())
                      .then(() => store.showToast("已收回 GitHub 远端删除权限"))
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  收回删除权限
                </ActionButton>
              ) : null}
            </SettingRow>
            <GitHubDeviceAuth
              purpose="login"
              session={auth?.device_flow}
              idleText={auth?.state === "authorized" ? "需要换账号或令牌失效时，可以重新获取授权码" : "尚未授权，获取授权码后在浏览器完成登录"}
              startLabel={auth?.state === "authorized" ? "重新授权" : "获取授权码"}
              onStart={() => store.startGitHubDeviceAuth("login")}
              onCancel={store.cancelGitHubDeviceAuth}
            />
          </SurfacePanel>

          <SurfacePanel
            title="系统钥匙串凭据"
            actions={
              <ActionButton
                size="sm"
                variant={secretOpen ? "ghost" : "primary"}
                expanded={secretOpen}
                onClick={() => setSecretOpen((v) => !v)}
              >
                {secretOpen ? "收起" : "+ 存入凭据"}
              </ActionButton>
            }
            flush
          >
            <InlineCollapse open={secretOpen}>
              <div style={{ padding: "var(--space-3)" }} className="toolbar-row">
                <TextField
                  type="text"
                  aria-label="密钥引用名称"
                  placeholder="密钥引用名（如 ssh:prod-web 或 token:openai）"
                  value={secretName}
                  onChange={(e) => setSecretName(e.target.value)}
                  style={{ flex: 1 }}
                />
                <TextField
                  type="password"
                  aria-label="密钥内容"
                  placeholder="密钥或密码值"
                  value={secretVal}
                  onChange={(e) => setSecretVal(e.target.value)}
                  style={{ flex: 1 }}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "saveSecret"}
                  disabled={!secretName.trim() || !secretVal}
                  disabledReason={!secretName.trim() ? "请填写密钥引用名称" : !secretVal ? "请填写密钥或密码内容" : undefined}
                  onClick={() => {
                    setBusyKey("saveSecret");
                    setLocalError(null);
                    void berthApi
                      .setKeyringSecret(secretName.trim(), secretVal)
                      .then(() => {
                        setSecretName("");
                        setSecretVal("");
                        setSecretOpen(false);
                        store.showToast("已安全存入系统钥匙串");
                        return store.refreshSync(true);
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  存入钥匙串
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setSecretOpen(false);
                    setSecretName("");
                    setSecretVal("");
                  }}
                >
                  取消
                </ActionButton>
              </div>
            </InlineCollapse>
            {(store.sync?.sync.secrets ?? []).length === 0 && !secretOpen ? (
              <EmptyState summary="尚未登记系统钥匙串凭据" />
            ) : (
              (store.sync?.sync.secrets ?? []).map((sec) => (
                <SettingRow
                  key={sec.secret_name}
                  title={<CopyPill value={sec.secret_name} />}
                  description={`引用方：${sec.used_by.join(", ") || "手动登记"}`}
                >
                  <StatusBadge tone={sec.present ? "ok" : "warn"} label={sec.present ? "钥匙串已就绪" : "本机待补填"} />
                </SettingRow>
              ))
            )}
          </SurfacePanel>
        </>
      ) : null}

      {store.settingsTab === "startup" ? (
        <div className="workspace-stack">
          <SurfacePanel title="启动与本机数据" flush>
            <SettingRow title="开机自动启动 Berth" description="登录后静默驻留托盘">
              <Switch
                label="开机自动启动 Berth"
                checked={Boolean(store.autostart)}
                onChange={(next) => {
                  setLocalError(null);
                  void berthApi
                    .saveAutostart(next)
                    .then(() => {
                      store.setAutostartState(next);
                      store.showToast("已更新开机启动设置");
                    })
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              />
            </SettingRow>
            <SettingRow
              title="配置与同步目录"
              description={store.sync?.sync.sync_dir ? <PathChip path={store.sync.sync.sync_dir} /> : "默认本机数据目录"}
            >
              {store.sync?.sync.sync_dir ? (
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setLocalError(null);
                    void berthApi
                      .openDirectory(store.sync!.sync.sync_dir)
                      .catch((e) => setLocalError(classifyError(e as Error)));
                  }}
                >
                  打开目录
                </ActionButton>
              ) : null}
            </SettingRow>
            <SettingRow title="配置热重载与校验" description="重新扫描配置文件与本地插件并立即生效">
              <ActionButton
                size="sm"
                variant="secondary"
                icon="refresh"
                busy={busyKey === "reloadConfigs"}
                onClick={() => {
                  setBusyKey("reloadConfigs");
                  setLocalError(null);
                  void berthApi
                    .reloadAllConfigs()
                    .then((diags) =>
                      Promise.all([store.refreshSync(true), store.refreshFleet(true)]).then(() => {
                        if (diags.length > 0) {
                          store.showToast(`已重载配置，发现 ${diags.length} 条诊断`);
                        } else {
                          store.showToast("已重新加载全部配置，校验通过");
                        }
                      }),
                    )
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                重新加载配置
              </ActionButton>
            </SettingRow>
            <SettingRow title="配置校验 Schema">
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  setLocalError(null);
                  void berthApi
                    .exportSchema("rules")
                    .then((s) => navigator.clipboard.writeText(s))
                    .then(() => store.showToast("已复制规则 Schema 到剪贴板"))
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              >
                复制规则 Schema
              </ActionButton>
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  setLocalError(null);
                  void berthApi
                    .exportSchema("project")
                    .then((s) => navigator.clipboard.writeText(s))
                    .then(() => store.showToast("已复制项目 Schema 到剪贴板"))
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              >
                复制项目 Schema
              </ActionButton>
            </SettingRow>
          </SurfacePanel>

          <SurfacePanel title="受管 Worktree 与 GitHub 偏好" flush>
            <SettingRow title="启用受管 Worktree 纳管" description="默认收纳到同盘 .berth-worktrees/<project>/<slug>">
              <Switch
                label="启用受管 Worktree 纳管"
                checked={store.sync?.worktree?.enabled ?? true}
                onChange={(next) => {
                  setLocalError(null);
                  void berthApi
                    .saveWorktreePolicy({ ...(store.sync?.worktree ?? {}), enabled: next })
                    .then(() => store.refreshSync(true))
                    .then(() => store.showToast("已保存 Worktree 开关"))
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              />
            </SettingRow>
            <SettingRow title="检测并提示野 Worktree" description="标记 Agent 在受管目录外创建的未纳管工作树">
              <Switch
                label="检测并提示野 Worktree"
                checked={store.sync?.worktree?.detect_unmanaged ?? true}
                onChange={(next) => {
                  setLocalError(null);
                  void berthApi
                    .saveWorktreePolicy({ ...(store.sync?.worktree ?? {}), detect_unmanaged: next })
                    .then(() => store.refreshSync(true))
                    .then(() => store.showToast("已更新野 Worktree 检测开关"))
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              />
            </SettingRow>
            <SettingRow title="全局 Worktree 存放根（留空则同盘兄弟目录）" description="建议与项目位于同一 SSD 分区以启用同盘联接">
              <DirectoryPicker
                value={wtRootDraft}
                onChange={setWtRootDraft}
                placeholder="默认 <主目录父目录>/.berth-worktrees"
                title="选择 Worktree 根目录"
              />
            </SettingRow>
            <SettingRow title="默认继承复制文件（逗号分隔）" description="创建 Worktree 时自动从主工作区复制">
              <TextField
                aria-label="默认继承复制文件"
                value={wtCopyDraft}
                onChange={(e) => setWtCopyDraft(e.target.value)}
                placeholder=".env, .env.local, .env.*.local"
              />
            </SettingRow>
            <SettingRow title="端口槽位步长" description="槽位 #N 自动叠加 N × 步长">
              <div className="toolbar-row">
                <TextField
                  aria-label="端口槽位步长"
                  value={wtStrideDraft}
                  onChange={(e) => setWtStrideDraft(e.target.value)}
                  placeholder="100"
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "saveWtPolicy"}
                  onClick={() => {
                    const stride = Number.parseInt(wtStrideDraft, 10);
                    const copyFiles = wtCopyDraft
                      .split(/[,，\n]+/)
                      .map((s) => s.trim())
                      .filter(Boolean);
                    setBusyKey("saveWtPolicy");
                    setLocalError(null);
                    void berthApi
                      .saveWorktreePolicy({
                        enabled: store.sync?.worktree?.enabled ?? true,
                        detect_unmanaged: store.sync?.worktree?.detect_unmanaged ?? true,
                        root_dir: wtRootDraft.trim(),
                        copy_files: copyFiles.length > 0 ? copyFiles : [".env", ".env.local", ".env.*.local"],
                        port_stride: Number.isInteger(stride) && stride > 0 ? stride : 100,
                      })
                      .then(() => store.refreshSync(true))
                      .then(() => store.showToast("已保存受管 Worktree 默认策略"))
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  保存 Worktree 策略
                </ActionButton>
              </div>
            </SettingRow>
            <SettingRow title="GitHub 默认克隆父目录" description="在远端/星标仓库点「克隆」时自动填入">
              <DirectoryPicker
                value={ghCloneRootDraft}
                onChange={setGhCloneRootDraft}
                placeholder="选择默认克隆父目录…"
                title="选择默认克隆父目录"
              />
            </SettingRow>
            <SettingRow title="星标陈旧阈值（天）" description="超过该天数未更新的星标仓库归入「长期未更新」">
              <div className="toolbar-row">
                <TextField
                  aria-label="星标陈旧阈值天数"
                  value={ghStaleDaysDraft}
                  onChange={(e) => setGhStaleDaysDraft(e.target.value)}
                  placeholder="365"
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "saveGhPolicy"}
                  onClick={() => {
                    const days = Number.parseInt(ghStaleDaysDraft, 10);
                    setBusyKey("saveGhPolicy");
                    setLocalError(null);
                    void berthApi
                      .saveGitHubPolicy({
                        default_clone_root: ghCloneRootDraft.trim(),
                        stale_days: Number.isInteger(days) && days > 0 ? days : 365,
                      })
                      .then(() => store.refreshSync(true))
                      .then(() => store.showToast("已保存 GitHub 仓库偏好"))
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  保存 GitHub 偏好
                </ActionButton>
              </div>
            </SettingRow>
          </SurfacePanel>
        </div>
      ) : null}
      </div>
    </ViewStage>
  );
}
