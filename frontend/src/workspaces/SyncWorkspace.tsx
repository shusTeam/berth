import { useEffect, useState } from "react";
import { actionApi, berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../api/client";
import type { Appearance, MacPermissionsSnapshot, SyncDirection, SyncPreview, UpdaterChannel, UpdaterSnapshot } from "../api/types";
import { t as translate, useI18n, type LocalePref } from "../i18n";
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

function getConfigLayers() {
  return [
    { id: "builtin", label: translate("settings.env.layer.builtin.label"), desc: translate("settings.env.layer.builtin.desc") },
    { id: "sync", label: translate("settings.env.layer.sync.label"), desc: translate("settings.env.layer.sync.desc") },
    { id: "user", label: translate("settings.env.layer.user.label"), desc: translate("settings.env.layer.user.desc") },
    { id: "projects", label: translate("settings.env.layer.projects.label"), desc: translate("settings.env.layer.projects.desc") },
    { id: "local", label: translate("settings.env.layer.local.label"), desc: translate("settings.env.layer.local.desc") },
  ] as const;
}

/**
 * 一级菜单「维护 · 开发环境」工作区（ADR 0020 / 0030）：
 * 子页签：工具链 / 环境规则（5 层 TOML + .berth/ 校验 + 忽略规则）/ PATH 与变量 / Agent。
 */
function restoreStageStatusLabel(status: string): string {
  switch (status) {
    case "done":
      return translate("settings.env.restore.done");
    case "ready":
      return translate("settings.env.restore.ready");
    case "skipped":
      return translate("settings.env.restore.skipped");
    case "failed":
      return translate("settings.env.restore.failed");
    default:
      return translate("settings.env.restore.pending");
  }
}

function formatEffectiveValue(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (Array.isArray(v)) return translate("settings.env.itemCount", { count: v.length });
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
  const { t } = useI18n();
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
          title={t("settings.env.toolchainsPanel")}
          actions={
            <ActionButton
              size="sm"
              variant={installOpen ? "ghost" : "primary"}
              expanded={installOpen}
              onClick={() => setInstallOpen((v) => !v)}
            >
              {installOpen ? t("settings.common.collapse") : t("settings.env.installVersionBtn")}
            </ActionButton>
          }
          flush
        >
          <InlineCollapse open={installOpen}>
            <div style={{ padding: "var(--space-3)" }} className="toolbar-row">
              <TextField
                type="text"
                aria-label={t("settings.env.runtimeSpecAria")}
                placeholder={t("settings.env.runtimeSpecPlaceholder")}
                value={installSpec}
                onChange={(e) => setInstallSpec(e.target.value)}
                style={{ flex: 1 }}
              />
              <ActionButton
                size="sm"
                variant="primary"
                disabled={!installSpec.trim()}
                disabledReason={!installSpec.trim() ? t("settings.env.runtimeSpecRequired") : undefined}
                busy={busyKey === "miseInstall"}
                onClick={() => {
                  setBusyKey("miseInstall");
                  setLocalError(null);
                  void berthApi
                    .miseInstall(installSpec.trim())
                    .then(() => {
                      setInstallSpec("");
                      setInstallOpen(false);
                      store.showToast(t("settings.env.toastRuntimeInstalled"));
                      return store.refreshStorage(true);
                    })
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {t("settings.env.confirmInstall")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  setInstallOpen(false);
                  setInstallSpec("");
                }}
              >
                {t("settings.common.cancel")}
              </ActionButton>
            </div>
          </InlineCollapse>
          {toolchains.length === 0 ? (
            <InlineActivity label={t("settings.env.probingToolchains")} />
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t("settings.env.colTool")}</th>
                  <th>{t("settings.env.colInstalled")}</th>
                  <th className="col-center">{t("settings.env.colGlobal")}</th>
                  <th>{t("settings.env.colMediaPath")}</th>
                  <th className="col-actions">{t("settings.env.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {toolchains.map((tc) => (
                  <tr key={tc.id}>
                    <td><strong>{tc.id}</strong></td>
                    <td>
                      {tc.installed ? (
                        <span className="tabular-nums">{tc.version || t("settings.env.installed")}</span>
                      ) : (
                        <TagPill tone="muted" label={t("settings.env.notInstalled")} />
                      )}
                    </td>
                    <td className="col-center">
                      {tc.installed ? (
                        <span className="slot-role-pill tabular-nums">{tc.version || t("settings.env.default")}</span>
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
                                ? t("settings.env.hddWarning")
                                : t("settings.env.storageMedia", { media: tc.media.toUpperCase() })
                            }
                          >
                            <span className="slot-role-pill">{tc.media.toUpperCase()}</span>
                          </Tooltip>
                        ) : null}
                        {tc.active_path ? (
                          <Tooltip label={t("settings.env.execPathTip", { path: tc.active_path })}>
                            <span style={{ display: "inline-flex" }}>
                              <PathChip path={tc.active_path} maxChars={38} />
                            </span>
                          </Tooltip>
                        ) : (
                          <span className="collection-note">{t("settings.env.notDetectedLocally")}</span>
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
                                  .then(() => store.showToast(t("settings.env.toastGlobalSwitched", { id: tc.id })))
                                  .catch((e) => setLocalError(classifyError(e as Error)))
                                  .finally(() => setBusyKey(null));
                              }}
                            >
                              {t("settings.env.setGlobal")}
                            </ActionButton>
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setInstallSpec(`${tc.id}@`);
                                setInstallOpen(true);
                              }}
                            >
                              {t("settings.env.addVersion")}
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
                                .then(() => store.showToast(t("settings.env.toastToolInstalled", { id: tc.id })))
                                .catch((e) => setLocalError(classifyError(e as Error)))
                                .finally(() => setBusyKey(null));
                            }}
                          >
                            {t("settings.common.install")}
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
            title={t("settings.env.rulesPanel")}
            actions={
              <>
                <FilePicker
                  label={t("settings.env.importRulesBtn")}
                  accept=".toml"
                  onPick={(file) => {
                    setLocalError(null);
                    void file
                      .text()
                      .then((raw) => berthApi.importRules(file.name, raw))
                      .then(() => store.refreshSync(true))
                      .then(() => store.showToast(t("settings.env.toastRulesImported", { name: file.name })))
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
                            ? t("settings.env.checkPassed")
                            : t("settings.env.checkIssues", { count: diags.length }),
                        );
                        return store.refreshSync(true);
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("settings.env.runCheck")}
                </ActionButton>
              </>
            }
            flush
          >
            {checkResult ? (
              <SettingRow title={t("settings.env.lastCheckResult")}>
                <StatusBadge
                  tone={(syncData?.diagnostics.length ?? 0) > 0 ? "warn" : "ok"}
                  label={checkResult}
                />
              </SettingRow>
            ) : null}
            {getConfigLayers().map((layer) => {
              const errCount = diagByLayer.get(layer.id) ?? 0;
              const winCount = explainedByLayer.get(layer.id) ?? 0;
              return (
                <SettingRow
                  key={layer.id}
                  title={
                    <span className="toolbar-row">
                      <Tooltip label={t("settings.env.layerOrderTip", { count: winCount })}>
                        <span className="slot-role-pill">{layer.id}</span>
                      </Tooltip>
                      <strong>{layer.label}</strong>
                    </span>
                  }
                  description={
                    winCount > 0
                      ? t("settings.env.layerDescActive", { desc: layer.desc, count: winCount })
                      : layer.desc
                  }
                >
                  <StatusBadge
                    tone={errCount > 0 ? "warn" : "ok"}
                    label={errCount > 0 ? t("settings.env.layerIssuesBadge", { count: errCount }) : t("settings.common.normal")}
                    tooltip={
                      errCount > 0
                        ? t("settings.env.layerIssuesTip", { layer: layer.label, count: errCount })
                        : t("settings.env.layerValidTip", { layer: layer.label })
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
                  {t("settings.env.jumpToLine")}
                </ActionButton>
              </SettingRow>
            ))}
          </SurfacePanel>

          {(syncData?.explained ?? []).length > 0 ? (
            <SurfacePanel title={t("settings.env.effectivePanel")} flush>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>{t("settings.env.colConfigKey")}</th>
                    <th className="col-center">{t("settings.env.colWinningLayer")}</th>
                    <th>{t("settings.env.colEffectiveValue")}</th>
                    <th>{t("settings.env.colSourceFile")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(syncData?.explained ?? []).slice(0, 18).map((ex) => {
                    const sourceTooltip = t("settings.env.effectiveSourceTip", {
                      layer: ex.winning_layer,
                      file: ex.winning_file,
                    });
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
            <SurfacePanel title={t("settings.env.ignoredPanel")} flush>
              {store.ignoredPatterns.map((pat) => (
                <SettingRow key={pat} title={<CopyPill value={pat} />} description={t("settings.env.ignoredDesc")}>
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
                          .then(() => store.showToast(t("settings.env.toastIgnoreRemoved", { pattern: pat })))
                          .catch((e) => setLocalError(classifyError(e as Error)))
                          .finally(() => setBusyKey(null));
                      }}
                    >
                      {t("settings.env.restoreAlerts")}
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
          title={t("settings.env.pathPanel")}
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
                    .then(() => store.showToast(t("settings.env.toastPathCleaned")))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {t("settings.env.cleanPathBtn")}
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
                    .then(() => store.showToast(t("settings.env.toastEnvCleaned")))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {t("settings.env.cleanEnvBtn")}
              </ActionButton>
            </>
          }
          flush
        >
          {pathIssues.length === 0 ? (
            <EmptyState summary={t("settings.env.pathEmpty")} />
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
                    label={it.problem ? t("settings.env.needsCleanup") : t("settings.common.normal")}
                    tooltip={fullPathDetail || undefined}
                  />
                </SettingRow>
              );
            })
          )}
        </SurfacePanel>
      ) : null}

      {store.envTab === "agent" ? (
        <SurfacePanel title={t("settings.env.agentPanel")} flush>
          {(syncData?.skills.targets ?? []).length === 0 ? (
            <EmptyState summary={t("settings.env.agentEmpty")} />
          ) : (
            (syncData?.skills.targets ?? []).map((target) => {
              const injected = target.state === "injected";
              return (
                <SettingRow
                  key={target.id}
                  title={target.label}
                  description={
                    <Tooltip label={t("settings.env.skillTargetTip", { path: target.target_path })}>
                      <span style={{ display: "inline-flex" }}>
                        <PathChip path={target.target_path} maxChars={44} />
                      </span>
                    </Tooltip>
                  }
                >
                  <StatusBadge
                    tone={injected ? "ok" : target.state === "conflict" ? "warn" : "neutral"}
                    label={
                      injected
                        ? t("settings.env.skillInjected")
                        : target.state === "conflict"
                          ? t("settings.env.skillConflict")
                          : t("settings.env.skillNotInjected")
                    }
                    tooltip={
                      injected
                        ? t("settings.env.skillInjectedTip", { path: target.target_path })
                        : target.state === "conflict"
                          ? t("settings.env.skillConflictTip", { path: target.target_path })
                          : t("settings.env.skillNotInjectedTip", { path: target.target_path })
                    }
                  />
                  <Switch
                    label={t("settings.env.injectSwitchLabel", { label: target.label })}
                    checked={injected}
                    disabled={busyKey === target.id}
                    onChange={(next) => {
                      setBusyKey(target.id);
                      setLocalError(null);
                      const op = next ? berthApi.injectSkill([target.id], true) : berthApi.ejectSkill([target.id]);
                      void op
                        .then(() => store.refreshSync(true))
                        .then(() =>
                          store.showToast(
                            t(next ? "settings.env.toastSkillInjected" : "settings.env.toastSkillEjected", {
                              label: target.label,
                            }),
                          ),
                        )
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

function getPopupKinds(): { key: string; label: string; desc?: string }[] {
  return [
    { key: "agent_run", label: translate("settings.activityWin.popup.agent_run"), desc: translate("settings.activityWin.popup.agent_runDesc") },
    { key: "release", label: translate("settings.activityWin.popup.release") },
    { key: "clean", label: translate("settings.activityWin.popup.clean") },
    { key: "relocate", label: translate("settings.activityWin.popup.relocate") },
    { key: "deep_scan", label: translate("settings.activityWin.popup.deep_scan") },
    { key: "remote", label: translate("settings.activityWin.popup.remote") },
    { key: "sync", label: translate("settings.activityWin.popup.sync") },
    { key: "service_log", label: translate("settings.activityWin.popup.service_log") },
  ];
}

/**
 * 一级菜单「设置」工作区（ADR 0021 / 0033）：
 * 6 个页签：外观 / 设备监视条 / 活动与窗口 / 同步与恢复 / 账号 / 启动（全部基于守护进程事件推送，零前端轮询）。
 */
export function SettingsWorkspace({
  appearance,
  themeMode,
  onThemeModeChange,
  localePref,
  onLocalePrefChange,
  onAppearanceChange,
  onWallpaperChange,
}: {
  appearance: Appearance;
  themeMode: "light" | "dark" | "system";
  onThemeModeChange: (m: "light" | "dark" | "system") => void;
  localePref?: LocalePref;
  onLocalePrefChange?: (next: LocalePref) => void;
  onAppearanceChange: (patch: Partial<Appearance>) => void;
  onWallpaperChange: (file: File | null) => void;
}) {
  const { locale, t } = useI18n();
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
  const [updaterSnap, setUpdaterSnap] = useState<UpdaterSnapshot | null>(null);
  const [macPerms, setMacPerms] = useState<MacPermissionsSnapshot | null>(null);

  useEffect(() => {
    let active = true;
    const off = onDesktopEvent<UpdaterSnapshot>("updater:state", (next) => {
      if (active && next) setUpdaterSnap(next);
    });
    if (typeof berthApi.getUpdaterSnapshot === "function") {
      void berthApi
        .getUpdaterSnapshot()
        .then((res) => {
          if (active && res) setUpdaterSnap(res);
        })
        .catch(() => undefined);
    }
    if (typeof berthApi.getMacPermissions === "function") {
      void berthApi
        .getMacPermissions()
        .then((res) => {
          if (active && res) setMacPerms(res);
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
      off();
    };
  }, []);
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
      store.showToast(t("settings.activityWin.toastSaved"));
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
          localePref={localePref}
          onLocalePrefChange={onLocalePrefChange}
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
          <SurfacePanel title={t("settings.activityWin.popupPanel")} flush>
            {getPopupKinds().map((item) => {
              const cur = (policy.popup_by_kind?.[item.key] as "merged" | "separate" | "record") || "merged";
              return (
                <SettingRow key={item.key} title={item.label} description={item.desc}>
                  <SegmentedPicker
                    ariaLabel={t("settings.activityWin.popupPolicyAria", { label: item.label })}
                    value={cur}
                    onChange={(mode) => {
                      void updatePolicy({
                        popup_by_kind: { ...policy.popup_by_kind, [item.key]: mode },
                      });
                    }}
                    options={[
                      { value: "merged", label: t("settings.activityWin.modeMerged") },
                      { value: "separate", label: t("settings.activityWin.modeSeparate") },
                      { value: "record", label: t("settings.activityWin.modeRecord") },
                    ]}
                  />
                </SettingRow>
              );
            })}
          </SurfacePanel>

          <SurfacePanel title={t("settings.activityWin.behaviorPanel")} flush>
            <SettingRow title={t("settings.activityWin.closeRow")}>
              <SegmentedPicker
                ariaLabel={t("settings.activityWin.closeAria")}
                value={(policy.close_behavior as "tray" | "quit") || "tray"}
                onChange={(close_behavior) => void updatePolicy({ close_behavior })}
                options={[
                  { value: "tray", label: t("settings.activityWin.closeTray") },
                  { value: "quit", label: t("settings.activityWin.closeQuit") },
                ]}
              />
            </SettingRow>
            <SettingRow title={t("settings.activityWin.pinTools")} description={t("settings.activityWin.pinToolsDesc")}>
              <Switch
                label={t("settings.activityWin.pinTools")}
                checked={policy.pin_tool_windows}
                onChange={(pin_tool_windows) => void updatePolicy({ pin_tool_windows })}
              />
            </SettingRow>
            <SettingRow title={t("settings.activityWin.rememberGeometry")}>
              <Switch
                label={t("settings.activityWin.rememberGeometry")}
                checked={policy.remember_geometry}
                onChange={(remember_geometry) => void updatePolicy({ remember_geometry })}
              />
            </SettingRow>
            <SettingRow title={t("settings.activityWin.middleClickNewWin")} description={t("settings.activityWin.middleClickNewWinDesc")}>
              <Switch
                label={t("settings.activityWin.middleClickNewWin")}
                checked={policy.middle_click_new_window}
                onChange={(middle_click_new_window) => void updatePolicy({ middle_click_new_window })}
              />
            </SettingRow>
          </SurfacePanel>
        </>
      ) : null}

      {store.settingsTab === "sync" ? (
        <>
          <SurfacePanel title={t("settings.sync.panel")} flush>
            <SettingRow
              title={t("settings.sync.repoRow")}
              description={
                store.sync?.sync.remote_url ? <CopyPill value={store.sync.sync.remote_url} /> : t("settings.sync.repoUnbound")
              }
            >
              {store.sync?.sync.initialized ? (
                <>
                  <StatusBadge
                    tone={store.sync.sync.behind > 0 ? "warn" : "ok"}
                    label={t("settings.sync.aheadBehind", {
                      ahead: store.sync.sync.ahead,
                      behind: store.sync.sync.behind,
                    })}
                    tooltip={
                      store.sync.sync.remote_url
                        ? t("settings.sync.branchUrlTip", {
                            branch: store.sync.sync.branch || "main",
                            url: store.sync.sync.remote_url,
                          })
                        : t("settings.sync.branchTip", { branch: store.sync.sync.branch || "main" })
                    }
                  />
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    title={
                      auth && auth.state !== "authorized"
                        ? t("settings.sync.needGitHubTip")
                        : t("settings.sync.pullTip")
                    }
                    onClick={() => {
                      setLocalError(null);
                      void berthApi
                        .previewSync("pull")
                        .then(setSyncPreview)
                        .catch((e) => setLocalError(classifyError(e as Error)));
                    }}
                  >
                    {t("settings.sync.pullPreviewBtn")}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="primary"
                    title={
                      auth && auth.state !== "authorized"
                        ? t("settings.sync.needGitHubTip")
                        : t("settings.sync.pushTip")
                    }
                    onClick={() => {
                      setLocalError(null);
                      void berthApi
                        .previewSync("push")
                        .then(setSyncPreview)
                        .catch((e) => setLocalError(classifyError(e as Error)));
                    }}
                  >
                    {t("settings.sync.pushBtn")}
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
                      {t("settings.sync.undoPullBtn")}
                    </ActionButton>
                  ) : null}
                </>
              ) : (
                <div className="toolbar-row">
                  <TextField
                    type="text"
                    aria-label={t("settings.sync.repoInputAria")}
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
                          ? t("settings.sync.repoRequiredAuth")
                          : t("settings.sync.repoRequired")
                        : undefined
                    }
                    onClick={() => {
                      setLocalError(null);
                      void berthApi
                        .syncInit(syncRemoteInput.trim())
                        .then(() => store.refreshSync(true))
                        .then(() => store.showToast(t("settings.sync.toastInited")))
                        .catch((e) => setLocalError(classifyError(e as Error)));
                    }}
                  >
                    {t("settings.sync.bindRepoBtn")}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    disabled
                    disabledReason={
                      auth?.state !== "authorized"
                        ? t("settings.sync.notInitedAuth")
                        : t("settings.sync.notInited")
                    }
                  >
                    {t("settings.sync.pullPreviewBtn")}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    disabled
                    disabledReason={
                      auth?.state !== "authorized"
                        ? t("settings.sync.notInitedAuth")
                        : t("settings.sync.notInited")
                    }
                  >
                    {t("settings.sync.pushBtn")}
                  </ActionButton>
                </div>
              )}
            </SettingRow>
            {syncPreview ? (
              <div className="sunken-groove" aria-label={t("settings.sync.changesAria")}>
                {syncPreview.changes.length === 0 ? (
                  <div className="groove-row">
                    <span className="collection-note">{t("settings.sync.noChanges")}</span>
                  </div>
                ) : (
                  syncPreview.changes.map((ch) => (
                    <div key={`${ch.kind}:${ch.path}`} className="groove-row">
                      <PathChip path={ch.path} maxChars={56} />
                      <StatusBadge
                        tone={ch.kind === "deleted" ? "danger" : ch.kind === "added" ? "ok" : "info"}
                        label={
                          ch.kind === "added"
                            ? t("settings.sync.changeAdded")
                            : ch.kind === "deleted"
                              ? t("settings.sync.changeDeleted")
                              : t("settings.sync.changeModified")
                        }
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
                  ? t("settings.sync.previewMsg", {
                      count: syncPreview.changes.length,
                      digest: syncPreview.digest.slice(0, 10),
                    })
                  : ""
              }
              confirmLabel={syncPreview?.direction === "pull" ? t("settings.sync.confirmPull") : t("settings.sync.confirmPush")}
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
              title={t("settings.sync.undoPullBtn")}
              items={store.sync?.sync.branch ? [t("settings.sync.undoDialogBranch", { branch: store.sync.sync.branch })] : []}
              consequence={t("settings.sync.undoDialogConsequence")}
              confirmLabel={t("settings.sync.confirmUndo")}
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
                    store.showToast(t("settings.sync.toastUndone"));
                  })
                  .catch((err) => setUndoPullError(classifyError(err as Error)))
                  .finally(() => setBusyUndoPull(false));
              }}
            />
            <SettingRow title={t("settings.sync.authKeyringRow")}>
              <ActionButton size="sm" variant="ghost" onClick={() => store.setSettingsTab("accounts")}>
                {t("settings.sync.goAccountsBtn")}
              </ActionButton>
            </SettingRow>
          </SurfacePanel>

          <SurfacePanel
            title={t("settings.sync.restorePanel")}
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
                {t("settings.sync.runRestoreBtn")}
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
          <SurfacePanel title={t("settings.accounts.panel")} flush>
            <SettingRow
              title="GitHub"
              description={
                auth?.state === "authorized"
                  ? t("settings.accounts.githubConnectedDesc", { username: auth.username ?? "" })
                  : t("settings.accounts.githubUnboundDesc")
              }
            >
              {auth?.state === "authorized" ? (
                <StatusBadge
                  tone="ok"
                  label={auth.has_delete_scope ? t("settings.accounts.connectedWithDelete") : t("settings.accounts.connected")}
                />
              ) : (
                <TagPill tone="muted" label={t("settings.accounts.unauthorized")} />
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
                      .then(() => store.showToast(t("settings.accounts.toastRevokedDelete")))
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("settings.accounts.revokeDeleteBtn")}
                </ActionButton>
              ) : null}
            </SettingRow>
            <GitHubDeviceAuth
              purpose="login"
              session={auth?.device_flow}
              idleText={auth?.state === "authorized" ? t("settings.accounts.reauthIdle") : t("settings.accounts.unauthIdle")}
              startLabel={auth?.state === "authorized" ? t("settings.accounts.reauthBtn") : t("settings.accounts.authBtn")}
              onStart={() => store.startGitHubDeviceAuth("login")}
              onCancel={store.cancelGitHubDeviceAuth}
            />
          </SurfacePanel>

          <SurfacePanel
            title={t("settings.accounts.keyringPanel")}
            actions={
              <ActionButton
                size="sm"
                variant={secretOpen ? "ghost" : "primary"}
                expanded={secretOpen}
                onClick={() => setSecretOpen((v) => !v)}
              >
                {secretOpen ? t("settings.common.collapse") : t("settings.accounts.addSecretBtn")}
              </ActionButton>
            }
            flush
          >
            <InlineCollapse open={secretOpen}>
              <div style={{ padding: "var(--space-3)" }} className="toolbar-row">
                <TextField
                  type="text"
                  aria-label={t("settings.accounts.secretNameAria")}
                  placeholder={t("settings.accounts.secretNamePlaceholder")}
                  value={secretName}
                  onChange={(e) => setSecretName(e.target.value)}
                  style={{ flex: 1 }}
                />
                <TextField
                  type="password"
                  aria-label={t("settings.accounts.secretValAria")}
                  placeholder={t("settings.accounts.secretValPlaceholder")}
                  value={secretVal}
                  onChange={(e) => setSecretVal(e.target.value)}
                  style={{ flex: 1 }}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "saveSecret"}
                  disabled={!secretName.trim() || !secretVal}
                  disabledReason={
                    !secretName.trim()
                      ? t("settings.accounts.secretNameRequired")
                      : !secretVal
                        ? t("settings.accounts.secretValRequired")
                        : undefined
                  }
                  onClick={() => {
                    setBusyKey("saveSecret");
                    setLocalError(null);
                    void berthApi
                      .setKeyringSecret(secretName.trim(), secretVal)
                      .then(() => {
                        setSecretName("");
                        setSecretVal("");
                        setSecretOpen(false);
                        store.showToast(t("settings.accounts.toastSecretSaved"));
                        return store.refreshSync(true);
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("settings.accounts.saveSecretBtn")}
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
                  {t("settings.common.cancel")}
                </ActionButton>
              </div>
            </InlineCollapse>
            {(store.sync?.sync.secrets ?? []).length === 0 && !secretOpen ? (
              <EmptyState summary={t("settings.accounts.noSecrets")} />
            ) : (
              (store.sync?.sync.secrets ?? []).map((sec) => (
                <SettingRow
                  key={sec.secret_name}
                  title={<CopyPill value={sec.secret_name} />}
                  description={t("settings.accounts.secretUsedBy", {
                    usedBy: sec.used_by.join(", ") || t("settings.accounts.manualEntry"),
                  })}
                >
                  <StatusBadge
                    tone={sec.present ? "ok" : "warn"}
                    label={sec.present ? t("settings.accounts.secretReady") : t("settings.accounts.secretMissing")}
                  />
                </SettingRow>
              ))
            )}
          </SurfacePanel>
        </>
      ) : null}

      {store.settingsTab === "startup" ? (
        <div className="workspace-stack">
          <SurfacePanel title={t("updater.settings.panelTitle")} flush>
            <SettingRow
              title={t("updater.settings.versionRow")}
              description={t("updater.settings.versionDesc", {
                repo: updaterSnap?.repository || "shusTeam/berth",
                channel: updaterSnap?.effective_channel === "rc" ? t("updater.badge.rc") : t("updater.badge.stable"),
                verify: updaterSnap?.has_public_key ? t("updater.badge.signed") : t("updater.badge.digest"),
              })}
            >
              <span className="slot-role-pill tabular-nums">
                v{(updaterSnap?.current_version || "0.1.0-dev").replace(/^v/i, "")}
              </span>
              {updaterSnap?.commit && updaterSnap.commit !== "dev" ? (
                <TagPill tone="muted" label={updaterSnap.commit.slice(0, 8)} />
              ) : null}
              {updaterSnap?.platform ? (
                <TagPill tone="muted" label={`${updaterSnap.platform}/${updaterSnap.arch}`} />
              ) : null}
            </SettingRow>
            <SettingRow title={t("updater.settings.channelRow")} hint={t("updater.settings.channelHint")}>
              <SegmentedPicker<UpdaterChannel>
                ariaLabel={t("updater.settings.channelRow")}
                value={updaterSnap?.prefs.channel ?? "auto"}
                onChange={(channel) => {
                  const base = updaterSnap?.prefs ?? { channel: "auto", auto_check: true };
                  setBusyKey("updaterPrefs");
                  setLocalError(null);
                  void berthApi
                    .setUpdaterPrefs({ ...base, channel })
                    .then((next) => {
                      setUpdaterSnap(next);
                      store.showToast(t("updater.toast.prefsSaved"));
                    })
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
                options={[
                  { value: "auto", label: t("updater.channel.auto") },
                  { value: "stable", label: t("updater.channel.stable") },
                  { value: "rc", label: t("updater.channel.rc") },
                ]}
              />
            </SettingRow>
            <SettingRow title={t("updater.settings.autoCheckRow")} description={t("updater.settings.autoCheckDesc")}>
              <Switch
                label={t("updater.settings.autoCheckRow")}
                checked={updaterSnap ? updaterSnap.prefs.auto_check : true}
                disabled={busyKey === "updaterPrefs"}
                onChange={(auto_check) => {
                  const base = updaterSnap?.prefs ?? { channel: "auto", auto_check: true };
                  setBusyKey("updaterPrefs");
                  setLocalError(null);
                  void berthApi
                    .setUpdaterPrefs({ ...base, auto_check })
                    .then((next) => {
                      setUpdaterSnap(next);
                      store.showToast(t("updater.toast.prefsSaved"));
                    })
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              />
            </SettingRow>
            {updaterSnap?.prefs.skipped_version ? (
              <SettingRow
                title={t("updater.settings.skippedRow")}
                description={t("updater.settings.skippedDesc", { version: `v${updaterSnap.prefs.skipped_version.replace(/^v/i, "")}` })}
              >
                <ActionButton
                  size="sm"
                  busy={busyKey === "clearSkip"}
                  onClick={() => {
                    setBusyKey("clearSkip");
                    setLocalError(null);
                    void berthApi
                      .clearSkippedUpdateVersion()
                      .then((next) => {
                        setUpdaterSnap(next);
                        store.showToast(t("updater.toast.clearedSkip"));
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("updater.action.restoreSkipped")}
                </ActionButton>
              </SettingRow>
            ) : null}
            <SettingRow
              title={t("updater.settings.checkRow")}
              description={t("updater.settings.checkDesc", {
                time: updaterSnap?.prefs.last_checked_at
                  ? new Intl.DateTimeFormat(locale === "en-US" ? "en-US" : "zh-CN", {
                      dateStyle: "medium",
                      timeStyle: "short",
                    }).format(new Date(updaterSnap.prefs.last_checked_at))
                  : t("updater.lastCheckedNever"),
              })}
            >
              <ActionButton
                size="sm"
                icon="external"
                variant="ghost"
                onClick={() => {
                  const url = `https://github.com/${updaterSnap?.repository || "shusTeam/berth"}/releases`;
                  void berthApi.openExternalURL(url).catch((e) => setLocalError(classifyError(e as Error)));
                }}
              >
                {t("updater.settings.releasesBtn")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "checkUpdate" || updaterSnap?.state === "checking"}
                onClick={() => {
                  setBusyKey("checkUpdate");
                  setLocalError(null);
                  void berthApi
                    .checkAppUpdate(true)
                    .then((next) => setUpdaterSnap(next))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {updaterSnap?.state === "available" || updaterSnap?.state === "ready"
                  ? t("updater.action.openWindow")
                  : t("updater.settings.checkBtn")}
              </ActionButton>
            </SettingRow>
            {updaterSnap?.mac_cli.supported ? (
              <SettingRow
                title={t("updater.settings.macCliRow")}
                description={
                  updaterSnap.mac_cli.installed
                    ? t("updater.settings.macCliInstalled", {
                        path: updaterSnap.mac_cli.path || "",
                        target: updaterSnap.mac_cli.target || "",
                      })
                    : t("updater.settings.macCliMissing", {
                        candidate: updaterSnap.mac_cli.candidate || "/usr/local/bin/berth",
                      })
                }
              >
                <ActionButton
                  size="sm"
                  busy={busyKey === "installMacCli"}
                  onClick={() => {
                    setBusyKey("installMacCli");
                    setLocalError(null);
                    void berthApi
                      .installMacCLISymlink()
                      .then((cli) => {
                        setUpdaterSnap((cur) => (cur ? { ...cur, mac_cli: cli } : cur));
                        store.showToast(t("updater.settings.macCliSuccess", { path: cli.path || cli.candidate || "" }));
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {updaterSnap.mac_cli.installed
                    ? t("updater.settings.macCliReinstallBtn")
                    : t("updater.settings.macCliBtn")}
                </ActionButton>
              </SettingRow>
            ) : null}
          </SurfacePanel>

          {macPerms?.supported ? (
            <SurfacePanel
              title={t("updater.macPerms.panelTitle")}
              actions={
                <ActionButton
                  size="sm"
                  icon="refresh"
                  busy={busyKey === "refreshMacPerms"}
                  onClick={() => {
                    setBusyKey("refreshMacPerms");
                    setLocalError(null);
                    void berthApi
                      .getMacPermissions()
                      .then((res) => {
                        if (res) setMacPerms(res);
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("updater.macPerms.refreshBtn")}
                </ActionButton>
              }
              flush
            >
              <SettingRow
                title={t("updater.macPerms.fdaTitle")}
                description={t("updater.macPerms.fdaDesc")}
              >
                <StatusBadge
                  tone={macPerms.full_disk_access ? "ok" : "warn"}
                  label={macPerms.full_disk_access ? t("updater.macPerms.statusGranted") : t("updater.macPerms.statusMissing")}
                />
                <ActionButton
                  size="sm"
                  icon="external"
                  variant={macPerms.full_disk_access ? "ghost" : "primary"}
                  onClick={() => {
                    setLocalError(null);
                    void berthApi.openMacSystemSettings("all_files").catch((e) => setLocalError(classifyError(e as Error)));
                  }}
                >
                  {t("updater.macPerms.openSettingsBtn")}
                </ActionButton>
              </SettingRow>
              <SettingRow
                title={t("updater.macPerms.filesTitle")}
                description={t("updater.macPerms.filesDesc")}
              >
                <StatusBadge tone="neutral" label={t("updater.macPerms.statusOnDemand")} />
                <ActionButton
                  size="sm"
                  icon="external"
                  variant="ghost"
                  onClick={() => {
                    setLocalError(null);
                    void berthApi.openMacSystemSettings("files_and_folders").catch((e) => setLocalError(classifyError(e as Error)));
                  }}
                >
                  {t("updater.macPerms.openSettingsBtn")}
                </ActionButton>
              </SettingRow>
              <SettingRow
                title={t("updater.macPerms.localNetTitle")}
                description={t("updater.macPerms.localNetDesc")}
              >
                <StatusBadge tone="neutral" label={t("updater.macPerms.statusOnDemand")} />
                <ActionButton
                  size="sm"
                  icon="external"
                  variant="ghost"
                  onClick={() => {
                    setLocalError(null);
                    void berthApi.openMacSystemSettings("local_network").catch((e) => setLocalError(classifyError(e as Error)));
                  }}
                >
                  {t("updater.macPerms.openSettingsBtn")}
                </ActionButton>
              </SettingRow>
              <SettingRow
                title={t("updater.macPerms.loginTitle")}
                description={t("updater.macPerms.loginDesc")}
              >
                <StatusBadge
                  tone={macPerms.login_item_enabled ? "ok" : "neutral"}
                  label={macPerms.login_item_enabled ? t("updater.macPerms.statusEnabled") : t("updater.macPerms.statusDisabled")}
                />
                <ActionButton
                  size="sm"
                  icon="external"
                  variant="ghost"
                  onClick={() => {
                    setLocalError(null);
                    void berthApi.openMacSystemSettings("login_items").catch((e) => setLocalError(classifyError(e as Error)));
                  }}
                >
                  {t("updater.macPerms.openSettingsBtn")}
                </ActionButton>
              </SettingRow>
              <SettingRow
                title={t("updater.macPerms.locationTitle")}
                description={
                  macPerms.install_ready
                    ? macPerms.app_bundle_path
                      ? t("updater.macPerms.locationReady", { path: macPerms.app_bundle_path })
                      : t("updater.macPerms.locationReadyFallback")
                    : (macPerms.items?.find((it) => it.key === "app_location")?.detail || t("updater.preflight.blockedFallback"))
                }
              >
                <StatusBadge
                  tone={macPerms.install_ready ? "ok" : "warn"}
                  label={macPerms.install_ready ? t("updater.macPerms.statusGranted") : t("updater.macPerms.statusBlocked")}
                />
                <ActionButton
                  size="sm"
                  icon="external"
                  variant={macPerms.install_ready ? "ghost" : "primary"}
                  onClick={() => {
                    setLocalError(null);
                    void berthApi.openMacSystemSettings("security").catch((e) => setLocalError(classifyError(e as Error)));
                  }}
                >
                  {t("updater.macPerms.openSettingsBtn")}
                </ActionButton>
              </SettingRow>
            </SurfacePanel>
          ) : null}

          <SurfacePanel title={t("settings.startup.localDataPanel")} flush>
            <SettingRow title={t("settings.startup.autostartRow")} description={t("settings.startup.autostartDesc")}>
              <Switch
                label={t("settings.startup.autostartRow")}
                checked={Boolean(store.autostart)}
                onChange={(next) => {
                  setLocalError(null);
                  void berthApi
                    .saveAutostart(next)
                    .then(() => {
                      store.setAutostartState(next);
                      store.showToast(t("settings.startup.toastAutostartSaved"));
                    })
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              />
            </SettingRow>
            <SettingRow
              title={t("settings.startup.syncDirRow")}
              description={store.sync?.sync.sync_dir ? <PathChip path={store.sync.sync.sync_dir} /> : t("settings.startup.defaultDataDir")}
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
                  {t("settings.startup.openDirBtn")}
                </ActionButton>
              ) : null}
            </SettingRow>
            <SettingRow title={t("settings.startup.reloadRow")} description={t("settings.startup.reloadDesc")}>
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
                          store.showToast(t("settings.startup.toastReloadDiags", { count: diags.length }));
                        } else {
                          store.showToast(t("settings.startup.toastReloadOk"));
                        }
                      }),
                    )
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {t("settings.startup.reloadBtn")}
              </ActionButton>
            </SettingRow>
            <SettingRow title={t("settings.startup.schemaRow")}>
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  setLocalError(null);
                  void berthApi
                    .exportSchema("rules")
                    .then((s) => navigator.clipboard.writeText(s))
                    .then(() => store.showToast(t("settings.startup.toastRulesSchemaCopied")))
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              >
                {t("settings.startup.copyRulesSchema")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  setLocalError(null);
                  void berthApi
                    .exportSchema("project")
                    .then((s) => navigator.clipboard.writeText(s))
                    .then(() => store.showToast(t("settings.startup.toastProjectSchemaCopied")))
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              >
                {t("settings.startup.copyProjectSchema")}
              </ActionButton>
            </SettingRow>
          </SurfacePanel>

          <SurfacePanel title={t("settings.startup.wtGithubPanel")} flush>
            <SettingRow title={t("settings.startup.wtEnabledRow")} description={t("settings.startup.wtEnabledDesc")}>
              <Switch
                label={t("settings.startup.wtEnabledRow")}
                checked={store.sync?.worktree?.enabled ?? true}
                onChange={(next) => {
                  setLocalError(null);
                  void berthApi
                    .saveWorktreePolicy({ ...(store.sync?.worktree ?? {}), enabled: next })
                    .then(() => store.refreshSync(true))
                    .then(() => store.showToast(t("settings.startup.toastWtToggle")))
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              />
            </SettingRow>
            <SettingRow title={t("settings.startup.wtDetectRow")} description={t("settings.startup.wtDetectDesc")}>
              <Switch
                label={t("settings.startup.wtDetectRow")}
                checked={store.sync?.worktree?.detect_unmanaged ?? true}
                onChange={(next) => {
                  setLocalError(null);
                  void berthApi
                    .saveWorktreePolicy({ ...(store.sync?.worktree ?? {}), detect_unmanaged: next })
                    .then(() => store.refreshSync(true))
                    .then(() => store.showToast(t("settings.startup.toastWtDetect")))
                    .catch((e) => setLocalError(classifyError(e as Error)));
                }}
              />
            </SettingRow>
            <SettingRow title={t("settings.startup.wtRootRow")} description={t("settings.startup.wtRootDesc")}>
              <DirectoryPicker
                value={wtRootDraft}
                onChange={setWtRootDraft}
                placeholder={t("settings.startup.wtRootPlaceholder")}
                title={t("settings.startup.wtRootTitle")}
              />
            </SettingRow>
            <SettingRow title={t("settings.startup.wtCopyRow")} description={t("settings.startup.wtCopyDesc")}>
              <TextField
                aria-label={t("settings.startup.wtCopyAria")}
                value={wtCopyDraft}
                onChange={(e) => setWtCopyDraft(e.target.value)}
                placeholder=".env, .env.local, .env.*.local"
              />
            </SettingRow>
            <SettingRow title={t("settings.startup.wtStrideRow")} description={t("settings.startup.wtStrideDesc")}>
              <div className="toolbar-row">
                <TextField
                  aria-label={t("settings.startup.wtStrideRow")}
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
                      .then(() => store.showToast(t("settings.startup.toastWtPolicySaved")))
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("settings.startup.saveWtPolicyBtn")}
                </ActionButton>
              </div>
            </SettingRow>
            <SettingRow title={t("settings.startup.ghCloneRootRow")} description={t("settings.startup.ghCloneRootDesc")}>
              <DirectoryPicker
                value={ghCloneRootDraft}
                onChange={setGhCloneRootDraft}
                placeholder={t("settings.startup.ghCloneRootPlaceholder")}
                title={t("settings.startup.ghCloneRootTitle")}
              />
            </SettingRow>
            <SettingRow title={t("settings.startup.ghStaleDaysRow")} description={t("settings.startup.ghStaleDaysDesc")}>
              <div className="toolbar-row">
                <TextField
                  aria-label={t("settings.startup.ghStaleDaysAria")}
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
                      .then(() => store.showToast(t("settings.startup.toastGhPolicySaved")))
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("settings.startup.saveGhPolicyBtn")}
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
