import { useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../../../api/client";
import type { ActionPreview } from "../../../api/actions";
import type { ProjectGateReport, ProjectSummary, ServiceCandidate, UnregisteredService } from "../../../api/types";
import { serviceControlKey } from "../../../state/types";
import type { LogInspectorTarget } from "../../../features/logs/ServiceLogInspector";
import { useNav } from "../../../state/nav";
import { useHosts } from "../../../state/hosts";
import { useProjects } from "../../../state/projects";
import { useMachine } from "../../../state/machine";
import { useSettingsStore } from "../../../state/settings";
import { usePlugins } from "../../../state/plugins";
import { useActivity } from "../../../state/activity";
import { useFeedback } from "../../../state/feedback";
import { ActionButton, MorphIcon } from "../../../ui/buttons";
import { SegmentedPicker } from "../../../ui/form";
import { deriveWorkingSubdir, normalizeTab, type ProjectWindowTab, type ServiceEditorDraft } from "./windowUtils";
import { useI18n } from "../../../i18n";

export function useProjectWindowController({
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
  const navStore = useNav();
  const hostsStore = useHosts();
  const projectsStore = useProjects();
  const machineStore = useMachine();
  const settingsStore = useSettingsStore();
  const pluginsStore = usePlugins();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const { t } = useI18n();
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
  const serviceFormReqRef = useRef(0);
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
    serviceFormReqRef.current += 1;
    lastServiceEditorRef.current = null;
    lastDeleteServiceNameRef.current = null;
    lastAdoptRestartRef.current = null;
  }, [projectId]);

  const { refreshFleet } = projectsStore;
  const { refreshRuntime } = machineStore;
  const { refreshSSH } = hostsStore;
  const { refreshActivityData } = activityStore;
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
    () => (projectsStore.fleet?.projects ?? []).find((p) => p.id === projectId) ?? null,
    [projectsStore.fleet?.projects, projectId],
  );
  const svcs = useMemo(
    () => projectsStore.serviceStates.filter((s) => s.project_id === projectId),
    [projectsStore.serviceStates, projectId],
  );
  const unregProcs = useMemo(
    () => (machineStore.runtime?.unregistered ?? []).filter((u) => u.project_id === projectId),
    [machineStore.runtime?.unregistered, projectId],
  );
  const editors = useMemo(
    () => (settingsStore.openersOverview?.openers ?? []).filter((o) => o.kind === "editor"),
    [settingsStore.openersOverview?.openers],
  );
  const terminals = useMemo(
    () => (settingsStore.openersOverview?.openers ?? []).filter((o) => o.kind === "terminal"),
    [settingsStore.openersOverview?.openers],
  );
  const defaultEditorId = settingsStore.openersOverview?.preference.defaults?.editor ?? editors[0]?.id ?? "zed";
  const chosenEditor = settingsStore.openersOverview?.preference.project_overrides?.[projectId]?.editor ?? defaultEditorId;
  const chosenEditorLabel = editors.find((e) => e.id === chosenEditor)?.label ?? t("projects.fleet.editorFallback");
  const dbPluginCap = pluginsStore.pluginCapability("dbview");
  const dbPluginReady = dbPluginCap.state === "ready";
  const latestRelRun = useMemo(
    () => activityStore.runs.find((r) => r.project_id === projectId && r.category === "release"),
    [activityStore.runs, projectId],
  );

  // 独立窗口服务页默认选中运行中的第一个服务在右侧展示实时日志（高分屏直接双栏联动）
  useEffect(() => {
    if (embedded || tab !== "services" || logTarget || svcs.length === 0) return;
    const preferred = svcs.find((s) => s.pid > 0) ?? svcs[0];
    if (preferred) {
      setLogTarget({ project_id: projectId, name: preferred.name });
    }
  }, [embedded, tab, logTarget, svcs, projectId]);

  const closeServiceEditor = () => {
    serviceFormReqRef.current += 1;
    setServiceEditor(null);
  };

  const openAddServiceEditor = () => {
    serviceFormReqRef.current += 1;
    setServiceEditor({
      mode: "add",
      name: "",
      command: "",
      workingSubdir: "",
      port: "",
      setupCommand: "",
      readyHttp: "",
      readyTcp: false,
      noActivate: true,
      autoRestart: false,
    });
  };

  const openEditServiceForm = (
    proj: ProjectSummary,
    svc: { name: string; command: string; working_dir?: string; port?: number; readiness_check?: boolean },
  ) => {
    const reqId = ++serviceFormReqRef.current;
    setLocalError(null);
    setServiceEditor({
      mode: "edit",
      name: svc.name,
      command: svc.command,
      workingSubdir: deriveWorkingSubdir(proj.local_path, svc.working_dir),
      port: svc.port ? String(svc.port) : "",
      setupCommand: "",
      readyHttp: "",
      readyTcp: Boolean(svc.readiness_check),
      noActivate: true,
      autoRestart: false,
      loadingForm: true,
      formError: null,
    });
    void berthApi
      .getProjectServiceForm(proj.id, svc.name)
      .then((form) => {
        if (serviceFormReqRef.current !== reqId) return;
        const eff = form.effective ?? { command: svc.command };
        setServiceEditor({
          mode: "edit",
          name: form.service_name || svc.name,
          command: eff.command ?? "",
          workingSubdir: eff.working_subdir ?? "",
          port: eff.port && eff.port > 0 ? String(eff.port) : "",
          setupCommand: (eff.setup_command ?? []).join("; "),
          readyHttp: eff.ready_http ?? "",
          readyTcp: Boolean(eff.ready_tcp),
          noActivate: Boolean(eff.no_activate),
          autoRestart: Boolean(eff.auto_restart),
          loadingForm: false,
          form,
          formError: null,
        });
      })
      .catch((e) => {
        if (serviceFormReqRef.current !== reqId) return;
        setServiceEditor((cur) =>
          cur && cur.mode === "edit" && cur.name === svc.name
            ? { ...cur, loadingForm: false, formError: classifyError(e as Error) }
            : cur,
        );
      });
  };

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
    const pref = settingsStore.openersOverview?.preference ?? { defaults: {}, project_overrides: {} };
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
        settingsStore.acceptOpenersOverview(overview);
        if (overview.preference.project_overrides?.[proj.id]?.editor !== editorId) {
          throw new Error(t("projects.window.editorOverrideError"));
        }
        if (launch) {
          return berthApi.launchOpener(editorId, proj.id, proj.local_path);
        }
        return undefined;
      })
      .then(() => {
        setOpenerMenuOpen(false);
        feedbackStore.showToast(launch ? t("projects.window.toastEditorOpened", { editor: editorLabel, name: proj.name }) : t("projects.window.toastEditorSet", { editor: editorLabel }));
      })
      .catch((error) => setLocalError(classifyError(error as Error)))
      .finally(() => setSavingEditor(false));
  };

  const dotTone: "warn" | "ok" | "neutral" = project
    ? project.running_count > 0
      ? unregProcs.length > 0
        ? "warn"
        : "ok"
      : "neutral"
    : "neutral";

  const title = project?.name || initialTitle || projectId;
  const isFullHeightTab = !embedded && (tab === "git" || tab === "dbview" || tab === "services");
  const allHosts = hostsStore.sshHosts ?? [];
  const boundHosts = allHosts.filter((h) => h.project_id === projectId);
  const effectiveRelHostId = relHostId || boundHosts[0]?.id || "";
  const relParams: Record<string, string> = effectiveRelHostId ? { host: effectiveRelHostId } : {};

  const tabSwitcher = (
    <SegmentedPicker
      size="sm"
      ariaLabel={t("projects.window.tabSwitcherAria", { title })}
      value={tab}
      onChange={setTab}
      options={[
        { value: "services", label: `${t("projects.window.tabServices")}${svcs.length ? ` ${svcs.length}` : ""}${unregProcs.length ? ` +${unregProcs.length}` : ""}` },
        { value: "git", label: "Git" },
        { value: "actions", label: t("projects.window.tabActions") },
        { value: "release", label: t("projects.window.tabRelease") },
        { value: "config", label: t("projects.window.tabConfig") },
        { value: "dbview", label: t("projects.window.tabDb") },
      ]}
    />
  );

  const headerActions = project ? (
    <>
      <span className="pj-split-action">
        <ActionButton
          size="sm"
          variant="ghost"
          title={t("projects.fleet.menuOpenInEditor", { editor: chosenEditorLabel })}
          details={[t("projects.v2.projectDirDetail", { path: project.local_path }), t("projects.v2.switchOpenerHint")]}
          onClick={() =>
            void berthApi
              .launchOpener(chosenEditor, project.id, project.local_path)
              .catch((e) => setLocalError(classifyError(e as Error)))
          }
        >
          {chosenEditorLabel}
        </ActionButton>
        <span className="pj-split-sep" aria-hidden="true" />
        <ActionButton
          size="sm"
          variant="ghost"
          title={t("projects.window.switchOpenerTitle")}
          expanded={openerMenuOpen}
          disabled={savingEditor}
          onClick={() => setOpenerMenuOpen((cur) => !cur)}
        >
          <MorphIcon name="chevron-down" />
        </ActionButton>
      </span>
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
          void projectsStore
            .controlServices(action, project.id)
            .catch((e) => setLocalError(classifyError(e as Error)));
        }}
      >
        {project.running_count > 0 ? t("projects.common.stop") : t("projects.common.start")}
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

  return {
    navStore, hostsStore, projectsStore, machineStore, settingsStore, pluginsStore, activityStore, feedbackStore,
    tab, setTab, localError, setLocalError, busyKey, setBusyKey, savingEditor, openerMenuOpen, setOpenerMenuOpen,
    logTarget, setLogTarget, candidates, serviceEditor, setServiceEditor, closeServiceEditor, openAddServiceEditor, openEditServiceForm, deleteServiceName, setDeleteServiceName,
    deleteServiceError, setDeleteServiceError, adoptRestartTarget, setAdoptRestartTarget, adoptRestartError, setAdoptRestartError,
    overridePortDrafts, setOverridePortDrafts, lastStartAttempt, setLastStartAttempt,
    relPreview, setRelPreview, relHostId, setRelHostId, relTemplateKind, setRelTemplateKind,
    rollbackOpen, setRollbackOpen, rollbackPath, setRollbackPath, rollbackCmd, setRollbackCmd,
    gateReport, setGateReport, gateDraft, setGateDraft,
    suggestedForRef, gateLoadedForRef, lastServiceEditorRef, lastDeleteServiceNameRef, lastAdoptRestartRef,
    project, svcs, unregProcs, editors, terminals, defaultEditorId, chosenEditor, chosenEditorLabel,
    dbPluginCap, dbPluginReady, latestRelRun, loadCandidates, loadProjectGate, setProjectEditorAndOpen,
    dotTone, title, isFullHeightTab, allHosts, boundHosts, effectiveRelHostId, relParams,
    tabSwitcher, headerActions, serviceOpErrorEntries,
  };
}
