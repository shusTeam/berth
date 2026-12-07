import { getRecycleGroupLabel, type RecycleGroupKey } from "../../api/viewModels";
import { describeHostLiveState } from "../../workspaces/hosts/shared/hostLiveState";
import { t } from "../../i18n";
import type { ActivityValue } from "../../state/activity";
import type { HostsValue } from "../../state/hosts";
import type { MachineValue } from "../../state/machine";
import type { NavValue } from "../../state/nav";
import type { PluginsValue } from "../../state/plugins";
import type { ProjectsValue } from "../../state/projects";
import type { SettingsValue } from "../../state/settings";
import type { SpaceValue } from "../../state/space";
import type { RightPaneContextKey, RightWorkbenchTarget } from "../../ui/shell";

export type RightPaneTargetData =
  Pick<NavValue, "activeProjectId" | "activeSSHHostId"> &
  Pick<HostsValue, "sshHosts" | "sshProbes"> &
  Pick<ProjectsValue, "fleet" | "githubRepos" | "starredRepos"> &
  Pick<MachineValue, "runtime" | "livePorts" | "docker"> &
  Pick<SpaceValue, "storage"> &
  Pick<ActivityValue, "runs" | "approvals" | "activityJournals"> &
  Pick<PluginsValue, "extPlugins" | "builtinPlugins"> &
  Pick<SettingsValue, "sync">;

export function getSpaceCategoryLabel(catKey: string): string {
  switch (catKey) {
    case "cache":
    case "artifact":
    case "docker":
    case "toolchain":
    case "backup":
      return getRecycleGroupLabel(catKey as RecycleGroupKey);
    case "all":
      return t("settings.spaceCategory.all");
    case "safe":
      return t("settings.spaceCategory.safe");
    case "project-data":
      return t("settings.spaceCategory.projectData");
    case "applications":
      return t("settings.spaceCategory.applications");
    case "personal":
      return t("settings.spaceCategory.personal");
    case "system":
      return t("settings.spaceCategory.system");
    case "trash":
      return t("settings.spaceCategory.trash");
    default:
      return catKey;
  }
}

/**
 * 表单/动作类右栏 kind（不是列表实体）：可见实体列表登记后对它们不做存在性校正，
 * 也不参与「默认目标取可见列表第一项」的实体解析。
 */
export const RIGHT_PANE_FORM_KINDS: ReadonlySet<string> = new Set([
  "project-import",
  "host-vault-extras",
  "host-batch",
  "ssh-backup-create",
  "ssh-migrate",
  "space-relocate",
]);

function projectTarget(data: RightPaneTargetData, projectId: string): RightWorkbenchTarget | null {
  const proj = (data.fleet?.projects ?? []).find((p) => p.id === projectId && !p.archived) ?? null;
  if (!proj) return null;
  return {
    id: `project:${proj.id}`,
    contextKey: "projects:local",
    workspace: "projects",
    kind: "project",
    entityId: proj.id,
    title: proj.name,
    subtitle: proj.local_path,
    icon: "fleet",
    iconSrc: proj.logo_data_url,
    dotTone: proj.running_count > 0 ? "ok" : "neutral",
    tab: "services",
  };
}

function hostTarget(data: RightPaneTargetData, hostId: string): RightWorkbenchTarget | null {
  const host = (data.sshHosts ?? []).find((h) => h.id === hostId) ?? null;
  if (!host) return null;
  const live = describeHostLiveState(host, data.sshProbes[host.id]);
  return {
    id: `host:${host.id}`,
    contextKey: "hosts:host",
    workspace: "hosts",
    kind: "host",
    entityId: host.id,
    title: host.name,
    subtitle: `${host.user}@${host.host}:${host.port}`,
    icon: "server",
    dotTone: live.tone,
    tab: "overview",
  };
}

function backupSnapsTarget(policyId: string): RightWorkbenchTarget {
  return {
    id: `ssh-backup-snaps:${policyId}`,
    contextKey: "hosts:backup",
    workspace: "hosts",
    kind: "ssh-backup-snaps",
    entityId: policyId,
    title: t("settings.dock.sshSnapsTitle"),
    subtitle: t("settings.dock.sshBackupSub"),
    icon: "transfer",
  };
}

function placementTarget(data: RightPaneTargetData, itemId: string): RightWorkbenchTarget | null {
  const item = (data.storage?.placement.items ?? []).find((it) => it.id === itemId) ?? null;
  if (!item) return null;
  return {
    id: `space-placement:${item.id}`,
    contextKey: "space:volumes",
    workspace: "space",
    kind: "space-placement",
    entityId: item.id,
    title: item.label || item.id,
    subtitle: item.current_path,
    icon: "storage",
  };
}

