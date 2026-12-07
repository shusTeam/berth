import type { ActionRun } from "./actions";
import { callDesktop } from "./transport";
import type {
  RemoteRecipeSpec,
  SSHBackupPolicy,
  SSHBackupSnapshot,
  SSHComposeStackFiles,
  SSHConfigCandidate,
  SSHExecResult,
  SSHFirewallOverview,
  SSHHardeningOptions,
  SSHHardeningResult,
  SSHHostAssetProfile,
  SSHHostEntry,
  SSHHostOpsSnapshot,
  SSHHostProbe,
  SSHHostView,
  SSHImportedKeyResult,
  SSHKnownHostEntryView,
  SSHManagedKeyInfo,
  SSHMigrationCandidate,
  SSHMigrationSpec,
  SSHPoolStats,
  SSHRemoteCronItem,
  SSHRemoteDirListing,
  SSHRemoteFileContent,
  SSHRemoteFileEntry,
  SSHRemotePanelDetail,
  SSHRemoteProcessItem,
  SSHRemoteTransferResult,
  SSHReverseProxySpec,
  SSHSitesOverview,
  SSHStacksOverview,
  SSHStatefulExecResult,
  SSHTerminalAttachResult,
  SSHTerminalSession,
  SSHTestResult,
  SSHTunnelSpec,
  SSHTunnelView,
  SSHWorkspaceState,
} from "./types";

