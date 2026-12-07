import type {
  ActionPreview,
  ActionRequest,
  ActionRun,
  ApprovalRequest,
  LogLine,
  ProjectBackup,
  ProjectExtensionKind,
  ProjectExtensions,
} from "./actions";
import { callDesktop } from "./transport";
import type {
  AdoptGateInput,
  CreateWorktreeOptions,
  DBOverview,
  DBTablePreview,
  DeleteProjectOptions,
  DetectedAgentPreset,
  DeviceFlowPurpose,
  DeviceFlowSession,
  EffectiveGitHubPolicy,
  EffectiveWorktreePolicy,
  FolderScanResult,
  GateCheckResponse,
  GitBranchInfo,
  GitCommitDetail,
  GitCommitNode,
  GitFileDiffResult,
  GitHubDeviceAuth,
  GitHubPolicySpec,
  GitHubRepoItem,
  GitHubRepoReadme,
  GitStashEntry,
  GitWorkspace,
  ImportDirsRequest,
  InspectFacts,
  JournalEntry,
  ProjectServiceForm,
  ProjectWorktreeSpec,
  ServiceCandidate,
  ServiceSpecInput,
  ServiceSpecPatch,
  StarredRepoItem,
  SyncDirection,
  WorktreeInfo,
  WorktreePolicySpec,
} from "./types";
import type {
  core_CleanupOrphanLeaseResult,
  core_DestroyWorktreeStateForksResult,
  core_WorktreeLeasesView,
  core_WorktreeSpotlightStatus,
  projects_ReapCandidate,
  projects_ReapExecResult,
  projects_ReapPlanResult,
  projects_ReapRequest,
  projects_SpotlightTarget,
  projects_StateForkRequest,
  projects_StateForkResult,
  safety_ConfirmToken,
  safety_ProcessIdentity,
} from "./types.gen";
import type { FleetResponseRaw } from "./viewModels";