function categoryTarget(catKey: string): RightWorkbenchTarget {
  return {
    id: `space-category:${catKey}`,
    contextKey: "space:reclaim",
    workspace: "space",
    kind: "space-category",
    entityId: catKey,
    title: getSpaceCategoryLabel(catKey),
    subtitle: t("settings.dock.recycleSub"),
    icon: "trash",
  };
}

function remoteRepoTarget(data: RightPaneTargetData, contextKey: "projects:remote" | "projects:starred", fullName: string): RightWorkbenchTarget | null {
  if (contextKey === "projects:starred") {
    const repo = data.starredRepos.find((r) => r.full_name === fullName) ?? null;
    if (!repo) return null;
    return {
      id: `remote-repo:${repo.full_name}`,
      contextKey,
      workspace: "projects",
      kind: "remote-repo",
      entityId: repo.full_name,
      title: repo.full_name,
      subtitle: repo.description || t("common.v2.dock.starredRepoSub"),
      icon: "globe",
      extra: { source: "starred" },
    };
  }
  const repo = data.githubRepos.find((r) => r.name_with_owner === fullName) ?? null;
  if (!repo) return null;
  return {
    id: `remote-repo:${repo.name_with_owner}`,
    contextKey,
    workspace: "projects",
    kind: "remote-repo",
    entityId: repo.name_with_owner,
    title: repo.name_with_owner,
    subtitle: repo.description || t("common.v2.dock.remoteRepoSub"),
    icon: "globe",
    extra: { source: "remote" },
  };
}

function unregTarget(data: RightPaneTargetData, pidText: string): RightWorkbenchTarget | null {
  const u = (data.runtime?.unregistered ?? []).find((item) => String(item.identity.pid) === pidText) ?? null;
  if (!u) return null;
  return {
    id: `machine-unreg:${u.identity.pid}`,
    contextKey: "machine:gate",
    workspace: "machine",
    kind: "machine-unreg",
    entityId: String(u.identity.pid),
    title: u.short_label || u.identity.name || u.identity.exe || `PID ${u.identity.pid}`,
    subtitle: `PID ${u.identity.pid}`,
    icon: "terminal",
  };
}

function portTarget(data: RightPaneTargetData, portText: string): RightWorkbenchTarget | null {
  const port = Number(portText);
  if (!Number.isFinite(port) || port <= 0) return null;
  const known =
    (data.runtime?.port_listeners ?? []).some((p) => p.port === port) || data.livePorts.some((p) => p.port === port);
  if (!known) return null;
  return {
    id: `machine-port:${port}`,
    contextKey: "machine:ports",
    workspace: "machine",
    kind: "machine-port",
    entityId: String(port),
    title: t("runtime.env.portTitle", { port }),
    subtitle: t("common.v2.dock.portDetailSub"),
    icon: "layers",
  };
}

function containerTarget(data: RightPaneTargetData, containerId: string): RightWorkbenchTarget | null {
  const c = (data.docker?.containers ?? []).find((item) => item.id === containerId) ?? null;
  if (!c) return null;
  return {
    id: `machine-container:${c.id}`,
    contextKey: "machine:docker",
    workspace: "machine",
    kind: "machine-container",
    entityId: c.id,
    title: c.name,
    subtitle: c.image_name,
    icon: "container",
  };
}

function runTarget(data: RightPaneTargetData, contextKey: "activity:running" | "activity:agent", runId: string): RightWorkbenchTarget | null {
  const run = data.runs.find((r) => r.run_id === runId) ?? null;
  if (!run) return null;
  return {
    id: `activity-run:${run.run_id}`,
    contextKey,
    workspace: "activity",
    kind: "activity-run",
    entityId: run.run_id,
    title: run.title,
    subtitle: run.project_id || run.category,
    icon: "activity",
  };
}

function approvalTarget(data: RightPaneTargetData, approvalId: string): RightWorkbenchTarget | null {
  const ap = data.approvals.find((a) => a.id === approvalId) ?? null;
  if (!ap) return null;
  return {
    id: `activity-approval:${ap.id}`,
    contextKey: "activity:running",
    workspace: "activity",
    kind: "activity-approval",
    entityId: ap.id,
    title: ap.command,
    subtitle: ap.reason || ap.host_id,
    icon: "shield",
  };
}

function journalTarget(data: RightPaneTargetData, operationId: string): RightWorkbenchTarget | null {
  const j = data.activityJournals.find((item) => item.operation_id === operationId) ?? null;
  if (!j) return null;
  return {
    id: `activity-journal:${j.operation_id}`,
    contextKey: "activity:history",
    workspace: "activity",
    kind: "activity-journal",
    entityId: j.operation_id,
    title: j.operation,
    subtitle: t("common.v2.dock.journalSteps", { count: j.steps.length }),
    icon: "logs",
  };
}

