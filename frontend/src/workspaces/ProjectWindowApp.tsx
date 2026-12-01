import { useEffect, useMemo, useRef, useState } from "react";
import { actionApi, berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../api/client";
import type { ActionPreview } from "../api/actions";
import type {
  ManagedServiceView,
  ProjectGateReport,
  ProjectSummary,
  ServiceCandidate,
  ServiceSpecInput,
  UnregisteredService,
} from "../api/types";
import { describeGateStatus, describeService, translateBoundRole, translateGateViolationCode } from "../api/viewModels";
import { serviceControlKey, useBerthStore } from "../state/BerthStore";
import { CopyPill } from "../ui/CopyPill";
import { MorphIcon } from "../ui/MorphIcon";
import { PluginHint } from "../ui/PluginHint";
import { ProjectDatabasePanel } from "../ui/ProjectDatabasePanel";
import { ServiceLogInspector, type LogInspectorTarget } from "../ui/ServiceLogInspector";
import { IconTile, InlineCollapse, Select, SettingRow, Switch, TextField } from "../ui/controls";
import {
  ActionButton,
  CompactWindowBar,
  EmptyState,
  FeedbackBanner,
  IconButton,
  InlineConfirmRow,
  PathChip,
  SegmentedPicker,
  SkeletonPanel,
  StatusBadge,
  SunkenGroove,
  SurfacePanel,
  Tooltip,
} from "../ui/primitives";
import { ProjectActions } from "./ProjectActions";
import { ProjectGitPanel } from "./ProjectGitPanel";

export type ProjectWindowTab = "services" | "git" | "actions" | "release" | "config" | "dbview";

interface ServiceEditorDraft {
  mode: "add" | "edit";
  name: string;
  command: string;
  workingSubdir: string;
  port: string;
  setupCommand: string;
  readyTcp: boolean;
  noActivate: boolean;
  autoRestart: boolean;
}

function normalizeTab(raw?: string | null): ProjectWindowTab | null {
  if (raw === "services" || raw === "git" || raw === "actions" || raw === "release" || raw === "config" || raw === "dbview") {
    return raw;
  }
  if (raw === "worktrees") return "git";
  if (raw === "gate") return "config";
  if (raw === "db") return "dbview";
  return null;
}

function parseFixedPorts(raw: string): number[] {
  return raw
    .split(/[,，\s]+/)
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
}

function parseSetupCommand(raw: string): string[] | undefined {
  const parts = raw
    .split(/[;\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function deriveWorkingSubdir(projectPath: string, workingDir?: string): string {
  if (!workingDir) return "";
  const normProj = projectPath.replace(/[\\/]+$/, "");
  if (workingDir.toLowerCase().startsWith(normProj.toLowerCase())) {
    return workingDir.slice(normProj.length).replace(/^[\\/]+/, "");
  }
  return "";
}

function sanitizeServiceName(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "service";
}

function isReservedPortError(err?: StructuredUIError | null): boolean {
  if (!err) return false;
  return /reserved|保留端口|excludedportrange/i.test(`${err.message} ${err.detail ?? ""}`);
}

function suggestOverridePort(basePort?: number): string {
  if (!basePort || basePort <= 0) return "15173";
  return String(basePort < 20000 ? basePort + 10000 : basePort + 100);
}

function translateWorkloadKind(kind?: string): string {
  switch (kind) {
    case "listener":
      return "监听端口";
    case "worker":
      return "守护进程";
    case "test":
      return "测试监视";
    case "build":
      return "构建监视";
    default:
      return "开发进程";
  }
}

/**
 * 统一项目操作台（右侧上下文具体操作区 & 独立项目工作台窗口 `/?view=project&id=...&tab=...`）：
 * `embedded === true` 时作为主窗口右侧具体操作面板内嵌呈现；
 * `embedded === false` 时保留独立窗口 `CompactWindowBar` 与高分屏分栏布局。
 */
export function ProjectWindowApp({
  projectId,
  initialTab,
  initialTitle,
  embedded = false,
  onTabChange,
}: {
  projectId: string;
  initialTab?: string | null;
  initialTitle?: string | null;
  embedded?: boolean;
  onTabChange?: (tab: ProjectWindowTab) => void;
}) {
  const store = useBerthStore();
  const [tab, setTabState] = useState<ProjectWindowTab>(() => normalizeTab(initialTab) ?? "services");
  const setTab = (next: ProjectWindowTab) => {
    setTabState(next);
    onTabChange?.(next);
  };

  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [savingEditor, setSavingEditor] = useState(false);
  const [openerMenuOpen, setOpenerMenuOpen] = useState(false);
  const [logTarget, setLogTarget] = useState<LogInspectorTarget | null>(null);
  const [candidates, setCandidates] = useState<ServiceCandidate[]>([]);
  const [serviceEditor, setServiceEditor] = useState<ServiceEditorDraft | null>(null);
  const [deleteServiceName, setDeleteServiceName] = useState<string | null>(null);
  const [deleteServiceError, setDeleteServiceError] = useState<StructuredUIError | null>(null);
  const [adoptRestartTarget, setAdoptRestartTarget] = useState<UnregisteredService | null>(null);
  const [adoptRestartError, setAdoptRestartError] = useState<StructuredUIError | null>(null);
  const [overridePortDrafts, setOverridePortDrafts] = useState<Record<string, string>>({});
  const [lastStartAttempt, setLastStartAttempt] = useState<string>("");

  const [relPreview, setRelPreview] = useState<ActionPreview | null>(null);
  const [relHostId, setRelHostId] = useState<string>("");
  const [relTemplateKind, setRelTemplateKind] = useState<string>("systemd_binary");
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [rollbackPath, setRollbackPath] = useState("");
  const [rollbackCmd, setRollbackCmd] = useState("");

  const [gateReport, setGateReport] = useState<ProjectGateReport | null>(null);
  const [gateDraft, setGateDraft] = useState({ previewUrl: "", fixedPorts: "", disallowPortDrift: false });

  const suggestedForRef = useRef<string | null>(null);
  const gateLoadedForRef = useRef<string | null>(null);
  const lastServiceEditorRef = useRef<ServiceEditorDraft | null>(null);
  const lastDeleteServiceNameRef = useRef<string | null>(null);
  const lastAdoptRestartRef = useRef<UnregisteredService | null>(null);

  useEffect(() => {
    if (serviceEditor) lastServiceEditorRef.current = serviceEditor;
  }, [serviceEditor]);

  useEffect(() => {
    if (deleteServiceName) lastDeleteServiceNameRef.current = deleteServiceName;
  }, [deleteServiceName]);

  useEffect(() => {
    if (adoptRestartTarget) lastAdoptRestartRef.current = adoptRestartTarget;
  }, [adoptRestartTarget]);

  useEffect(() => {
    const next = normalizeTab(initialTab);
    if (next) {
      setTabState(next);
    }
  }, [initialTab]);

  // 切换目标项目时重置局部交互态，避免串项目显示旧日志、表单或预演摘要
  useEffect(() => {
    setLocalError(null);
    setOpenerMenuOpen(false);
    setLogTarget(null);
    setCandidates([]);
    setServiceEditor(null);
    setDeleteServiceName(null);
    setDeleteServiceError(null);
    setAdoptRestartTarget(null);
    setAdoptRestartError(null);
    setLastStartAttempt("");
    setRelPreview(null);
    setRelHostId("");
    setRollbackOpen(false);
    setRollbackPath("");
    setRollbackCmd("");
    setGateReport(null);
    suggestedForRef.current = null;
    gateLoadedForRef.current = null;
    lastServiceEditorRef.current = null;
    lastDeleteServiceNameRef.current = null;
    lastAdoptRestartRef.current = null;
  }, [projectId]);

  const { refreshFleet, refreshRuntime, refreshSSH, refreshActivityData } = store;
  useEffect(() => {
    void refreshFleet(false);
    void refreshRuntime(false);
    void refreshSSH();
    void refreshActivityData();
  }, [projectId, refreshFleet, refreshRuntime, refreshSSH, refreshActivityData]);

  useEffect(() => {
    return onDesktopEvent<{ project_id?: string; tab?: string }>("project-window:navigate", (payload) => {
      if (payload.project_id === projectId && payload.tab) {
        const next = normalizeTab(payload.tab);
        if (next) {
          setTabState(next);
          onTabChange?.(next);
        }
      }
    });
  }, [projectId, onTabChange]);

  const project = useMemo(
    () => (store.fleet?.projects ?? []).find((p) => p.id === projectId) ?? null,
    [store.fleet?.projects, projectId],
  );
  const svcs = useMemo(
    () => store.serviceStates.filter((s) => s.project_id === projectId),
    [store.serviceStates, projectId],
  );
  const unregProcs = useMemo(
    () => (store.runtime?.unregistered ?? []).filter((u) => u.project_id === projectId),
    [store.runtime?.unregistered, projectId],
  );
  const editors = useMemo(
    () => (store.openersOverview?.openers ?? []).filter((o) => o.kind === "editor"),
    [store.openersOverview?.openers],
  );
  const terminals = useMemo(
    () => (store.openersOverview?.openers ?? []).filter((o) => o.kind === "terminal"),
    [store.openersOverview?.openers],
  );
  const defaultEditorId = store.openersOverview?.preference.defaults?.editor ?? editors[0]?.id ?? "zed";
  const chosenEditor = store.openersOverview?.preference.project_overrides?.[projectId]?.editor ?? defaultEditorId;
  const chosenEditorLabel = editors.find((e) => e.id === chosenEditor)?.label ?? "编辑器";
  const dbPluginReady = store.pluginCapability("dbview").state === "ready";
  const latestRelRun = useMemo(
    () => store.runs.find((r) => r.project_id === projectId && r.category === "release"),
    [store.runs, projectId],
  );

  // 独立窗口服务页默认选中运行中的第一个服务在右侧展示实时日志（高分屏直接双栏联动）
  useEffect(() => {
    if (embedded || tab !== "services" || logTarget || svcs.length === 0) return;
    const preferred = svcs.find((s) => s.pid > 0) ?? svcs[0];
    if (preferred) {
      setLogTarget({ project_id: projectId, name: preferred.name });
    }
  }, [embedded, tab, logTarget, svcs, projectId]);

  const loadCandidates = (localPath: string) => {
    if (!localPath) return;
    setBusyKey("suggest");
    void berthApi
      .suggestProjectServices(localPath)
      .then(setCandidates)
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusyKey((cur) => (cur === "suggest" ? null : cur)));
  };

  // 无受管服务时自动探测一次候选脚本
  useEffect(() => {
    if (tab !== "services" || !project?.local_path) return;
    if (svcs.length > 0) return;
    if (suggestedForRef.current === project.id) return;
    suggestedForRef.current = project.id;
    loadCandidates(project.local_path);
  }, [tab, project?.id, project?.local_path, svcs.length]);

  const loadProjectGate = (proj: ProjectSummary, forceDraftReset = false) => {
    setBusyKey("gate");
    void berthApi
      .getProjectGate(proj.id, false)
      .then((res) => {
        const report = res.reports.find((r) => r.project_id === proj.id) ?? res.reports[0] ?? null;
        setGateReport(report);
        if (forceDraftReset || gateLoadedForRef.current !== proj.id) {
          gateLoadedForRef.current = proj.id;
          setGateDraft({
            previewUrl: report?.preview_url ?? proj.preview_url ?? "",
            fixedPorts: (report?.allowed_ports ?? []).join(", "),
            disallowPortDrift: Boolean(report?.strict_mode),
          });
        }
      })
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusyKey((cur) => (cur === "gate" ? null : cur)));
  };

  useEffect(() => {
    if (tab !== "config" || !project) return;
    if (gateLoadedForRef.current === project.id) return;
    loadProjectGate(project, true);
  }, [tab, project]);

  const setProjectEditorAndOpen = (proj: ProjectSummary, editorId: string, editorLabel: string, launch = true) => {
    const pref = store.openersOverview?.preference ?? { defaults: {}, project_overrides: {} };
    setSavingEditor(true);
    setLocalError(null);
    const nextPref = {
      ...pref,
      project_overrides: {
        ...pref.project_overrides,
        [proj.id]: { ...pref.project_overrides?.[proj.id], editor: editorId },
      },
    };
    void berthApi
      .saveOpenersPreference(nextPref)
      .then((overview) => {
        store.acceptOpenersOverview(overview);
        if (overview.preference.project_overrides?.[proj.id]?.editor !== editorId) {
          throw new Error("项目默认编辑器已被更高优先级的配置覆盖");
        }
        if (launch) {
          return berthApi.launchOpener(editorId, proj.id, proj.local_path);
        }
        return undefined;
      })
      .then(() => {
        setOpenerMenuOpen(false);
        store.showToast(launch ? `已用 ${editorLabel} 打开 ${proj.name}，并设为默认` : `已将 ${editorLabel} 设为本项目默认编辑器`);
      })
      .catch((error) => setLocalError(classifyError(error as Error)))
      .finally(() => setSavingEditor(false));
  };

  const dotTone = project
    ? project.running_count > 0
      ? unregProcs.length > 0
        ? "warn"
        : "ok"
      : "neutral"
    : "neutral";

  const title = project?.name || initialTitle || projectId;
  const isFullHeightTab = !embedded && (tab === "git" || tab === "dbview" || tab === "services");
  const allHosts = store.sshHosts ?? [];
  const boundHosts = allHosts.filter((h) => h.project_id === projectId);
  const effectiveRelHostId = relHostId || boundHosts[0]?.id || "";
  const relParams: Record<string, string> = effectiveRelHostId ? { host: effectiveRelHostId } : {};

  const tabSwitcher = (
    <SegmentedPicker
      size="sm"
      ariaLabel={`${title} 窗口页签`}
      value={tab}
      onChange={setTab}
      options={[
        { value: "services", label: `服务${svcs.length ? ` ${svcs.length}` : ""}${unregProcs.length ? ` +${unregProcs.length}` : ""}` },
        { value: "git", label: "Git" },
        { value: "actions", label: "动作" },
        { value: "release", label: "发版" },
        { value: "config", label: "配置" },
        { value: "dbview", label: "数据库" },
      ]}
    />
  );

  const headerActions = project ? (
    <>
      <ActionButton
        size="sm"
        variant="ghost"
        title={`在 ${chosenEditorLabel} 中打开 ${project.local_path}`}
        onClick={() =>
          void berthApi
            .launchOpener(chosenEditor, project.id, project.local_path)
            .catch((e) => setLocalError(classifyError(e as Error)))
        }
      >
        {chosenEditorLabel}
      </ActionButton>
      <ActionButton
        size="sm"
        variant="ghost"
        title="切换打开方式（编辑器 / 终端）"
        expanded={openerMenuOpen}
        disabled={savingEditor}
        onClick={() => setOpenerMenuOpen((cur) => !cur)}
      >
        <MorphIcon name="chevron-down" />
      </ActionButton>
      <ActionButton
        size="sm"
        icon={project.running_count > 0 ? "stop" : "play"}
        variant={project.running_count > 0 ? "secondary" : "primary"}
        onClick={() => {
          const action = project.running_count > 0 ? "stop" : "start";
          if (action === "start") {
            const defaultSvc = svcs.find((s) => (s.port ?? 0) > 0)?.name ?? svcs[0]?.name ?? "";
            if (defaultSvc) setLastStartAttempt(defaultSvc);
          }
          void store
            .controlServices(action, project.id)
            .catch((e) => setLocalError(classifyError(e as Error)));
        }}
      >
        {project.running_count > 0 ? "停止" : "启动"}
      </ActionButton>
    </>
  ) : undefined;

  const serviceOpErrorEntries = project
    ? [
        {
          key: serviceControlKey(project.id),
          svcName: lastStartAttempt || svcs[0]?.name || "",
          port: svcs.find((s) => s.name === (lastStartAttempt || svcs[0]?.name))?.port,
        },
        ...svcs.map((s) => ({ key: serviceControlKey(project.id, s.name), svcName: s.name, port: s.port })),
      ]
    : [];

  return (
    <main className={embedded ? "workspace-stack" : "activity-window"}>
      {embedded ? (
        <div className="project-expand-bar" style={{ padding: "var(--space-2) var(--space-3) 0" }}>
          {tabSwitcher}
          {headerActions ? <div className="toolbar-row">{headerActions}</div> : null}
        </div>
      ) : (
        <CompactWindowBar
          leading={<IconTile icon="fleet" iconSrc={project?.logo_data_url} dotTone={dotTone} />}
          title={title}
          tag={
            project?.git.branch ? (
              <StatusBadge
                tone="info"
                label={project.git.branch}
                tooltip={`当前分支：${project.git.branch} · 目录：${project.local_path}`}
              />
            ) : undefined
          }
          center={tabSwitcher}
          dockBackTarget={{
            workspace: "projects",
            entity_type: "project",
            entity_id: projectId,
            tab,
            title,
          }}
          actions={headerActions}
        />
      )}

      <div className={embedded ? "workspace-stack" : "activity-window-body"} data-layout={isFullHeightTab ? "workbench" : undefined}>
        <FeedbackBanner error={localError ?? store.readErrors.fleet ?? null} onDismiss={() => setLocalError(null)} />

        {project ? (
          <InlineCollapse open={openerMenuOpen}>
            <SunkenGroove>
              <div className="groove-row">
                <div className="toolbar-row">
                  <span className="collection-note">编辑器</span>
                  {editors.map((ed) => (
                    <ActionButton
                      key={ed.id}
                      size="sm"
                      variant={ed.id === chosenEditor ? "secondary" : "ghost"}
                      disabled={savingEditor}
                      onClick={() => setProjectEditorAndOpen(project, ed.id, ed.label, true)}
                    >
                      {ed.label}
                      {ed.id === defaultEditorId ? " · 默认" : ""}
                    </ActionButton>
                  ))}
                  {terminals.length > 0 ? <span className="collection-note">终端</span> : null}
                  {terminals.map((term) => (
                    <ActionButton
                      key={term.id}
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void berthApi
                          .launchOpener(term.id, project.id, project.local_path)
                          .then(() => {
                            setOpenerMenuOpen(false);
                            store.showToast(`已在 ${term.label} 打开 ${project.name}`);
                          })
                          .catch((e) => setLocalError(classifyError(e as Error)))
                      }
                    >
                      {term.label}
                    </ActionButton>
                  ))}
                </div>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={() => store.navigate({ workspace: "plugins", pluginsTab: "openers" })}
                >
                  管理打开方式
                </ActionButton>
              </div>
            </SunkenGroove>
          </InlineCollapse>
        ) : null}

        {!project ? (
          store.fleet ? (
            <EmptyState summary={`未找到项目 ${projectId}，可能已被移除或归档`} />
          ) : (
            <SkeletonPanel
              variant={
                tab === "git"
                  ? "git-workbench"
                  : tab === "dbview"
                    ? "db-workbench"
                    : tab === "config"
                      ? "form-card"
                      : "table"
              }
              rows={4}
              detached={!embedded}
            />
          )
        ) : (
          <div key={tab} className="workspace-stack pane-stage-enter">
            {tab === "services" ? (
              <div className={embedded ? "workspace-stack" : "project-services-split"} data-has-log={logTarget ? "true" : undefined}>
                <div className={embedded ? "workspace-stack" : "project-services-main"}>
                  <div className="toolbar-row">
                    <PathChip path={project.local_path} />
                    <span className="toolbar-spacer" />
                    <ActionButton
                      size="sm"
                      variant={serviceEditor?.mode === "add" ? "secondary" : "ghost"}
                      onClick={() =>
                        setServiceEditor((cur) =>
                          cur?.mode === "add"
                            ? null
                            : {
                                mode: "add",
                                name: "",
                                command: "",
                                workingSubdir: "",
                                port: "",
                                setupCommand: "",
                                readyTcp: false,
                                noActivate: true,
                                autoRestart: false,
                              },
                        )
                      }
                    >
                      {serviceEditor?.mode === "add" ? "收起表单" : "+ 新增服务"}
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      icon="refresh"
                      busy={busyKey === "suggest"}
                      onClick={() => {
                        suggestedForRef.current = project.id;
                        loadCandidates(project.local_path);
                      }}
                    >
                      候选脚本
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void berthApi
                          .openDirectory(project.local_path)
                          .catch((e) => setLocalError(classifyError(e as Error)))
                      }
                    >
                      打开目录
                    </ActionButton>
                  </div>

                  {serviceOpErrorEntries.map(({ key, svcName, port }) => {
                    const opState = store.serviceOperations[key];
                    const opErr = opState && !opState.pending ? opState.error : undefined;
                    if (!opErr) return null;
                    const draftKey = `${project.id}:${svcName || "_"}`;
                    const draftVal = overridePortDrafts[draftKey] ?? suggestOverridePort(port);
                    return (
                      <div key={key} className="workspace-stack">
                        <FeedbackBanner error={opErr} onDismiss={() => store.dismissServiceError(key)} />
                        {isReservedPortError(opErr) && svcName ? (
                          <SunkenGroove>
                            <div className="groove-row">
                              <span className="collection-note">
                                端口冲突或命中系统保留端口段，可为 {svcName} 临时指定可用端口启动
                              </span>
                              <TextField
                                type="number"
                                aria-label={`${svcName} 覆盖端口`}
                                placeholder="新端口（如 15173）"
                                value={draftVal}
                                onChange={(e) =>
                                  setOverridePortDrafts((cur) => ({ ...cur, [draftKey]: e.target.value }))
                                }
                              />
                              <ActionButton
                                size="sm"
                                variant="primary"
                                busy={busyKey === `override:${draftKey}`}
                                onClick={() => {
                                  const nextPort = Number.parseInt(draftVal.trim(), 10);
                                  if (!Number.isInteger(nextPort) || nextPort <= 0 || nextPort > 65535) {
                                    setLocalError({ kind: "business", message: "请输入有效端口号（1-65535）" });
                                    return;
                                  }
                                  setBusyKey(`override:${draftKey}`);
                                  setLocalError(null);
                                  void berthApi
                                    .startProjectWithOverrides(project.id, [svcName], { [svcName]: nextPort }, true)
                                    .then((snap) => {
                                      store.dismissServiceError(key);
                                      return store.refreshRuntime(false, snap);
                                    })
                                    .then(() => store.showToast(`已用端口 :${nextPort} 启动 ${svcName}`))
                                    .catch((e) => setLocalError(classifyError(e as Error)))
                                    .finally(() => setBusyKey(null));
                                }}
                              >
                                用覆盖端口启动
                              </ActionButton>
                            </div>
                          </SunkenGroove>
                        ) : null}
                      </div>
                    );
                  })}

                  {(() => {
                    const activeServiceEditor = serviceEditor ?? lastServiceEditorRef.current;
                    return (
                      <InlineCollapse open={Boolean(serviceEditor)}>
                        {activeServiceEditor ? (
                          <SunkenGroove>
                            <div className="groove-section-body">
                              <strong>
                                {activeServiceEditor.mode === "edit"
                                  ? `编辑服务 · ${activeServiceEditor.name}`
                                  : "新增受管服务"}
                              </strong>
                              <div className="host-form-grid">
                                <div className="host-form-field">
                                  <span className="host-form-label">服务名</span>
                                  <TextField
                                    aria-label="服务名"
                                    placeholder="web / api"
                                    disabled={activeServiceEditor.mode === "edit"}
                                    value={activeServiceEditor.name}
                                    onChange={(e) =>
                                      setServiceEditor((cur) => (cur ? { ...cur, name: e.target.value } : cur))
                                    }
                                  />
                                </div>
                                <div className="host-form-field">
                                  <span className="host-form-label">端口（可选）</span>
                                  <TextField
                                    type="number"
                                    aria-label="服务端口"
                                    placeholder="5173"
                                    value={activeServiceEditor.port}
                                    onChange={(e) =>
                                      setServiceEditor((cur) => (cur ? { ...cur, port: e.target.value } : cur))
                                    }
                                  />
                                </div>
                                <div className="host-form-field host-form-span">
                                  <span className="host-form-label">启动命令</span>
                                  <TextField
                                    aria-label="启动命令"
                                    placeholder="pnpm --dir frontend dev"
                                    value={activeServiceEditor.command}
                                    onChange={(e) =>
                                      setServiceEditor((cur) => (cur ? { ...cur, command: e.target.value } : cur))
                                    }
                                  />
                                </div>
                                <div className="host-form-field">
                                  <span className="host-form-label">工作子目录（可选）</span>
                                  <TextField
                                    aria-label="工作子目录"
                                    placeholder="frontend"
                                    value={activeServiceEditor.workingSubdir}
                                    onChange={(e) =>
                                      setServiceEditor((cur) => (cur ? { ...cur, workingSubdir: e.target.value } : cur))
                                    }
                                  />
                                </div>
                                <div className="host-form-field">
                                  <span className="host-form-label">前置安装命令（可选，多条用 ; 分隔）</span>
                                  <TextField
                                    aria-label="前置安装命令"
                                    placeholder="pnpm install"
                                    value={activeServiceEditor.setupCommand}
                                    onChange={(e) =>
                                      setServiceEditor((cur) => (cur ? { ...cur, setupCommand: e.target.value } : cur))
                                    }
                                  />
                                </div>
                              </div>
                              <SettingRow title="TCP 就绪探测" description="启动后自动探测端口监听就绪">
                                <Switch
                                  label="TCP 就绪探测"
                                  checked={activeServiceEditor.readyTcp}
                                  onChange={(next) =>
                                    setServiceEditor((cur) => (cur ? { ...cur, readyTcp: next } : cur))
                                  }
                                />
                              </SettingRow>
                              <SettingRow title="后台免抢焦点" description="Windows 下隐藏子进程控制台窗口">
                                <Switch
                                  label="后台免抢焦点"
                                  checked={activeServiceEditor.noActivate}
                                  onChange={(next) =>
                                    setServiceEditor((cur) => (cur ? { ...cur, noActivate: next } : cur))
                                  }
                                />
                              </SettingRow>
                              <SettingRow title="失败自动重启" description="进程异常退出后由守护器拉起">
                                <Switch
                                  label="失败自动重启"
                                  checked={activeServiceEditor.autoRestart}
                                  onChange={(next) =>
                                    setServiceEditor((cur) => (cur ? { ...cur, autoRestart: next } : cur))
                                  }
                                />
                              </SettingRow>
                              <div className="host-form-footer">
                                <ActionButton size="sm" variant="ghost" onClick={() => setServiceEditor(null)}>
                                  取消
                                </ActionButton>
                                <ActionButton
                                  size="sm"
                                  variant="primary"
                                  busy={busyKey === "savesvc"}
                                  disabled={!activeServiceEditor.name.trim() || !activeServiceEditor.command.trim()}
                                  disabledReason={
                                    !activeServiceEditor.name.trim()
                                      ? "请先填写服务名"
                                      : !activeServiceEditor.command.trim()
                                        ? "请先填写启动命令"
                                        : undefined
                                  }
                                  onClick={() => {
                                    const draft = serviceEditor;
                                    if (!draft) return;
                                    const portNum = draft.port.trim() ? Number.parseInt(draft.port.trim(), 10) : 0;
                                    if (draft.port.trim() && (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535)) {
                                      setLocalError({ kind: "business", message: "服务端口须为 1-65535 的整数" });
                                      return;
                                    }
                                    const spec: ServiceSpecInput = {
                                      command: draft.command.trim(),
                                      setup_command: parseSetupCommand(draft.setupCommand),
                                      working_subdir: draft.workingSubdir.trim() || undefined,
                                      port: portNum > 0 ? portNum : undefined,
                                      ready_tcp: draft.readyTcp,
                                      no_activate: draft.noActivate,
                                      auto_restart: draft.autoRestart,
                                    };
                                    const svcName = draft.name.trim();
                                    setBusyKey("savesvc");
                                    setLocalError(null);
                                    void berthApi
                                      .saveProjectService(project.id, project.local_path, svcName, spec, true)
                                      .then(() => Promise.all([store.refreshFleet(true), store.refreshRuntime(true)]))
                                      .then(() => {
                                        setServiceEditor(null);
                                        store.showToast(`已保存服务 ${svcName}`);
                                      })
                                      .catch((e) => setLocalError(classifyError(e as Error)))
                                      .finally(() => setBusyKey(null));
                                  }}
                                >
                                  保存服务
                                </ActionButton>
                              </div>
                            </div>
                          </SunkenGroove>
                        ) : null}
                      </InlineCollapse>
                    );
                  })()}

                  {candidates.length > 0 ? (
                    <SurfacePanel title={`检测到的候选启动脚本 (${candidates.length})`} flush>
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>候选服务</th>
                            <th>来源 / 子目录</th>
                            <th className="col-num">端口</th>
                            <th className="col-actions">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {candidates.map((cand) => {
                            const buildSpec = (): ServiceSpecInput => ({
                              command: cand.command,
                              working_subdir: cand.working_subdir || undefined,
                              port: cand.port && cand.port > 0 ? cand.port : undefined,
                              ready_http: cand.ready_http || undefined,
                              ready_tcp: cand.ready_tcp,
                            });
                            return (
                              <tr key={`${cand.name}:${cand.command}:${cand.working_subdir ?? ""}`}>
                                <td>
                                  <strong>{cand.name}</strong>{" "}
                                  <Tooltip
                                    label={
                                      cand.working_subdir
                                        ? `${cand.command}（子目录：${cand.working_subdir}）`
                                        : cand.command
                                    }
                                  >
                                    <code className="inline-code-pill">{cand.command}</code>
                                  </Tooltip>
                                </td>
                                <td>
                                  <span className="slot-role-pill">{cand.source}</span>
                                  {cand.working_subdir ? (
                                    <span className="collection-note"> · {cand.working_subdir}</span>
                                  ) : null}
                                </td>
                                <td className="col-num">{cand.port ? `:${cand.port}` : "—"}</td>
                                <td className="col-actions">
                                  <span className="table-row-actions">
                                    <ActionButton
                                      size="sm"
                                      variant="primary"
                                      busy={busyKey === `candstart:${cand.name}`}
                                      onClick={() => {
                                        setBusyKey(`candstart:${cand.name}`);
                                        setLocalError(null);
                                        setLastStartAttempt(cand.name);
                                        void berthApi
                                          .saveProjectService(project.id, project.local_path, cand.name, buildSpec(), true)
                                          .then(() => store.controlServices("start", project.id, cand.name))
                                          .then(() => Promise.all([store.refreshFleet(true), store.refreshRuntime(true)]))
                                          .then(() => store.showToast(`已保存并拉起 ${cand.name}`))
                                          .catch((e) => setLocalError(classifyError(e as Error)))
                                          .finally(() => setBusyKey(null));
                                      }}
                                    >
                                      保存并启动
                                    </ActionButton>
                                    <ActionButton
                                      size="sm"
                                      variant="ghost"
                                      busy={busyKey === `candadd:${cand.name}`}
                                      onClick={() => {
                                        setBusyKey(`candadd:${cand.name}`);
                                        setLocalError(null);
                                        void berthApi
                                          .saveProjectService(project.id, project.local_path, cand.name, buildSpec(), true)
                                          .then(() => Promise.all([store.refreshFleet(true), store.refreshRuntime(true)]))
                                          .then(() => store.showToast(`已添加服务 ${cand.name}`))
                                          .catch((e) => setLocalError(classifyError(e as Error)))
                                          .finally(() => setBusyKey(null));
                                      }}
                                    >
                                      仅添加
                                    </ActionButton>
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </SurfacePanel>
                  ) : null}

                  {busyKey === "suggest" && candidates.length === 0 ? (
                    <SkeletonPanel variant="table" rows={2} />
                  ) : null}

                  <InlineConfirmRow
                    open={Boolean(deleteServiceName)}
                    label="删除受管服务确认"
                    message={
                      <>
                        确认从项目配置中删除受管服务{" "}
                        <strong>{deleteServiceName ?? lastDeleteServiceNameRef.current ?? ""}</strong>？（不删除项目代码文件）
                      </>
                    }
                    confirmLabel="确认删除"
                    danger
                    busy={Boolean(deleteServiceName && busyKey === `delsvc:${deleteServiceName}`)}
                    onCancel={() => {
                      setDeleteServiceName(null);
                      setDeleteServiceError(null);
                    }}
                    onConfirm={() => {
                      if (!deleteServiceName) return;
                      const targetName = deleteServiceName;
                      setBusyKey(`delsvc:${targetName}`);
                      setDeleteServiceError(null);
                      void berthApi
                        .deleteProjectService(project.id, targetName, true)
                        .then(() => {
                          setDeleteServiceName(null);
                          if (logTarget?.name === targetName) {
                            setLogTarget(null);
                          }
                          return Promise.all([store.refreshRuntime(true), store.refreshFleet(true)]);
                        })
                        .then(() => store.showToast(`已删除服务 ${targetName}`))
                        .catch((e) => setDeleteServiceError(classifyError(e as Error)))
                        .finally(() => setBusyKey(null));
                    }}
                  />
                  <FeedbackBanner error={deleteServiceError} onDismiss={() => setDeleteServiceError(null)} />

                  {svcs.length === 0 && !(busyKey === "suggest" && candidates.length === 0) ? (
                    <EmptyState summary="尚未在项目 TOML 中声明受管服务，可点击「候选脚本」或「+ 新增服务」" />
                  ) : svcs.length > 0 ? (
                    <div className="surface-card">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>服务</th>
                            <th className="col-center">状态</th>
                            <th className="col-num">端口</th>
                            <th className="col-num">内存</th>
                            <th className="col-actions">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {svcs.map((svc: ManagedServiceView) => {
                            const st = describeService(svc);
                            const lastSample = svc.sparkline[svc.sparkline.length - 1];
                            const selected = logTarget?.name === svc.name;
                            return (
                              <tr key={svc.name} className={selected ? "table-row-selected" : undefined}>
                                <td>
                                  <strong>{svc.name}</strong>{" "}
                                  <Tooltip
                                    label={
                                      svc.working_dir
                                        ? `${svc.command}（工作目录：${svc.working_dir}）`
                                        : svc.command
                                    }
                                  >
                                    <code className="inline-code-pill">{svc.command}</code>
                                  </Tooltip>
                                </td>
                                <td className="col-center">
                                  <StatusBadge tone={st.tone} label={st.label} />
                                </td>
                                <td className="col-num">
                                  {svc.port ? (
                                    <CopyPill
                                      label={`:${svc.port}`}
                                      value={`http://localhost:${svc.port}`}
                                      title={`点击在浏览器打开 http://localhost:${svc.port}`}
                                      onActivate={() =>
                                        void berthApi
                                          .openLocalURL(svc.port!)
                                          .catch((e) => setLocalError(classifyError(e as Error)))
                                      }
                                    />
                                  ) : (
                                    "—"
                                  )}
                                </td>
                                <td className="col-num">
                                  {svc.pid > 0 && lastSample ? `${Math.round(lastSample.mem_mb)} MB` : "—"}
                                </td>
                                <td className="col-actions">
                                  <span className="table-row-actions">
                                    <span
                                      onAuxClick={(e) => {
                                        if (e.button === 1 && store.middleClickNewWindow) {
                                          e.preventDefault();
                                          void berthApi
                                            .openServiceLogWindow(project.id, svc.name, "", true)
                                            .catch((err) => setLocalError(classifyError(err as Error)));
                                        }
                                      }}
                                    >
                                      <ActionButton
                                        size="sm"
                                        variant={selected ? "secondary" : "ghost"}
                                        title={`查看 ${svc.name} 实时日志`}
                                        shortcut={store.middleClickNewWindow ? "中键新窗" : undefined}
                                        onClick={() => setLogTarget({ project_id: project.id, name: svc.name })}
                                      >
                                        日志
                                      </ActionButton>
                                    </span>
                                    <IconButton
                                      icon="external"
                                      label={`在新窗口打开 ${svc.name} 日志`}
                                      onClick={() =>
                                        void berthApi
                                          .openServiceLogWindow(project.id, svc.name, "", true)
                                          .catch((e) => setLocalError(classifyError(e as Error)))
                                      }
                                    />
                                    {svc.pid > 0 ? (
                                      <>
                                        <ActionButton
                                          size="sm"
                                          variant="ghost"
                                          onClick={() =>
                                            void store
                                              .controlServices("restart", project.id, svc.name)
                                              .catch((e) => setLocalError(classifyError(e as Error)))
                                          }
                                        >
                                          重启
                                        </ActionButton>
                                        <ActionButton
                                          size="sm"
                                          variant="ghost"
                                          onClick={() =>
                                            void store
                                              .controlServices("stop", project.id, svc.name)
                                              .catch((e) => setLocalError(classifyError(e as Error)))
                                          }
                                        >
                                          停止
                                        </ActionButton>
                                      </>
                                    ) : (
                                      <ActionButton
                                        size="sm"
                                        variant="ghost"
                                        onClick={() => {
                                          setLastStartAttempt(svc.name);
                                          void store
                                            .controlServices("start", project.id, svc.name)
                                            .catch((e) => setLocalError(classifyError(e as Error)));
                                        }}
                                      >
                                        启动
                                      </ActionButton>
                                    )}
                                    <ActionButton
                                      size="sm"
                                      variant="ghost"
                                      onClick={() =>
                                        setServiceEditor({
                                          mode: "edit",
                                          name: svc.name,
                                          command: svc.command,
                                          workingSubdir: deriveWorkingSubdir(project.local_path, svc.working_dir),
                                          port: svc.port ? String(svc.port) : "",
                                          setupCommand: "",
                                          readyTcp: Boolean(svc.readiness_check),
                                          noActivate: true,
                                          autoRestart: false,
                                        })
                                      }
                                    >
                                      编辑
                                    </ActionButton>
                                    <ActionButton
                                      size="sm"
                                      variant="ghost"
                                      onClick={() => {
                                        setDeleteServiceError(null);
                                        setDeleteServiceName(svc.name);
                                      }}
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
                    </div>
                  ) : null}

                  {(() => {
                    const activeAdoptTarget = adoptRestartTarget ?? lastAdoptRestartRef.current;
                    return (
                      <InlineCollapse open={Boolean(adoptRestartTarget)}>
                        {activeAdoptTarget ? (
                          <SunkenGroove>
                            <div className="groove-section-body">
                              <div className="groove-row">
                                <span>
                                  停止并接管进程{" "}
                                  <strong>
                                    {activeAdoptTarget.short_label || activeAdoptTarget.identity.name || "process"} (PID{" "}
                                    {activeAdoptTarget.identity.pid})
                                  </strong>
                                  {activeAdoptTarget.ports.length > 0 ? ` · 端口 :${activeAdoptTarget.ports[0]}` : ""}
                                  ：将先停止当前未登记进程并释放端口，写入服务配置后立即由 Berth 托管重启。
                                </span>
                                <span className="toolbar-spacer" />
                                <ActionButton
                                  size="sm"
                                  variant="ghost"
                                  disabled={busyKey === `adoptrestart:${activeAdoptTarget.identity.pid}`}
                                  onClick={() => {
                                    setAdoptRestartTarget(null);
                                    setAdoptRestartError(null);
                                  }}
                                >
                                  取消
                                </ActionButton>
                                <ActionButton
                                  size="sm"
                                  variant="primary"
                                  busy={busyKey === `adoptrestart:${activeAdoptTarget.identity.pid}`}
                                  onClick={() => {
                                    const proc = adoptRestartTarget;
                                    if (!proc) return;
                                    const svcName = sanitizeServiceName(
                                      proc.short_label || proc.identity.name || "service",
                                    );
                                    setBusyKey(`adoptrestart:${proc.identity.pid}`);
                                    setAdoptRestartError(null);
                                    void berthApi
                                      .adoptAndRestartService(
                                        proc.identity,
                                        project.name,
                                        project.local_path,
                                        svcName,
                                        proc.cmdline || proc.identity.exe || proc.short_label,
                                        proc.ports[0] ?? 0,
                                        true,
                                      )
                                      .then((snap) => {
                                        setAdoptRestartTarget(null);
                                        return Promise.all([store.refreshRuntime(false, snap), store.refreshFleet(true)]);
                                      })
                                      .then(() => store.showToast(`已停止并接管 ${svcName}`))
                                      .catch((e) => setAdoptRestartError(classifyError(e as Error)))
                                      .finally(() => setBusyKey(null));
                                  }}
                                >
                                  确认接管并重启
                                </ActionButton>
                              </div>
                              <FeedbackBanner error={adoptRestartError} onDismiss={() => setAdoptRestartError(null)} />
                            </div>
                          </SunkenGroove>
                        ) : null}
                      </InlineCollapse>
                    );
                  })()}

                  {unregProcs.length > 0 ? (
                    <div className="surface-card">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>未登记进程 ({unregProcs.length})</th>
                            <th className="col-center">类型</th>
                            <th className="col-num">端口</th>
                            <th className="col-num">内存</th>
                            <th className="col-actions">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {unregProcs.map((u) => (
                            <tr key={`${u.identity.pid}-${u.identity.create_time}`}>
                              <td>
                                <Tooltip label={u.cmdline || u.identity.exe || `PID ${u.identity.pid}`}>
                                  <strong>{u.short_label || u.identity.name || `PID ${u.identity.pid}`}</strong>
                                </Tooltip>
                              </td>
                              <td className="col-center">
                                <span className="slot-role-pill">{translateWorkloadKind(u.workload_kind)}</span>
                              </td>
                              <td className="col-num">
                                {u.ports.length ? (
                                  <span className="table-row-actions">
                                    {u.ports.slice(0, 2).map((port) => (
                                      <CopyPill
                                        key={port}
                                        label={`:${port}`}
                                        value={`http://localhost:${port}`}
                                        title={`点击在浏览器打开 http://localhost:${port}`}
                                        onActivate={() =>
                                          void berthApi
                                            .openLocalURL(port)
                                            .catch((e) => setLocalError(classifyError(e as Error)))
                                        }
                                      />
                                    ))}
                                  </span>
                                ) : (
                                  "—"
                                )}
                              </td>
                              <td className="col-num">{Math.round(u.mem_mb)} MB</td>
                              <td className="col-actions">
                                <span className="table-row-actions">
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `adoptrestart:${u.identity.pid}`}
                                    onClick={() => {
                                      setAdoptRestartError(null);
                                      setAdoptRestartTarget(u);
                                    }}
                                  >
                                    停止并接管
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `adopt:${u.identity.pid}`}
                                    onClick={() => {
                                      setBusyKey(`adopt:${u.identity.pid}`);
                                      const svcName = sanitizeServiceName(u.short_label || u.identity.name || "service");
                                      void berthApi
                                        .adoptUnregistered(
                                          project.name,
                                          project.local_path,
                                          svcName,
                                          u.cmdline || u.identity.exe,
                                          u.ports[0] ?? 0,
                                        )
                                        .then(() => Promise.all([store.refreshRuntime(true), store.refreshFleet(true)]))
                                        .then(() => store.showToast(`已收编 ${svcName} 为受管服务`))
                                        .catch((e) => setLocalError(classifyError(e as Error)))
                                        .finally(() => setBusyKey(null));
                                    }}
                                  >
                                    收编为服务
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `stopu:${u.identity.pid}`}
                                    onClick={() => {
                                      setBusyKey(`stopu:${u.identity.pid}`);
                                      void berthApi
                                        .stopUnregistered(u.identity)
                                        .then((snap) => store.refreshRuntime(false, snap))
                                        .then(() => store.showToast(`已停止进程 PID ${u.identity.pid}`))
                                        .catch((e) => setLocalError(classifyError(e as Error)))
                                        .finally(() => setBusyKey(null));
                                    }}
                                  >
                                    停止
                                  </ActionButton>
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                </div>

                {logTarget ? (
                  <div className={embedded ? "workspace-stack" : "project-services-log-pane"}>
                    <ServiceLogInspector
                      services={svcs.map((s) => ({ project_id: project.id, name: s.name }))}
                      target={logTarget}
                      visible
                      onSelect={setLogTarget}
                      onClose={() => setLogTarget(null)}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}

            {tab === "git" ? (
              <ProjectGitPanel
                projectId={project.id}
                projectName={project.name}
                path={project.local_path}
                branch={project.git.branch}
                ahead={project.git.ahead_count}
                behind={project.git.behind_count}
                flat
                detached={!embedded}
                hidePopout={embedded}
                onChanged={() => store.refreshFleet(true)}
              />
            ) : null}

            {tab === "actions" ? (
              <div className={embedded ? "workspace-stack" : "project-window-tab-scroll"}>
                <ProjectActions
                  project={project.id}
                  path={project.local_path}
                  registered={project.imported}
                  flat
                  agents={(store.fleet?.agents ?? []).map((a) => ({ id: a.id, label: a.label }))}
                />
              </div>
            ) : null}

            {tab === "release" ? (
              <div className={embedded ? "workspace-stack" : "project-window-tab-scroll"}>
                <SunkenGroove>
                  <div className="groove-row">
                    <span className="toolbar-row">
                      <strong>部署目标主机</strong>
                      {boundHosts.length > 0 ? (
                        boundHosts.map((bh) => (
                          <StatusBadge
                            key={bh.id}
                            tone={bh.env_tag === "prod" ? "danger" : "info"}
                            label={`${bh.name} (${bh.host})`}
                          />
                        ))
                      ) : (
                        <span className="collection-note">尚未绑定默认主机，可在远程主机库关联本项目</span>
                      )}
                    </span>
                    <span className="toolbar-spacer" />
                    {allHosts.length > 0 ? (
                      <Select
                        label="选择发版目标主机"
                        value={effectiveRelHostId}
                        options={[
                          { value: "", label: "按项目默认主机" },
                          ...allHosts.map((h) => ({
                            value: h.id,
                            label: `${h.name} (${h.host})${h.project_id === project.id ? " · 已绑定" : ""}`,
                          })),
                        ]}
                        onChange={setRelHostId}
                      />
                    ) : null}
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (effectiveRelHostId) store.setActiveSSHHostId(effectiveRelHostId);
                        store.navigate({ workspace: "hosts", hostsTab: "vault" });
                      }}
                    >
                      前往主机库
                    </ActionButton>
                  </div>

                  <div className="groove-row">
                    <span className="toolbar-row">
                      <span className="collection-note">发版模板：</span>
                      <Select
                        label="远程发版模板类型"
                        value={relTemplateKind}
                        options={[
                          { value: "systemd_binary", label: "编译二进制 + 原子上传 + 健康核验" },
                          { value: "docker_compose", label: "Docker 镜像流式免仓库加载 + Compose 更新" },
                          { value: "static_site", label: "前端静态构建产物 + SFTP 同步重载" },
                        ]}
                        onChange={setRelTemplateKind}
                      />
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        busy={busyKey === "reltpl"}
                        onClick={() => {
                          setBusyKey("reltpl");
                          const hostList = effectiveRelHostId
                            ? [effectiveRelHostId]
                            : boundHosts.map((bh) => bh.id);
                          void berthApi
                            .generateProjectReleaseTemplate(project.id, relTemplateKind, hostList)
                            .then((toml) => actionApi.save(project.id, "action", "release", toml))
                            .then(() => store.showToast("已生成并保存项目远程发版流水线"))
                            .catch((e) => setLocalError(classifyError(e as Error)))
                            .finally(() => setBusyKey(null));
                        }}
                      >
                        生成发版配置
                      </ActionButton>
                    </span>
                    <span className="toolbar-spacer" />
                    {allHosts.length > 0 ? (
                      <ActionButton
                        size="sm"
                        variant={rollbackOpen ? "secondary" : "ghost"}
                        onClick={() => setRollbackOpen((cur) => !cur)}
                      >
                        {rollbackOpen ? "收起回滚" : "回滚上一版本"}
                      </ActionButton>
                    ) : null}
                  </div>
                </SunkenGroove>

                <InlineCollapse open={rollbackOpen}>
                  <SurfacePanel title="回滚远端上一版本">
                    <div className="workspace-stack">
                      <div className="toolbar-row">
                        <TextField
                          type="text"
                          style={{ flex: 1, minWidth: 0 }}
                          aria-label="远端生产目标路径"
                          placeholder="远端产物路径（如 /opt/app/server）"
                          value={rollbackPath}
                          onChange={(e) => setRollbackPath(e.target.value)}
                        />
                        <TextField
                          type="text"
                          style={{ flex: 1, minWidth: 0 }}
                          aria-label="回滚后重启命令"
                          placeholder="可选重启命令（如 systemctl restart app）"
                          value={rollbackCmd}
                          onChange={(e) => setRollbackCmd(e.target.value)}
                        />
                        <ActionButton
                          size="sm"
                          variant="danger"
                          disabled={!effectiveRelHostId || !rollbackPath.trim()}
                          disabledReason={
                            !effectiveRelHostId
                              ? "请先选择回滚目标主机"
                              : !rollbackPath.trim()
                                ? "请先填写远端产物目标路径"
                                : undefined
                          }
                          busy={busyKey === "relrb"}
                          onClick={() => {
                            setBusyKey("relrb");
                            void berthApi
                              .rollbackProjectRemoteRelease(
                                project.id,
                                effectiveRelHostId,
                                rollbackPath.trim(),
                                rollbackCmd.trim(),
                                true,
                              )
                              .then((run) => {
                                store.showToast(`已启动线上回滚任务：${run.title}`);
                                return store.refreshActivityData();
                              })
                              .catch((e) => setLocalError(classifyError(e as Error)))
                              .finally(() => setBusyKey(null));
                          }}
                        >
                          立即回滚
                        </ActionButton>
                      </div>
                    </div>
                  </SurfacePanel>
                </InlineCollapse>

                <SunkenGroove>
                  <div className="groove-row">
                    <strong>远程发版流水线</strong>
                    <span className="toolbar-spacer" />
                    <ActionButton
                      size="sm"
                      variant={relPreview ? "ghost" : "primary"}
                      busy={busyKey === "relprev"}
                      onClick={() => {
                        setBusyKey("relprev");
                        void actionApi
                          .preview({ project_id: project.id, action_id: "release", parameters: relParams })
                          .then(setRelPreview)
                          .catch((e) => setLocalError(classifyError(e as Error)))
                          .finally(() => setBusyKey(null));
                      }}
                    >
                      预演发版计划
                    </ActionButton>
                  </div>
                  {relPreview ? (
                    <div className="groove-row">
                      <span className="toolbar-row">
                        <span className="collection-note">计划摘要</span>
                        <CopyPill
                          label={relPreview.plan.digest.slice(0, 12)}
                          value={relPreview.plan.digest}
                          title={`点击复制完整计划摘要：${relPreview.plan.digest}`}
                        />
                      </span>
                      <span className="toolbar-spacer" />
                      <ActionButton
                        size="sm"
                        variant="primary"
                        busy={busyKey === "relstart"}
                        onClick={() => {
                          setBusyKey("relstart");
                          void actionApi
                            .start({
                              project_id: project.id,
                              action_id: "release",
                              parameters: relParams,
                              confirm: {
                                confirmed: true,
                                plan_id: relPreview.plan.plan_id,
                                plan_digest: relPreview.plan.digest,
                              },
                            })
                            .then((run) => {
                              store.showToast(`已启动发版任务 ${run.title}`);
                              return store.refreshActivityData();
                            })
                            .catch((e) => setLocalError(classifyError(e as Error)))
                            .finally(() => setBusyKey(null));
                        }}
                      >
                        确认并执行发版
                      </ActionButton>
                    </div>
                  ) : null}
                </SunkenGroove>

                {latestRelRun?.steps && latestRelRun.steps.length > 0 ? (
                  <div className="surface-card">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>最近发版步骤</th>
                          <th className="col-center">状态</th>
                          <th className="col-num">耗时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {latestRelRun.steps.map((step, idx) => (
                          <tr key={step.id}>
                            <td>
                              {idx + 1}. {step.title}
                            </td>
                            <td className="col-center">
                              <StatusBadge
                                tone={
                                  step.status === "succeeded"
                                    ? "ok"
                                    : step.status === "failed"
                                      ? "danger"
                                      : step.status === "running"
                                        ? "starting"
                                        : "neutral"
                                }
                                label={
                                  step.status === "succeeded"
                                    ? "完成"
                                    : step.status === "failed"
                                      ? "失败"
                                      : step.status === "running"
                                        ? "进行中"
                                        : step.status === "skipped"
                                          ? "沿用上次"
                                          : "待执行"
                                }
                              />
                            </td>
                            <td className="col-num">
                              {step.duration_ms ? `${(step.duration_ms / 1000).toFixed(1)}s` : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}

                {latestRelRun && latestRelRun.status === "failed" ? (
                  <SunkenGroove>
                    <div className="groove-row">
                      <strong>上次发版停在失败步（未发出半成品）</strong>
                      <span className="toolbar-spacer" />
                      <ActionButton
                        size="sm"
                        variant="primary"
                        busy={busyKey === "relresume"}
                        onClick={() => {
                          setBusyKey("relresume");
                          void actionApi
                            .start({
                              project_id: project.id,
                              action_id: "release",
                              parameters: relParams,
                              resume_from: latestRelRun.run_id,
                              confirm: { confirmed: true },
                            })
                            .then(() => {
                              store.showToast("已从失败步骤续跑，未变步骤自动沿用上次通过结果");
                              return store.refreshActivityData();
                            })
                            .catch((e) => setLocalError(classifyError(e as Error)))
                            .finally(() => setBusyKey(null));
                        }}
                      >
                        从失败步骤继续
                      </ActionButton>
                    </div>
                    {latestRelRun.compact_error ? (
                      <pre className="log-terminal">{latestRelRun.compact_error.join("\n")}</pre>
                    ) : null}
                  </SunkenGroove>
                ) : null}
              </div>
            ) : null}

            {tab === "config" ? (
              <div className={embedded ? "workspace-stack" : "project-window-tab-scroll"}>
                <SunkenGroove>
                  <SettingRow title="本地目录" description={<PathChip path={project.local_path} />}>
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void berthApi.openDirectory(project.local_path).catch((e) => setLocalError(classifyError(e as Error)))
                      }
                    >
                      打开目录
                    </ActionButton>
                  </SettingRow>
                  {editors.length > 0 ? (
                    <SettingRow title="本项目默认编辑器">
                      <Select
                        label="项目默认编辑器"
                        value={chosenEditor}
                        disabled={savingEditor}
                        onChange={(nextId) => {
                          const nextLabel = editors.find((e) => e.id === nextId)?.label ?? nextId;
                          setProjectEditorAndOpen(project, nextId, nextLabel, false);
                        }}
                        options={editors.map((e) => ({ value: e.id, label: e.label }))}
                      />
                    </SettingRow>
                  ) : null}
                </SunkenGroove>

                {busyKey === "gate" && !gateReport ? (
                  <SkeletonPanel variant="form-card" rows={3} />
                ) : (
                  <SunkenGroove>
                    <div className="workspace-stack">
                      <div className="groove-row">
                        <strong>项目门禁契约</strong>
                        {gateReport ? (
                          <StatusBadge
                            tone={describeGateStatus(gateReport.status).tone}
                            label={describeGateStatus(gateReport.status).label}
                          />
                        ) : null}
                        <span className="toolbar-spacer" />
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          icon="refresh"
                          busy={busyKey === "gate"}
                          onClick={() => loadProjectGate(project, true)}
                        >
                          刷新门禁
                        </ActionButton>
                      </div>

                      {gateReport ? (
                        <div className="groove-inline-meta">
                          <div className="toolbar-row">
                            <span className="collection-note">
                              允许端口：
                              {(gateReport.allowed_ports ?? []).length > 0
                                ? (gateReport.allowed_ports ?? []).map((port) => `:${port}`).join(", ")
                                : "未限制"}
                            </span>
                            {gateReport.bound_resources.length > 0 ? (
                              <span className="collection-note">
                                · 绑定容器：
                                {gateReport.bound_resources
                                  .map(
                                    (r) => `${r.name}(${translateBoundRole(r.role)}${r.port ? ` :${r.port}` : ""})`,
                                  )
                                  .join("、")}
                              </span>
                            ) : null}
                          </div>

                          {gateReport.violations.length > 0 ? (
                            <div className="table-scroll">
                              <table className="data-table">
                                <thead>
                                  <tr>
                                    <th>违规项</th>
                                    <th>说明</th>
                                    <th>建议</th>
                                    <th className="col-center">级别</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {gateReport.violations.map((v, idx) => (
                                    <tr key={`${v.code}-${idx}`}>
                                      <td><strong>{translateGateViolationCode(v.code)}</strong></td>
                                      <td>{v.summary}</td>
                                      <td><span className="collection-note">{v.remediation}</span></td>
                                      <td className="col-center">
                                        <StatusBadge
                                          tone={v.severity === "blocked" ? "danger" : "warn"}
                                          label={v.severity === "blocked" ? "拦截" : "警告"}
                                        />
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          ) : (
                            <span className="collection-note">当前无门禁违规项</span>
                          )}
                        </div>
                      ) : (
                        <div className="groove-inline-meta">
                          <span className="collection-note">尚未配置门禁契约，可在下方填写后保存</span>
                        </div>
                      )}

                      <SettingRow title="本地预览地址" description="用于门禁连通性检查与一键打开">
                        <TextField
                          aria-label="预览地址"
                          placeholder="http://localhost:5173"
                          value={gateDraft.previewUrl}
                          onChange={(e) => setGateDraft((cur) => ({ ...cur, previewUrl: e.target.value }))}
                        />
                      </SettingRow>
                      <SettingRow title="固定端口列表" description="多个端口以逗号分隔">
                        <TextField
                          aria-label="固定端口"
                          placeholder="3000, 5173"
                          value={gateDraft.fixedPorts}
                          onChange={(e) => setGateDraft((cur) => ({ ...cur, fixedPorts: e.target.value }))}
                        />
                      </SettingRow>
                      <SettingRow title="严格固定端口（禁止自动漂移）" description="未在允许范围监听端口时拦截">
                        <Switch
                          label="禁止端口漂移"
                          checked={gateDraft.disallowPortDrift}
                          onChange={(next) => setGateDraft((cur) => ({ ...cur, disallowPortDrift: next }))}
                        />
                      </SettingRow>
                      <div className="host-form-footer">
                        <ActionButton
                          size="sm"
                          variant="primary"
                          busy={busyKey === "savegate"}
                          onClick={() => {
                            setBusyKey("savegate");
                            void berthApi
                              .saveProjectGate({
                                project_id: project.id,
                                dir: project.local_path,
                                preview_url: gateDraft.previewUrl.trim() || undefined,
                                fixed_ports: parseFixedPorts(gateDraft.fixedPorts),
                                disallow_port_drift: gateDraft.disallowPortDrift,
                              })
                              .then(() => {
                                loadProjectGate(project, true);
                                return Promise.all([store.refreshFleet(true), store.refreshRuntime(true)]);
                              })
                              .then(() => store.showToast(`已保存 ${project.name} 门禁契约`))
                              .catch((e) => setLocalError(classifyError(e as Error)))
                              .finally(() => setBusyKey(null));
                          }}
                        >
                          保存门禁契约
                        </ActionButton>
                      </div>
                    </div>
                  </SunkenGroove>
                )}
              </div>
            ) : null}

            {tab === "dbview" ? (
              dbPluginReady ? (
                <ProjectDatabasePanel
                  projectId={project.id}
                  projectDir={project.local_path}
                  projectName={project.name}
                  detached={!embedded}
                  hidePopout={embedded}
                />
              ) : (
                <PluginHint pluginId="dbview" feature="项目数据库速览" />
              )
            ) : null}
          </div>
        )}
      </div>
    </main>
  );
}