export const projectsApi = {
  getFleet: async (fresh = false): Promise<FleetResponseRaw> => {
    const res = await callDesktop<Partial<FleetResponseRaw>>("GetFleetWorkspace", fresh);
    return {
      projects: (res.projects ?? []).map((p) => ({ ...p, artifacts: p.artifacts ?? [] })),
      agents: res.agents ?? [],
      scan_roots: res.scan_roots ?? [],
    };
  },
  scanProjectFolder: async (dir: string): Promise<FolderScanResult> => {
    const res = await callDesktop<Partial<FolderScanResult>>("ScanProjectFolder", dir);
    return {
      root_dir: res.root_dir ?? dir,
      engine: res.engine ?? "fastwalk",
      is_single_project: Boolean(res.is_single_project),
      already_in_scan_roots: Boolean(res.already_in_scan_roots),
      candidates: (res.candidates ?? []).map((c) => ({
        ...c,
        manifests: c.manifests ?? [],
        preview_clues: c.preview_clues ?? [],
        port_clues: c.port_clues ?? [],
      })),
    };
  },
  importProjectDirs: (req: ImportDirsRequest) => callDesktop<object[]>("ImportProjectDirs", req),
  manageScanRoot: async (action: "add" | "remove", dir: string): Promise<string[]> =>
    (await callDesktop<string[] | null>("ManageScanRoot", action, dir)) ?? [],
  getDetectedAgents: async (): Promise<DetectedAgentPreset[]> =>
    (await callDesktop<DetectedAgentPreset[] | null>("GetDetectedAgents")) ?? [],
  inspectProject: async (dir: string): Promise<InspectFacts> => {
    const facts = await callDesktop<InspectFacts>("InspectProject", dir);
    return {
      ...facts,
      manifests: facts.manifests ?? [],
      scripts: facts.scripts ?? {},
      port_clues: facts.port_clues ?? [],
      preview_clues: facts.preview_clues ?? [],
      compose_clues: facts.compose_clues ?? [],
    };
  },
  getProjectGate: async (target: string, strict = false): Promise<GateCheckResponse> => {
    const raw = await callDesktop<Partial<GateCheckResponse>>("GetProjectGate", target, strict);
    return {
      ok: raw.ok ?? true,
      blocked_count: raw.blocked_count ?? 0,
      warn_count: raw.warn_count ?? 0,
      checked_at: raw.checked_at ?? "",
      reports: (raw.reports ?? []).map((r) => ({
        ...r,
        allowed_ports: r.allowed_ports ?? [],
        bound_resources: r.bound_resources ?? [],
        violations: r.violations ?? [],
        clues: r.clues
          ? {
              preview_clues: r.clues.preview_clues ?? [],
              compose_clues: r.clues.compose_clues ?? [],
              running_containers: r.clues.running_containers ?? [],
            }
          : undefined,
      })),
    };
  },
  saveProjectGate: (input: AdoptGateInput) => callDesktop<object>("SaveProjectGate", input),
  importProjectService: (
    projectName: string,
    localPath: string,
    serviceName: string,
    command: string,
    port: number,
  ) => callDesktop<object>("ImportProjectService", projectName, localPath, serviceName, command, port),
  suggestProjectServices: async (dir: string): Promise<ServiceCandidate[]> =>
    (await callDesktop<ServiceCandidate[] | null>("SuggestProjectServices", dir)) ?? [],
  saveProjectService: (
    projectID: string,
    localPath: string,
    serviceName: string,
    spec: ServiceSpecInput,
    confirmed = true,
  ) => callDesktop<object>("SaveProjectService", projectID, localPath, serviceName, spec, confirmed),
  getProjectServiceForm: (projectID: string, serviceName: string) =>
    callDesktop<ProjectServiceForm>("GetProjectServiceForm", projectID, serviceName),
  patchProjectService: (
    projectID: string,
    localPath: string,
    serviceName: string,
    patch: ServiceSpecPatch,
    confirmed = true,
  ) => callDesktop<object>("PatchProjectService", projectID, localPath, serviceName, patch, confirmed),
  deleteProjectService: (projectID: string, serviceName: string, confirmed = true) =>
    callDesktop<object>("DeleteProjectService", projectID, serviceName, confirmed),
  trashProject: (dir: string) => callDesktop<JournalEntry>("TrashProject", dir),
  invokeAgent: (agentID: string, dir: string, reason: string) =>
    callDesktop<string>("InvokeExternalAgent", agentID, dir, reason),
  setProjectArchived: (projectID: string, archived: boolean) =>
    callDesktop<void>("SetProjectArchived", projectID, archived, true),
  deleteProjectLifecycle: (opts: DeleteProjectOptions) =>
    callDesktop<ActionRun>("DeleteProjectLifecycle", opts),
  generateProjectReleaseTemplate: (projectID: string, templateKind: string, hostIDs: string[]) =>
    callDesktop<string>("GenerateProjectReleaseTemplate", projectID, templateKind, hostIDs),
  rollbackProjectRemoteRelease: (
    projectID: string,
    hostID: string,
    prevPath: string,
    rollbackCmd: string,
    confirmed = true,
  ) => callDesktop<ActionRun>("RollbackProjectRemoteRelease", projectID, hostID, prevPath, rollbackCmd, confirmed),

  inspectGitHubAuth: () => callDesktop<GitHubDeviceAuth>("InspectGitHubAuth"),
  startGitHubDeviceFlow: (purpose: DeviceFlowPurpose) => callDesktop<DeviceFlowSession>("StartGitHubDeviceFlow", purpose),
  cancelGitHubDeviceFlow: () => callDesktop<void>("CancelGitHubDeviceFlow"),
  revokeGitHubDeleteScope: () => callDesktop<void>("RevokeGitHubDeleteScope"),
  listManagedGitHubRepos: (owner = "", limit = 80) =>
    callDesktop<GitHubRepoItem[]>("ListManagedGitHubRepos", owner, limit),
  listStarredGitHubRepos: (limit = 80) =>
    callDesktop<StarredRepoItem[]>("ListStarredGitHubRepos", limit),
  getGitHubRepoReadme: (repo: string) =>
    callDesktop<GitHubRepoReadme>("GetGitHubRepoReadme", repo),
  mutateRemoteGitHubRepo: (repo: string, op: string, value = "") =>
    callDesktop<void>("MutateRemoteGitHubRepo", repo, op, value, true),

  cloneRepository: (remote: string, root: string) => callDesktop<string>("CloneRepository", remote, root),
  inspectGitWorkspace: (dir: string) => callDesktop<GitWorkspace>("InspectGitWorkspace", dir),
  repairGitFiles: (dir: string, paths: string[]) => callDesktop<GitWorkspace>("RepairGitFiles", dir, paths),
  commitProject: (dir: string, paths: string[], message: string) => callDesktop<string>("CommitProject", dir, paths, message),
  syncProjectGit: (dir: string, direction: SyncDirection) => callDesktop<string>("SyncProjectGit", dir, direction),
  getProjectGitGraph: async (projectDir: string, branch = "", limit = 40, skip = 0): Promise<GitCommitNode[]> => {
    if (skip > 0) {
      return (await callDesktop<GitCommitNode[] | null>("GetProjectGitGraphPage", projectDir, branch, limit, skip)) ?? [];
    }
    return (await callDesktop<GitCommitNode[] | null>("GetProjectGitGraph", projectDir, branch, limit)) ?? [];
  },
  getProjectGitCommit: async (projectDir: string, hash: string): Promise<GitCommitDetail> => {
    const raw = await callDesktop<Partial<GitCommitDetail>>("GetProjectGitCommit", projectDir, hash);
    return {
      hash: raw.hash ?? hash,
      short_hash: raw.short_hash ?? hash.slice(0, 7),
      parents: raw.parents ?? [],
      refs: raw.refs ?? [],
      subject: raw.subject ?? "",
      body: raw.body,
      author: raw.author ?? "",
      email: raw.email ?? "",
      timestamp: raw.timestamp ?? "",
      files: raw.files ?? [],
      patch: raw.patch ?? "",
      truncated: raw.truncated,
    };
  },
  getGitFileDiff: (projectDir: string, relPath: string, staged: boolean) =>
    callDesktop<GitFileDiffResult>("GetGitFileDiff", projectDir, relPath, staged),
  stageGitFiles: (projectDir: string, paths: string[]) =>
    callDesktop<void>("StageGitFiles", projectDir, paths, true),
  unstageGitFiles: (projectDir: string, paths: string[]) =>
    callDesktop<void>("UnstageGitFiles", projectDir, paths, true),
  discardGitFiles: (projectDir: string, paths: string[]) =>
    callDesktop<void>("DiscardGitFiles", projectDir, paths, true),
  commitStagedGit: (projectDir: string, message: string, amend = false) =>
    callDesktop<string>("CommitStagedGit", projectDir, message, amend, true),
  listGitBranches: async (projectDir: string) =>
    (await callDesktop<GitBranchInfo[] | null>("ListGitBranches", projectDir)) ?? [],
  checkoutGitBranch: (projectDir: string, branch: string, create = false, startPoint = "") =>
    callDesktop<void>("CheckoutGitBranch", projectDir, branch, create, startPoint, true),
  deleteGitBranch: (projectDir: string, branch: string, force = false) =>
    callDesktop<void>("DeleteGitBranch", projectDir, branch, force, true),
  listGitStashes: async (projectDir: string) =>
    (await callDesktop<GitStashEntry[] | null>("ListGitStashes", projectDir)) ?? [],
  stashGitChanges: (projectDir: string, message: string, includeUntracked = true) =>
    callDesktop<void>("StashGitChanges", projectDir, message, includeUntracked, true),
  applyGitStash: (projectDir: string, ref: string, op: "apply" | "pop" | "drop") =>
    callDesktop<void>("ApplyGitStash", projectDir, ref, op, true),
  listProjectWorktrees: async (projectIDOrDir: string) =>
    (await callDesktop<WorktreeInfo[] | null>("ListProjectWorktrees", projectIDOrDir)) ?? [],
  createProjectWorktree: (projectIDOrDir: string, opts: CreateWorktreeOptions) =>
    callDesktop<WorktreeInfo>("CreateProjectWorktree", projectIDOrDir, opts, true),
  removeProjectWorktree: (projectIDOrDir: string, worktreePath: string, deleteBranch = false, force = false) =>
    callDesktop<void>("RemoveProjectWorktree", projectIDOrDir, worktreePath, deleteBranch, force, true),
  detachWorktreeSharedDir: (worktreePath: string, relDir: string) =>
    callDesktop<void>("DetachWorktreeSharedDir", worktreePath, relDir, true),
  pruneProjectWorktrees: (projectIDOrDir: string) =>
    callDesktop<void>("PruneProjectWorktrees", projectIDOrDir, true),
  saveWorktreePolicy: (policy: WorktreePolicySpec) =>
    callDesktop<EffectiveWorktreePolicy>("SaveWorktreePolicy", policy, true),
  saveGitHubPolicy: (policy: GitHubPolicySpec) =>
    callDesktop<EffectiveGitHubPolicy>("SaveGitHubPolicy", policy, true),
  saveProjectWorktree: (projectID: string, spec: ProjectWorktreeSpec) =>
    callDesktop<unknown>("SaveProjectWorktree", projectID, spec, true),

  inspectProjectDatabase: async (projectDir: string): Promise<DBOverview> => {
    const raw = await callDesktop<Partial<DBOverview>>("InspectProjectDatabase", projectDir);
    return {
      configured: Boolean(raw.configured),
      driver: raw.driver ?? "",
      target_summary: raw.target_summary ?? "",
      source_file: raw.source_file ?? "",
      tables: (raw.tables ?? []).map((t) => ({ ...t, columns: t.columns ?? [] })),
      error: raw.error,
    };
  },
  previewProjectDatabaseTable: async (
    projectDir: string,
    schemaName: string,
    tableName: string,
    limit = 50,
    offset = 0,
  ): Promise<DBTablePreview> => {
    const raw =
      offset > 0
        ? await callDesktop<Partial<DBTablePreview>>(
            "PreviewProjectDatabaseTablePage",
            projectDir,
            schemaName,
            tableName,
            limit,
            offset,
          )
        : await callDesktop<Partial<DBTablePreview>>(
            "PreviewProjectDatabaseTable",
            projectDir,
            schemaName,
            tableName,
            limit,
          );
    return {
      schema: raw.schema ?? schemaName,
      table: raw.table ?? tableName,
      columns: raw.columns ?? [],
      rows: raw.rows ?? [],
      truncated: Boolean(raw.truncated),
    };
  },

  openGitDiffWindow: (projectDir: string, hash: string, title = "") =>
    callDesktop<void>("OpenGitDiffWindow", projectDir, hash, title),
  openProjectWindow: (projectID: string, title = "", tab = "") =>
    callDesktop<void>("OpenProjectWindow", projectID, title, tab),
  openGitWorkbenchWindow: (projectID: string, projectDir: string, branch = "", title = "") =>
    callDesktop<void>("OpenGitWorkbenchWindow", projectID, projectDir, branch, title),
  openProjectDBWindow: (projectID: string, projectDir: string, title = "") =>
    callDesktop<void>("OpenProjectDBWindow", projectID, projectDir, title),
  inspectWorktreeReap: async (target: string, req: projects_ReapRequest = {}) =>
    (await callDesktop<projects_ReapCandidate[] | null>("InspectWorktreeReap", target, req)) ?? [],
  planWorktreeReap: (target: string, req: projects_ReapRequest = {}) =>
    callDesktop<projects_ReapPlanResult>("PlanWorktreeReap", target, req),
  executeWorktreeReap: (
    target: string,
    planDigest: string,
    confirm: safety_ConfirmToken = { confirmed: true, plan_digest: planDigest },
  ) => callDesktop<projects_ReapExecResult>("ExecuteWorktreeReap", target, planDigest, confirm),
  getWorktreeLeases: (target: string) => callDesktop<core_WorktreeLeasesView>("GetWorktreeLeases", target),
  cleanupOrphanWorktreeLease: (
    target: string,
    worktreePath: string,
    process: safety_ProcessIdentity,
    confirm: safety_ConfirmToken = { confirmed: true },
  ) => callDesktop<core_CleanupOrphanLeaseResult>("CleanupOrphanWorktreeLease", target, worktreePath, process, confirm),
  getWorktreeSpotlight: (target: string) => callDesktop<core_WorktreeSpotlightStatus>("GetWorktreeSpotlight", target),
  startWorktreeSpotlight: (target: string, listenAddr: string, spotlightTarget: projects_SpotlightTarget) =>
    callDesktop<core_WorktreeSpotlightStatus>("StartWorktreeSpotlight", target, listenAddr, spotlightTarget),
  switchWorktreeSpotlight: (target: string, spotlightTarget: projects_SpotlightTarget) =>
    callDesktop<core_WorktreeSpotlightStatus>("SwitchWorktreeSpotlight", target, spotlightTarget),
  stopWorktreeSpotlight: (target: string) => callDesktop<void>("StopWorktreeSpotlight", target),
  applyWorktreeStateForks: (req: projects_StateForkRequest, confirm: safety_ConfirmToken = { confirmed: true }) =>
    callDesktop<projects_StateForkResult>("ApplyWorktreeStateForks", req, confirm),
  destroyWorktreeStateForks: (
    operationID: string,
    postgresURL = "",
    confirm: safety_ConfirmToken = { confirmed: true },
  ) => callDesktop<core_DestroyWorktreeStateForksResult>("DestroyWorktreeStateForks", operationID, postgresURL, confirm),
};

