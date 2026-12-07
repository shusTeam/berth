import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { berthApi, classifyError, onDesktopEvent, normalizeRuntime, type StructuredUIError } from "../api/client";
import type {
  DeviceFlowPurpose,
  DeviceFlowSession,
  GitHubDeviceAuth,
  GitHubRepoItem,
  GitWorkspace,
  ManagedServiceView,
  StarredRepoItem,
} from "../api/types";
import type { FleetResponseRaw } from "../api/viewModels";
import { t } from "../i18n";
import { useOperations } from "./operations";
import { readCached, setBoundedCache, writeCached, WORKSPACE_REUSE_MS } from "./cache";
import { useFeedbackRuntime } from "./feedback";
import { useMachine } from "./machine";
import {
  serviceControlKey,
  type PendingStartApproval,
  type ProjectWorkbenchEntry,
  type ServiceIntent,
} from "./types";

export interface ProjectsValue {
  fleet: FleetResponseRaw | null;
  serviceStates: ManagedServiceView[];
  serviceOperations: ReturnType<typeof useOperations>["states"];
  controlServices: (action: ServiceIntent, project: string, service?: string) => Promise<boolean>;
  /** 待确认的启动命令；App 统一展示确认框。 */
  pendingStartApproval: PendingStartApproval | null;
  confirmStartApproval: () => Promise<boolean>;
  cancelStartApproval: () => void;
  dismissServiceError: (key: string) => void;
  githubAuth: GitHubDeviceAuth | null;
  githubRepos: GitHubRepoItem[];
  starredRepos: StarredRepoItem[];
  githubReadError: StructuredUIError | null;
  clearGitHubReadError: () => void;
  projectWorkbenchCache: Record<string, ProjectWorkbenchEntry>;
  gitWorkspaceCache: Record<string, GitWorkspace>;
  refreshFleet: (fresh?: boolean) => Promise<void>;
  /** 默认视为手动刷新；切页签触发的读取传 reuse，在复用窗口内不重复调用 gh。 */
  refreshGitHubCatalog: (owner?: string, opts?: { reuse?: boolean }) => Promise<void>;
  /** 远端仓库删除成功后局部移除内存与缓存条目，不触发整页或全表重拉。 */
  removeGitHubRepoState: (repo: string) => void;
  refreshGitHubAuth: () => Promise<GitHubDeviceAuth | null>;
  setGitHubAuthState: (auth: GitHubDeviceAuth) => void;
  /** 按用途启动 GitHub 设备码授权，会话写入 githubAuth.device_flow，后续由 auth:changed 更新。失败时抛出。 */
  startGitHubDeviceAuth: (purpose: DeviceFlowPurpose) => Promise<DeviceFlowSession>;
  /** 取消进行中的设备码授权。 */
  cancelGitHubDeviceAuth: () => Promise<void>;
  cacheProjectWorkbench: (projectId: string, entry: ProjectWorkbenchEntry) => void;
  cacheGitWorkspace: (path: string, ws: GitWorkspace) => void;
}

const EMPTY_SERVICE_STATES: ManagedServiceView[] = [];

const ProjectsCtx = createContext<ProjectsValue | null>(null);