function pluginTarget(data: RightPaneTargetData, contextKey: "plugins:discover" | "plugins:installed", pluginId: string): RightWorkbenchTarget | null {
  const ext = data.extPlugins?.plugins.find((p) => p.id === pluginId) ?? null;
  if (ext) {
    return {
      id: `plugin-ext:${ext.id}`,
      contextKey,
      workspace: "plugins",
      kind: "plugin-ext",
      entityId: ext.id,
      title: ext.name,
      subtitle: ext.summary,
      icon: "puzzle",
    };
  }
  const builtin = data.builtinPlugins?.find((p) => p.id === pluginId) ?? null;
  if (!builtin) return null;
  return {
    id: `plugin-builtin:${builtin.id}`,
    contextKey,
    workspace: "plugins",
    kind: "plugin-builtin",
    entityId: builtin.id,
    title: builtin.name,
    subtitle: builtin.description,
    icon: "puzzle",
  };
}

function envRuleTarget(data: RightPaneTargetData, ruleKey: string): RightWorkbenchTarget | null {
  const ex = data.sync?.explained.find((item) => item.key === ruleKey) ?? null;
  if (!ex) return null;
  return {
    id: `env-rule:${ex.key}`,
    contextKey: "env:rules",
    workspace: "env",
    kind: "env-rule",
    entityId: ex.key,
    title: ex.key,
    subtitle: t("common.v2.dock.winningLayer", { layer: ex.winning_layer }),
    icon: "code",
  };
}

/** 按 contextKey 用 entityId 反查 data 数据并构建实体目标；查不到（不在数据里）返回 null。 */
function resolveEntityTarget(data: RightPaneTargetData, contextKey: RightPaneContextKey, entityId: string): RightWorkbenchTarget | null {
  switch (contextKey) {
    case "projects:local":
      return projectTarget(data, entityId);
    case "projects:remote":
    case "projects:starred":
      return remoteRepoTarget(data, contextKey, entityId);
    case "machine:gate":
      return unregTarget(data, entityId);
    case "machine:ports":
      return portTarget(data, entityId);
    case "machine:docker":
      return containerTarget(data, entityId);
    case "hosts:host":
      return hostTarget(data, entityId);
    case "hosts:backup":
      return backupSnapsTarget(entityId);
    case "space:volumes":
      return placementTarget(data, entityId);
    case "space:reclaim":
      return categoryTarget(entityId);
    case "activity:running":
      return runTarget(data, contextKey, entityId) ?? approvalTarget(data, entityId);
    case "activity:history":
      return journalTarget(data, entityId);
    case "activity:agent":
      return runTarget(data, contextKey, entityId);
    case "plugins:discover":
    case "plugins:installed":
      return pluginTarget(data, contextKey, entityId);
    case "env:rules":
      return envRuleTarget(data, entityId);
    default:
      return null;
  }
}

/**
 * 可见列表已登记时的默认目标解析：
 * 「当前选中实体（若在可见列表中）」优先，其次可见列表第一项；逐项用 data 数据反查，
 * 查不到实体的 id 跳过；全部查不到或列表为空时返回 null（右栏空状态）。
 */
function resolveVisibleDefault(
  data: RightPaneTargetData,
  contextKey: RightPaneContextKey,
  visibleIds: string[],
  preferredIds: (string | null | undefined)[],
): RightWorkbenchTarget | null {
  const ordered: string[] = [];
  for (const cand of preferredIds) {
    if (cand && visibleIds.includes(cand) && !ordered.includes(cand)) ordered.push(cand);
  }
  for (const id of visibleIds) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  for (const id of ordered) {
    const target = resolveEntityTarget(data, contextKey, id);
    if (target) return target;
  }
  return null;
}

/**
 * 构建当前 contextKey 的右栏默认目标（纯内容逻辑，不碰面板开合机制）。
 * - visibleIds 已登记（页面过滤后的可见实体 id 列表）：按可见列表解析，空列表返回 null；
 * - visibleIds 未登记：保持各工作区原有「选中实体优先、否则第一项、最后兜底表单」的逻辑。
 */