export const actionApi = {
  extensions: (id: string) => callDesktop<ProjectExtensions>("GetProjectExtensions", id),
  read: (project: string, kind: ProjectExtensionKind, id: string) => callDesktop<string>("ReadProjectExtension", project, kind, id),
  attributionPreview: (project: string, raw: string) => callDesktop<{ matches: string[]; conflicts: string[] }>("PreviewProjectAttribution", project, raw),
  save: (project_id: string, kind: ProjectExtensionKind, id: string, toml: string) => callDesktop<string>("SaveProjectExtension", { project_id, kind, id, toml }),
  backups: (id: string, tree: string) => callDesktop<ProjectBackup[]>("GetProjectBackups", id, tree),
  openBackup: (project: string, tree: string, id: string) => callDesktop<void>("OpenProjectBackup", project, tree, id),
  runs: async (id = "") => (await callDesktop<ActionRun[] | null>("GetProjectActionRuns", id)) ?? [],
  run: (id: string) => callDesktop<ActionRun>("GetProjectAction", id),
  cancel: (runID: string) => callDesktop<void>("CancelActionRun", runID),
  logs: (id: string, cursor: number) => callDesktop<{ lines: LogLine[]; next_cursor: number }>("GetProjectActionLogs", id, cursor, 100),
  preview: (req: ActionRequest) => callDesktop<ActionPreview>("PreviewProjectAction", req),
  start: (req: ActionRequest) => callDesktop<ActionRun>("StartProjectAction", req),
  show: (id = "") => callDesktop<void>("OpenAgentActivity", id),
  logPlugin: (run: string, plugin: string, action: string) => callDesktop<void>("OpenActionLogPlugin", run, plugin, action),
  approvals: async () => (await callDesktop<ApprovalRequest[] | null>("ListPendingApprovals")) ?? [],
  resolveApproval: (id: string, approved: boolean, sessionMinutes = 0) =>
    callDesktop<ActionRun>("ResolvePendingApproval", id, approved, sessionMinutes, true),
};