export const hostsApi = {
  listSSHHosts: async (): Promise<SSHHostView[]> =>
    (await callDesktop<SSHHostView[] | null>("ListSSHHosts")) ?? [],
  saveSSHHost: (entry: SSHHostEntry, secret = "") => callDesktop<SSHHostView>("SaveSSHHost", entry, secret),
  deleteSSHHost: (id: string) => callDesktop<void>("DeleteSSHHost", id),
  testSSHHost: (id: string) => callDesktop<SSHTestResult>("TestSSHHost", id),
  trustSSHHostKey: (id: string, planId: string, planDigest: string) =>
    callDesktop<void>("TrustSSHHostKey", id, planId, planDigest),
  execSSHHost: (id: string, command: string, confirmed = false) =>
    callDesktop<SSHExecResult>("ExecSSHHost", id, command, confirmed),
  execSSHStateful: (hostID: string, command: string, confirmed = false) =>
    callDesktop<SSHStatefulExecResult>("ExecSSHStateful", hostID, command, confirmed),
  openSSHHostTerminal: (id: string) =>
    callDesktop<void>("OpenSSHHostTerminal", id),
  openSSHHostSystemTerminal: (id: string) =>
    callDesktop<void>("OpenSSHHostSystemTerminal", id),
  startSSHTerminal: (hostID: string, cols: number, rows: number, confirmed = false) =>
    callDesktop<SSHTerminalSession>("StartSSHTerminal", hostID, cols, rows, confirmed),
  startSSHContainerTerminal: (hostID: string, container: string, cols: number, rows: number, confirmed = false) =>
    callDesktop<SSHTerminalSession>("StartSSHContainerTerminal", hostID, container, cols, rows, confirmed),
  listSSHTerminals: async (): Promise<SSHTerminalSession[]> =>
    (await callDesktop<SSHTerminalSession[] | null>("ListSSHTerminals")) ?? [],
  attachSSHTerminal: (sessionID: string, cols: number, rows: number) =>
    callDesktop<SSHTerminalAttachResult>("AttachSSHTerminal", sessionID, cols, rows),
  writeSSHTerminal: (sessionID: string, data: string) =>
    callDesktop<void>("WriteSSHTerminal", sessionID, data),
  resizeSSHTerminal: (sessionID: string, cols: number, rows: number) =>
    callDesktop<void>("ResizeSSHTerminal", sessionID, cols, rows),
  closeSSHTerminal: (sessionID: string) =>
    callDesktop<void>("CloseSSHTerminal", sessionID),
  openSSHTerminalWindow: (hostID: string) =>
    callDesktop<void>("OpenSSHTerminalWindow", hostID),
  openSSHWorkbenchWindow: (hostID: string, sideTab = "") =>
    callDesktop<void>("OpenSSHWorkbenchWindow", hostID, sideTab),
  openSSHSFTPWindow: (hostID: string) =>
    callDesktop<void>("OpenSSHSFTPWindow", hostID),
  openSSHMonitorWindow: () =>
    callDesktop<void>("OpenSSHMonitorWindow"),
  openSSHHostWindow: (hostID: string, title = "", tab = "") =>
    callDesktop<void>("OpenSSHHostWindow", hostID, title, tab),
  openSSHBackupWindow: (hostID = "") =>
    callDesktop<void>("OpenSSHBackupWindow", hostID),
  openSSHNetworkWindow: (hostID = "") =>
    callDesktop<void>("OpenSSHNetworkWindow", hostID),

  inspectSSHHostOps: async (hostID: string): Promise<SSHHostOpsSnapshot> => {
    const raw = await callDesktop<Partial<SSHHostOpsSnapshot>>("InspectSSHHostOps", hostID);
    return {
      host_id: raw.host_id ?? hostID,
      sampled_at: raw.sampled_at ?? "",
      services: raw.services ?? [],
      containers: raw.containers ?? [],
      ports: raw.ports ?? [],
    };
  },
  controlSSHHostUnit: (
    hostID: string,
    kind: "systemd" | "docker",
    action: "start" | "stop" | "restart" | "reload" | "enable" | "disable" | "rm",
    target: string,
    confirmed = false,
  ) => callDesktop<SSHExecResult>("ControlSSHHostUnit", hostID, kind, action, target, confirmed),
  renameSSHGroup: (oldGroup: string, newGroup: string, confirmed = false) =>
    callDesktop<number>("RenameSSHGroup", oldGroup, newGroup, confirmed),
  getSSHWorkspaceState: async (): Promise<SSHWorkspaceState> => {
    const raw = await callDesktop<Partial<SSHWorkspaceState>>("GetSSHWorkspaceState");
    return {
      schema: raw.schema ?? 1,
      tabs: raw.tabs ?? [],
      active_tab_id: raw.active_tab_id,
      side_open: raw.side_open ?? true,
      side_tab: raw.side_tab ?? "ops",
      persistent_tunnels: raw.persistent_tunnels ?? [],
    };
  },
  saveSSHWorkspaceState: (state: SSHWorkspaceState) =>
    callDesktop<SSHWorkspaceState>("SaveSSHWorkspaceState", state),
  inspectSSHRemotePanel: async (hostID: string): Promise<SSHRemotePanelDetail> => {
    const raw = await callDesktop<Partial<SSHRemotePanelDetail>>("InspectSSHRemotePanel", hostID);
    return {
      detected: Boolean(raw.detected),
      kind: raw.kind,
      label: raw.label,
      version: raw.version,
      base_dir: raw.base_dir,
      port: raw.port,
      entrance: raw.entrance,
      active: Boolean(raw.active),
      memory_mb: raw.memory_mb,
      suites: raw.suites ?? [],
      entry_note: raw.entry_note,
      tunnel_url: raw.tunnel_url,
      tunnel_local_port: raw.tunnel_local_port,
    };
  },
  controlSSHRemotePanel: (
    hostID: string,
    action: "tunnel_open" | "inspect_entry" | "stop_panel_only" | "start_panel",
    confirmed = false,
  ) => callDesktop<SSHRemotePanelDetail>("ControlSSHRemotePanel", hostID, action, confirmed),
  getSSHHostAssets: async (hostID: string): Promise<SSHHostAssetProfile> => {
    const raw = await callDesktop<Partial<SSHHostAssetProfile>>("GetSSHHostAssets", hostID);
    return {
      extra_stack_dirs: raw.extra_stack_dirs ?? [],
      extra_site_files: raw.extra_site_files ?? [],
      extra_backup_paths: raw.extra_backup_paths ?? [],
      custom_sites: raw.custom_sites ?? [],
      custom_db_hooks: raw.custom_db_hooks ?? [],
    };
  },
  saveSSHHostAssets: (hostID: string, profile: SSHHostAssetProfile, confirmed = false) =>
    callDesktop<SSHHostAssetProfile>("SaveSSHHostAssets", hostID, profile, confirmed),
  discoverSSHAssetsWithAgent: (agentID: string, hostID: string, confirmed = false) =>
    callDesktop<ActionRun>("DiscoverSSHAssetsWithAgent", agentID, hostID, confirmed),

  listSSHComposeStacks: async (hostID: string): Promise<SSHStacksOverview> => {
    const raw = await callDesktop<Partial<SSHStacksOverview>>("ListSSHComposeStacks", hostID);
    return {
      docker_installed: Boolean(raw.docker_installed),
      compose_installed: Boolean(raw.compose_installed),
      stacks: (raw.stacks ?? []).map((st) => ({
        ...st,
        services: st.services ?? [],
        ports: st.ports ?? [],
      })),
      templates: raw.templates ?? [],
    };
  },
  readSSHComposeStackFiles: (hostID: string, stackDir: string) =>
    callDesktop<SSHComposeStackFiles>("ReadSSHComposeStackFiles", hostID, stackDir),
  saveSSHComposeStackFiles: (
    hostID: string,
    stackDir: string,
    composePath: string,
    composeYAML: string,
    envContent: string,
    confirmed = true,
  ) =>
    callDesktop<SSHExecResult>(
      "SaveSSHComposeStackFiles",
      hostID,
      stackDir,
      composePath,
      composeYAML,
      envContent,
      confirmed,
    ),
  controlSSHComposeStack: (
    hostID: string,
    stackDir: string,
    action: "up" | "stop" | "restart" | "pull_up" | "down",
    confirmed = false,
  ) => callDesktop<SSHExecResult>("ControlSSHComposeStack", hostID, stackDir, action, confirmed),
  createSSHComposeStack: (
    hostID: string,
    name: string,
    dir: string,
    composeYAML: string,
    envContent: string,
    startNow = true,
    confirmed = false,
  ) => callDesktop<SSHExecResult>("CreateSSHComposeStack", hostID, name, dir, composeYAML, envContent, startNow, confirmed),
  pruneSSHDocker: (hostID: string, mode: "images" | "system", confirmed = false) =>
    callDesktop<SSHExecResult>("PruneSSHDocker", hostID, mode, confirmed),
  listSSHRemoteSites: async (hostID: string): Promise<SSHSitesOverview> => {
    const raw = await callDesktop<Partial<SSHSitesOverview>>("ListSSHRemoteSites", hostID);
    return {
      gateways: raw.gateways ?? [],
      sites: raw.sites ?? [],
    };
  },
  saveSSHRemoteSiteConfig: (hostID: string, configPath: string, engine: string, content: string, confirmed = false) =>
    callDesktop<SSHExecResult>("SaveSSHRemoteSiteConfig", hostID, configPath, engine, content, confirmed),
  createSSHReverseProxySite: (hostID: string, spec: SSHReverseProxySpec, confirmed = false) =>
    callDesktop<SSHExecResult>("CreateSSHReverseProxySite", hostID, spec, confirmed),
  listSSHRemoteProcesses: async (hostID: string, sortBy: "cpu" | "mem" = "cpu", limit = 45): Promise<SSHRemoteProcessItem[]> =>
    (await callDesktop<SSHRemoteProcessItem[] | null>("ListSSHRemoteProcesses", hostID, sortBy, limit)) ?? [],
  killSSHRemoteProcess: (
    hostID: string,
    pid: number,
    signal: "TERM" | "KILL" = "TERM",
    expectedStartID = "",
    expectedComm = "",
    confirmed = false,
  ) => callDesktop<SSHExecResult>("KillSSHRemoteProcess", hostID, pid, signal, expectedStartID, expectedComm, confirmed),
  inspectSSHRemoteFirewall: async (hostID: string): Promise<SSHFirewallOverview> => {
    const raw = await callDesktop<Partial<SSHFirewallOverview>>("InspectSSHRemoteFirewall", hostID);
    return {
      backend: raw.backend ?? "none",
      active: Boolean(raw.active),
      ssh_port: raw.ssh_port ?? 22,
      rules: raw.rules ?? [],
    };
  },
  applySSHFirewallRule: async (
    hostID: string,
    op: "allow" | "deny" | "delete" | "enable" | "disable",
    portSpec: string,
    proto = "tcp",
    sourceIP = "",
    ruleNum = 0,
    expectedAction = "",
    expectedRawRule = "",
    confirmed = false,
  ): Promise<SSHFirewallOverview> => {
    const raw = await callDesktop<Partial<SSHFirewallOverview>>(
      "ApplySSHFirewallRule",
      hostID,
      op,
      portSpec,
      proto,
      sourceIP,
      ruleNum,
      expectedAction,
      expectedRawRule,
      confirmed,
    );
    return {
      backend: raw.backend ?? "none",
      active: Boolean(raw.active),
      ssh_port: raw.ssh_port ?? 22,
      rules: raw.rules ?? [],
    };
  },
  applySSHSystemTuning: (
    hostID: string,
    action: "enable_bbr" | "configure_swap" | "set_timezone" | "set_hostname" | "clean_system" | "reboot",
    value = "",
    confirmed = false,
  ) => callDesktop<SSHExecResult>("ApplySSHSystemTuning", hostID, action, value, confirmed),
  searchSSHRemoteFiles: async (hostID: string, rootDir: string, keyword: string): Promise<SSHRemoteFileEntry[]> =>
    (await callDesktop<SSHRemoteFileEntry[] | null>("SearchSSHRemoteFiles", hostID, rootDir, keyword)) ?? [],
  listSSHRemoteCronJobs: async (hostID: string): Promise<SSHRemoteCronItem[]> =>
    (await callDesktop<SSHRemoteCronItem[] | null>("ListSSHRemoteCronJobs", hostID)) ?? [],
  mutateSSHRemoteCronJob: async (
    hostID: string,
    op: "add" | "update" | "toggle" | "delete",
    index: number,
    schedule: string,
    command: string,
    confirmed = false,
  ): Promise<SSHRemoteCronItem[]> =>
    (await callDesktop<SSHRemoteCronItem[] | null>(
      "MutateSSHRemoteCronJob",
      hostID,
      op,
      index,
      schedule,
      command,
      confirmed,
    )) ?? [],

  listSSHBackupPolicies: async (): Promise<SSHBackupPolicy[]> =>
    ((await callDesktop<SSHBackupPolicy[] | null>("ListSSHBackupPolicies")) ?? []).map((p) => ({
      ...p,
      include_stacks: p.include_stacks ?? [],
      include_sites: p.include_sites ?? [],
      extra_paths: p.extra_paths ?? [],
    })),
  saveSSHBackupPolicy: (policy: SSHBackupPolicy, confirmed = false) =>
    callDesktop<SSHBackupPolicy>("SaveSSHBackupPolicy", policy, confirmed),
  deleteSSHBackupPolicy: (policyID: string, confirmed = false) =>
    callDesktop<void>("DeleteSSHBackupPolicy", policyID, confirmed),
  listSSHBackupSnapshots: async (policyID: string): Promise<SSHBackupSnapshot[]> =>
    (await callDesktop<SSHBackupSnapshot[] | null>("ListSSHBackupSnapshots", policyID)) ?? [],
  runSSHBackupNow: (policyID: string, confirmed = false) =>
    callDesktop<ActionRun>("RunSSHBackupNow", policyID, confirmed),
  restoreSSHBackupSnapshot: (policyID: string, snapshotID: string, targetHostID = "", confirmed = false) =>
    callDesktop<ActionRun>("RestoreSSHBackupSnapshot", policyID, snapshotID, targetHostID, confirmed),
  inspectSSHMigrationCandidate: async (sourceHostID: string): Promise<SSHMigrationCandidate> => {
    const raw = await callDesktop<Partial<SSHMigrationCandidate>>(
      "InspectSSHMigrationCandidate",
      sourceHostID,
    );
    return {
      host_id: raw.host_id ?? sourceHostID,
      host_name: raw.host_name ?? sourceHostID,
      primary_ip: raw.primary_ip,
      stacks: (raw.stacks ?? []).map((s) => ({ ...s, services: s.services ?? [], ports: s.ports ?? [] })),
      sites: raw.sites ?? [],
      db_containers: raw.db_containers ?? [],
      cron_count: raw.cron_count ?? 0,
    };
  },
  runSSHHostMigration: (spec: SSHMigrationSpec, confirmed = false) =>
    callDesktop<ActionRun>("RunSSHHostMigration", spec, confirmed),
  pickAndImportSSHKey: (hostHint = "") =>
    callDesktop<SSHImportedKeyResult | null>("PickAndImportSSHKey", hostHint),
  importSSHKeyContent: (fileName: string, rawContent: string, hostHint = "") =>
    callDesktop<SSHImportedKeyResult>("ImportSSHKeyContent", fileName, rawContent, hostHint),
  discoverSSHConfigHosts: async (): Promise<SSHConfigCandidate[]> =>
    (await callDesktop<SSHConfigCandidate[] | null>("DiscoverSSHConfigHosts")) ?? [],

  getSSHPoolStats: () => callDesktop<SSHPoolStats>("GetSSHPoolStats"),
  getCachedSSHProbes: async (): Promise<Record<string, SSHHostProbe>> =>
    (await callDesktop<Record<string, SSHHostProbe> | null>("GetCachedSSHProbes")) ?? {},
  probeSSHHost: (id: string) => callDesktop<SSHHostProbe>("ProbeSSHHost", id),
  grantSSHSessionApproval: (minutes = 30, scope = "session") =>
    scope && scope !== "session"
      ? callDesktop<SSHPoolStats>("GrantSSHSessionApprovalScoped", minutes, scope, true)
      : callDesktop<SSHPoolStats>("GrantSSHSessionApproval", minutes, true),
  revokeSSHSessionApproval: (scope = "") =>
    scope
      ? callDesktop<SSHPoolStats>("RevokeSSHSessionApprovalScope", scope)
      : callDesktop<SSHPoolStats>("RevokeSSHSessionApproval"),
  deploySSHManagedKey: (hostID: string, confirmed = false) => callDesktop<SSHHostView>("DeploySSHManagedKey", hostID, confirmed),
  getRemoteRecipes: async () => (await callDesktop<RemoteRecipeSpec[] | null>("GetRemoteRecipes")) ?? [],
  runRemoteRecipe: (hostID: string, recipeID: string, command: string, params: Record<string, string>, confirmed = false) =>
    callDesktop<ActionRun>("RunRemoteRecipe", hostID, recipeID, command, params, confirmed),
  rollbackRemoteRecipe: (hostID: string, recipeID: string, params: Record<string, string>, confirmed = false) =>
    callDesktop<ActionRun>("RollbackRemoteRecipe", hostID, recipeID, params, confirmed),
  listSSHRemoteDir: async (hostID: string, remotePath = "."): Promise<SSHRemoteDirListing> => {
    const raw = await callDesktop<Partial<SSHRemoteDirListing>>("ListSSHRemoteDir", hostID, remotePath);
    return {
      host_id: raw.host_id ?? hostID,
      path: raw.path ?? remotePath,
      entries: raw.entries ?? [],
    };
  },
  readSSHRemoteFile: (hostID: string, remotePath: string) =>
    callDesktop<SSHRemoteFileContent>("ReadSSHRemoteFile", hostID, remotePath),
  writeSSHRemoteFile: (hostID: string, remotePath: string, content: string, backup = true, confirmed = false) =>
    callDesktop<SSHRemoteTransferResult>("WriteSSHRemoteFile", hostID, remotePath, content, backup, confirmed),
  pickAndUploadSSHFile: (hostID: string, remoteDir: string, backup = true) =>
    callDesktop<SSHRemoteTransferResult | null>("PickAndUploadSSHFile", hostID, remoteDir, backup),
  pickAndDownloadSSHFile: (hostID: string, remotePath: string) =>
    callDesktop<SSHRemoteTransferResult | null>("PickAndDownloadSSHFile", hostID, remotePath),
  mkdirSSHRemote: (hostID: string, remotePath: string, confirmed = false) =>
    callDesktop<string>("MkdirSSHRemote", hostID, remotePath, confirmed),
  renameSSHRemote: (hostID: string, oldPath: string, newPath: string, confirmed = false) =>
    callDesktop<string>("RenameSSHRemote", hostID, oldPath, newPath, confirmed),
  removeSSHRemote: (hostID: string, remotePath: string, confirmed = false) =>
    callDesktop<void>("RemoveSSHRemote", hostID, remotePath, confirmed),
  chmodSSHRemote: (hostID: string, remotePath: string, modeOctal: string, confirmed = false) =>
    callDesktop<void>("ChmodSSHRemote", hostID, remotePath, modeOctal, confirmed),
  uploadSSHFileDirect: (hostID: string, localPath: string, remotePath: string, backup = true, confirmed = false) =>
    callDesktop<SSHRemoteTransferResult>("UploadSSHFileDirect", hostID, localPath, remotePath, backup, confirmed),
  downloadSSHFileDirect: (hostID: string, remotePath: string, localPath: string, confirmed = false) =>
    callDesktop<SSHRemoteTransferResult>("DownloadSSHFileDirect", hostID, remotePath, localPath, confirmed),
  pushAndRunSSHScript: (hostID: string, localPath: string, remoteDest = "", postCommand = "", confirmed = false) =>
    callDesktop<ActionRun>("PushAndRunSSHScript", hostID, localPath, remoteDest, postCommand, confirmed),
  suggestSSHHighPort: (hostID: string) =>
    callDesktop<number>("SuggestSSHHighPort", hostID),
  applySSHHardening: (opts: SSHHardeningOptions, confirmed = true) =>
    callDesktop<SSHHardeningResult>("ApplySSHHardening", opts, confirmed),
  finalizeSSHHardening: (hostID: string, newPort: number, disablePassword: boolean, confirmed = true) =>
    callDesktop<SSHHardeningResult>("FinalizeSSHHardening", hostID, newPort, disablePassword, confirmed),
  revertSSHHardening: (hostID: string, confirmed = true) =>
    callDesktop<SSHHardeningResult>("RevertSSHHardening", hostID, confirmed),
  saveSSHSudoPassword: (hostID: string, password: string, confirmed = true) =>
    callDesktop<void>("SaveSSHSudoPassword", hostID, password, confirmed),
  listSSHTunnels: async (): Promise<SSHTunnelView[]> =>
    (await callDesktop<SSHTunnelView[] | null>("ListSSHTunnels")) ?? [],
  startSSHTunnel: (spec: SSHTunnelSpec, confirmed = false) =>
    callDesktop<SSHTunnelView>("StartSSHTunnel", spec, confirmed),
  stopSSHTunnel: (id: string) =>
    callDesktop<void>("StopSSHTunnel", id),
  listSSHManagedKeys: async (): Promise<SSHManagedKeyInfo[]> =>
    (await callDesktop<SSHManagedKeyInfo[] | null>("ListSSHManagedKeys")) ?? [],
  listSSHKnownHosts: async (): Promise<SSHKnownHostEntryView[]> =>
    (await callDesktop<SSHKnownHostEntryView[] | null>("ListSSHKnownHosts")) ?? [],
  removeSSHKnownHost: (lineNumber: number, fingerprint: string, confirmed = true) =>
    callDesktop<void>("RemoveSSHKnownHost", lineNumber, fingerprint, confirmed),
};