export function ProjectsProvider({ children }: { children: ReactNode }) {
  const { runtime, refreshRuntime } = useMachine();
  const { trackLoad, setReadError, showToast } = useFeedbackRuntime();
  const [fleet, setFleet] = useState<FleetResponseRaw | null>(() => readCached<FleetResponseRaw>("fleet"));
  const [observedServices, setObservedServices] = useState<ManagedServiceView[] | null>(null);
  const serviceOperations = useOperations();
  const runServiceOperation = serviceOperations.run;
  const dismissServiceOperation = serviceOperations.dismiss;
  const serviceReads = useRef(0);
  const githubReadAt = useRef<number | undefined>(undefined);
  const [pendingStartApproval, setPendingStartApproval] = useState<PendingStartApproval | null>(null);
  const [githubAuth, setGithubAuth] = useState<GitHubDeviceAuth | null>(() => readCached<GitHubDeviceAuth>("githubAuth"));
  const [githubRepos, setGithubRepos] = useState<GitHubRepoItem[]>(() => readCached<GitHubRepoItem[]>("githubRepos") ?? []);
  const [starredRepos, setStarredRepos] = useState<StarredRepoItem[]>(() => readCached<StarredRepoItem[]>("starredRepos") ?? []);
  const [githubReadError, setGithubReadError] = useState<StructuredUIError | null>(null);
  const [projectWorkbenchCache, setProjectWorkbenchCache] = useState<Record<string, ProjectWorkbenchEntry>>({});
  const [gitWorkspaceCache, setGitWorkspaceCache] = useState<Record<string, GitWorkspace>>({});

  const refreshFleet = useCallback(async (fresh = false) => {
    try {
      const fl = await trackLoad(() => berthApi.getFleet(fresh));
      setFleet(fl);
      writeCached("fleet", fl);
      setReadError("fleet", null);
    } catch (err) {
      setReadError("fleet", classifyError(err as Error));
    }
  }, [setReadError, trackLoad]);

  const readServices = useCallback(async () => {
    const sequence = ++serviceReads.current;
    const rows = await berthApi.getServiceStates();
    if (sequence === serviceReads.current) setObservedServices(rows);
  }, []);

  const runControl = useCallback(
    (action: ServiceIntent, project: string, service: string | undefined, approved: boolean) =>
      runServiceOperation(serviceControlKey(project, service), async () => {
        const snapshot =
          action === "start"
            ? await berthApi.startProject(project, service ? [service] : [], approved)
            : action === "restart" && service
              ? await berthApi.restartService(project, service)
              : service
                ? await berthApi.stopService(project, service)
                : await berthApi.stopProject(project);
        await refreshRuntime(false, snapshot);
        await readServices().catch(() => undefined);
      }),
    [readServices, refreshRuntime, runServiceOperation],
  );

  // 启动命令需确认一次（ADR 0006）：要启动的服务里有未批准命令时，先交给全局确认框展示命令，确认后才带批准启动。
  const controlServices = useCallback(
    (action: ServiceIntent, project: string, service?: string) => {
      if (action === "start") {
        const needs = (runtime?.managed_services ?? []).filter(
          (s) => s.project_id === project && s.approval_required && (!service || s.name === service),
        );
        if (needs.length > 0) {
          setPendingStartApproval({ project, service, services: needs });
          return Promise.resolve(false);
        }
      }
      return runControl(action, project, service, false);
    },
    [runControl, runtime?.managed_services],
  );

  const confirmStartApproval = useCallback(() => {
    const pending = pendingStartApproval;
    setPendingStartApproval(null);
    if (!pending) return Promise.resolve(false);
    return runControl("start", pending.project, pending.service, true);
  }, [pendingStartApproval, runControl]);

  const cancelStartApproval = useCallback(() => setPendingStartApproval(null), []);

  const refreshGitHubCatalog = useCallback(async (owner = "", opts: { reuse?: boolean } = {}) => {
    const lastRead = githubReadAt.current;
    if (opts.reuse && lastRead !== undefined && Date.now() - lastRead < WORKSPACE_REUSE_MS) return;
    try {
      const [repos, starred] = await trackLoad(() =>
        Promise.all([
          berthApi.listManagedGitHubRepos(owner, 80),
          berthApi.listStarredGitHubRepos(80),
        ]),
      );
      // 只有读取成功才覆盖列表和缓存，空列表也是有效结果。
      setGithubRepos(repos ?? []);
      writeCached("githubRepos", repos ?? []);
      setStarredRepos(starred ?? []);
      writeCached("starredRepos", starred ?? []);
      setGithubReadError(null);
      githubReadAt.current = Date.now();
    } catch (err) {
      // 失败时保留内存列表与缓存，只记录带分类的错误供页面展示。
      setGithubReadError(classifyError(err as Error));
    }
  }, [trackLoad]);

  const clearGitHubReadError = useCallback(() => setGithubReadError(null), []);

  const removeGitHubRepoState = useCallback((repo: string) => {
    const key = repo.trim().toLowerCase();
    if (!key) return;
    setGithubRepos((prev) => {
      const next = prev.filter((item) => item.name_with_owner.toLowerCase() !== key);
      writeCached("githubRepos", next);
      return next;
    });
    setStarredRepos((prev) => {
      const next = prev.filter((item) => item.full_name.toLowerCase() !== key);
      writeCached("starredRepos", next);
      return next;
    });
  }, []);

  const refreshGitHubAuth = useCallback(async (): Promise<GitHubDeviceAuth | null> => {
    try {
      const auth = await berthApi.inspectGitHubAuth();
      setGithubAuth(auth);
      writeCached("githubAuth", auth);
      return auth;
    } catch {
      const fallback: GitHubDeviceAuth = { state: "unreachable", repository: "shusfun/berth-state" };
      setGithubAuth((prev) => prev ?? fallback);
      return null;
    }
  }, []);

  const setGitHubAuthState = useCallback((auth: GitHubDeviceAuth) => {
    setGithubAuth(auth);
    writeCached("githubAuth", auth);
  }, []);

  const startGitHubDeviceAuth = useCallback(async (purpose: DeviceFlowPurpose): Promise<DeviceFlowSession> => {
    const sess = await berthApi.startGitHubDeviceFlow(purpose);
    setGithubAuth((prev) => {
      const next: GitHubDeviceAuth = {
        ...(prev ?? { state: "signed_out", repository: "shusfun/berth-state" }),
        device_flow: sess,
      };
      writeCached("githubAuth", next);
      return next;
    });
    return sess;
  }, []);

  const cancelGitHubDeviceAuth = useCallback(async () => {
    await berthApi.cancelGitHubDeviceFlow();
    setGithubAuth((prev) => {
      if (!prev?.device_flow) return prev;
      const next: GitHubDeviceAuth = {
        ...prev,
        device_flow: { ...prev.device_flow, active: false, status: "cancelled" },
      };
      writeCached("githubAuth", next);
      return next;
    });
  }, []);

  const cacheProjectWorkbench = useCallback((projectId: string, entry: ProjectWorkbenchEntry) => {
    setProjectWorkbenchCache((prev) => setBoundedCache(prev, projectId, entry));
  }, []);

  const cacheGitWorkspace = useCallback((path: string, ws: GitWorkspace) => {
    setGitWorkspaceCache((prev) => setBoundedCache(prev, path, ws));
  }, []);

  useEffect(() => {
    const offs = [
      onDesktopEvent<NonNullable<typeof runtime>["managed_services"]>("services:changed", (rows) =>
        setObservedServices(normalizeRuntime({ managed_services: rows }).managed_services),
      ),
      onDesktopEvent<GitHubDeviceAuth>("auth:changed", (auth) => {
        setGithubAuth((prev) => {
          if (auth.state === "authorized" && !auth.device_flow?.active) {
            if (!prev?.has_delete_scope && auth.has_delete_scope && prev?.state === "authorized") {
              showToast(t("common.store.ghDeleteScopeGranted", { username: auth.username ?? "" }));
            } else if (prev?.state !== "authorized") {
              showToast(t("common.store.ghAuthorized", { username: auth.username ?? "" }));
            }
          }
          return auth;
        });
        writeCached("githubAuth", auth);
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [showToast]);

  const rawServiceStates = observedServices ?? runtime?.managed_services ?? EMPTY_SERVICE_STATES;

  const value = useMemo<ProjectsValue>(
    () => ({
      fleet,
      serviceStates: rawServiceStates,
      serviceOperations: serviceOperations.states,
      controlServices,
      pendingStartApproval,
      confirmStartApproval,
      cancelStartApproval,
      dismissServiceError: dismissServiceOperation,
      githubAuth,
      githubRepos,
      starredRepos,
      githubReadError,
      clearGitHubReadError,
      projectWorkbenchCache,
      gitWorkspaceCache,
      refreshFleet,
      refreshGitHubCatalog,
      removeGitHubRepoState,
      refreshGitHubAuth,
      setGitHubAuthState,
      startGitHubDeviceAuth,
      cancelGitHubDeviceAuth,
      cacheProjectWorkbench,
      cacheGitWorkspace,
    }),
    [
      fleet,
      rawServiceStates,
      serviceOperations.states,
      dismissServiceOperation,
      controlServices,
      pendingStartApproval,
      confirmStartApproval,
      cancelStartApproval,
      githubAuth,
      githubRepos,
      starredRepos,
      githubReadError,
      clearGitHubReadError,
      projectWorkbenchCache,
      gitWorkspaceCache,
      refreshFleet,
      refreshGitHubCatalog,
      removeGitHubRepoState,
      refreshGitHubAuth,
      setGitHubAuthState,
      startGitHubDeviceAuth,
      cancelGitHubDeviceAuth,
      cacheProjectWorkbench,
      cacheGitWorkspace,
    ],
  );

  return <ProjectsCtx.Provider value={value}>{children}</ProjectsCtx.Provider>;
}

export function useProjects(): ProjectsValue {
  const ctx = useContext(ProjectsCtx);
  if (!ctx) throw new Error("useProjects must be used inside ProjectsProvider");
  return ctx;
}