export function buildDefaultRightPaneTarget(args: {
  contextKey: RightPaneContextKey;
  data: RightPaneTargetData;
  visibleIds?: string[];
  storedTarget?: RightWorkbenchTarget | null;
}): RightWorkbenchTarget | null {
  const { contextKey, data, visibleIds, storedTarget } = args;

  if (visibleIds !== undefined) {
    if (visibleIds.length === 0) {
      if (contextKey !== "space:volumes") return null;
      return {
        id: "space-placement:empty",
        contextKey,
        workspace: "space",
        kind: "space-placement",
        entityId: "",
        title: t("common.v2.dock.placementTitle"),
        subtitle: t("common.v2.dock.placementEmptySub"),
        icon: "storage",
      };
    }
    const storedEntityId =
      storedTarget && storedTarget.contextKey === contextKey && !RIGHT_PANE_FORM_KINDS.has(storedTarget.kind)
        ? storedTarget.entityId
        : null;
    const activeId =
      contextKey === "projects:local" ? data.activeProjectId : contextKey === "hosts:host" ? data.activeSSHHostId : null;
    return resolveVisibleDefault(data, contextKey, visibleIds, [storedEntityId, activeId]);
  }

  if (contextKey === "projects:local") {
    const projects = (data.fleet?.projects ?? []).filter((p) => !p.archived);
    const chosen = projects.find((p) => p.id === data.activeProjectId) ?? projects[0] ?? null;
    if (chosen) return projectTarget(data, chosen.id);
    return {
      id: "project-import",
      contextKey: "projects:local",
      workspace: "projects",
      kind: "project-import",
      entityId: "import",
      title: t("settings.dock.projectImportTitle"),
      subtitle: t("settings.dock.projectImportSub"),
      icon: "folder",
      extra: { mode: "scan" },
    };
  }

  if (contextKey === "hosts:host") {
    const hosts = data.sshHosts ?? [];
    const chosen = hosts.find((h) => h.id === data.activeSSHHostId) ?? hosts[0] ?? null;
    if (chosen) return hostTarget(data, chosen.id);
    return null;
  }

  if (contextKey === "hosts:backup") {
    return {
      id: "ssh-backup-create",
      contextKey: "hosts:backup",
      workspace: "hosts",
      kind: "ssh-backup-create",
      entityId: "create",
      title: t("settings.dock.sshBackupCreateTitle"),
      subtitle: t("settings.dock.sshBackupSub"),
      icon: "transfer",
    };
  }

  if (contextKey === "space:volumes") {
    const problems = (data.storage?.placement.items ?? []).filter((it) => it.problem && it.decision !== "declined");
    if (problems[0]) return placementTarget(data, problems[0].id);
    return null;
  }

  if (contextKey === "space:reclaim") {
    return categoryTarget("cache");
  }

  if (contextKey === "projects:starred") {
    const s0 = data.starredRepos[0];
    return s0 ? remoteRepoTarget(data, contextKey, s0.full_name) : null;
  }

  if (contextKey === "projects:remote") {
    const g0 = data.githubRepos[0];
    return g0 ? remoteRepoTarget(data, contextKey, g0.name_with_owner) : null;
  }

  if (contextKey === "machine:gate") {
    const u0 = data.runtime?.unregistered[0];
    return u0 ? unregTarget(data, String(u0.identity.pid)) : null;
  }

  if (contextKey === "machine:ports") {
    const p0 = data.runtime?.port_listeners?.[0] ?? data.livePorts[0];
    if (p0) {
      const port = "port" in p0 ? p0.port : 0;
      if (port > 0) return portTarget(data, String(port));
    }
    return null;
  }

  if (contextKey === "machine:docker") {
    const c0 = data.docker?.containers[0];
    return c0 ? containerTarget(data, c0.id) : null;
  }

  if (contextKey === "activity:running") {
    if (data.approvals[0]) return approvalTarget(data, data.approvals[0].id);
    if (data.runs[0]) return runTarget(data, contextKey, data.runs[0].run_id);
    return null;
  }

  if (contextKey === "activity:history") {
    const j0 = data.activityJournals[0];
    return j0 ? journalTarget(data, j0.operation_id) : null;
  }

  if (contextKey === "activity:agent") {
    const r0 = data.runs[0];
    return r0 ? runTarget(data, contextKey, r0.run_id) : null;
  }

  if (contextKey === "plugins:discover" || contextKey === "plugins:installed") {
    const ep0 =
      contextKey === "plugins:installed"
        ? data.extPlugins?.plugins.find((p) => p.installed)
        : data.extPlugins?.plugins[0];
    if (ep0) return pluginTarget(data, contextKey, ep0.id);
    const bp0 = data.builtinPlugins?.[0];
    return bp0 ? pluginTarget(data, contextKey, bp0.id) : null;
  }

  if (contextKey === "env:rules") {
    const ex0 = data.sync?.explained[0];
    return ex0 ? envRuleTarget(data, ex0.key) : null;
  }

  return null;
}
