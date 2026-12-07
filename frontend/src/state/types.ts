import type {
  ExtPluginView,
  InspectFacts,
  ManagedServiceView,
  PluginState,
  ProjectGateReport,
} from "../api/types";
import type { WorkspaceKey } from "../ui/shell";

export type ProjectsSubTab = "local" | "remote" | "starred";
export type MachineSubTab = "resources" | "gate" | "ports" | "docker";
export type HostsSubTab = "library" | "live" | "sessions" | "backup" | "vault" | "batch";
export type SpaceSubTab = "volumes" | "recycle";
export type EnvSubTab = "toolchains" | "rules" | "path" | "agent";
export type PluginsSubTab = "discover" | "installed" | "openers";
export type SettingsSubTab = "appearance" | "statusbar" | "activity_win" | "sync" | "accounts" | "startup";
export type ActivitySubTab = "running" | "history" | "agent";
export type FleetFilter = "all" | "running" | "dirty" | "artifacts" | "unregistered";
/** 有首屏骨架的分区：读取失败记在分区上，由该页就地说明并重试，不走全局横幅。 */
export type ReadErrorKey = "fleet" | "storage" | "sync" | "statusLayout" | "extPlugins" | "builtinPlugins";

/** 功能入口对插件的统一判断：ready 可用；disabled 已安装未启用或未就绪；not_installed 目录里有但未安装；unsupported 目录里没有；unknown 目录尚未读到，不下结论。 */
export type PluginCapabilityState = "ready" | "disabled" | "not_installed" | "unsupported" | "unknown";
export interface PluginCapability {
  state: PluginCapabilityState;
  plugin: ExtPluginView | null;
  name: string | null;
}

export interface NavIntent {
  workspace: WorkspaceKey;
  projectsTab?: ProjectsSubTab;
  machineTab?: MachineSubTab;
  hostsTab?: HostsSubTab;
  spaceTab?: SpaceSubTab;
  envTab?: EnvSubTab;
  pluginsTab?: PluginsSubTab;
  /** 插件页滚动并展开该插件的卡片。 */
  pluginId?: string;
  settingsTab?: SettingsSubTab;
  activityTab?: ActivitySubTab;
  fleetFilter?: FleetFilter;
  highlightPid?: number;
  openProjectId?: string;
  openHostId?: string;
}

export interface ProjectWorkbenchEntry {
  facts: InspectFacts;
  gate: ProjectGateReport | null;
}

export type ServiceIntent = "start" | "stop" | "restart";
export const serviceControlKey = (project: string, service?: string) => JSON.stringify([project, service ?? ""]);

export interface PendingStartApproval {
  project: string;
  service?: string;
  services: ManagedServiceView[];
}

export type RightPaneEntityType =
  | "project"
  | "project-import"
  | "remote-repo"
  | "machine-unreg"
  | "machine-port"
  | "machine-container"
  | "host"
  | "host-vault-extras"
  | "host-batch"
  | "ssh-backup-create"
  | "ssh-backup-snaps"
  | "ssh-migrate"
  | "space-placement"
  | "space-relocate"
  | "space-category"
  | "activity-run"
  | "activity-journal"
  | "activity-approval"
  | "plugin-ext"
  | "plugin-builtin"
  | "env-rule"
  | "";

/**
 * ADR 0046 四级披露右侧面板开关规则：
 * - 重工作台：projects:local、hosts:vault|monitor|backup、space:*
 * - 轻检查器：projects:remote|starred、machine:gate|ports|docker、activity:*、plugins:discover|installed、env:rules
 * - 严守单栏不启用：overview、machine:resources、hosts:workbench|sftp、env:toolchains|path|agent、plugins:openers、settings:*
 */
export function isRightPaneEnabledView(view: {
  workspace: WorkspaceKey;
  projectsTab?: ProjectsSubTab;
  machineTab?: MachineSubTab;
  hostsTab?: HostsSubTab;
  envTab?: EnvSubTab;
  pluginsTab?: PluginsSubTab;
}): boolean {
  if (view.workspace === "projects") return true;
  if (view.workspace === "machine") {
    return view.machineTab === "gate" || view.machineTab === "ports" || view.machineTab === "docker";
  }
  if (view.workspace === "hosts") {
    return view.hostsTab === "library" || view.hostsTab === "live" || view.hostsTab === "backup";
  }
  if (view.workspace === "space") return true;
  if (view.workspace === "activity") return true;
  if (view.workspace === "plugins") {
    return view.pluginsTab === "discover" || view.pluginsTab === "installed";
  }
  if (view.workspace === "env") {
    return view.envTab === "rules";
  }
  return false;
}

export interface RightDockFocusTarget {
  entityType: RightPaneEntityType;
  entityId: string;
  tab?: string;
  workspace?: WorkspaceKey;
  title?: string;
  extra?: Record<string, string>;
  forceOpen?: boolean;
  fullscreen?: boolean;
  nonce: number;
}

/** 先查外部插件目录，再查内置插件（如传感器）；内置插件只有“未启用 / 异常 / 本平台不支持 / 就绪”几种。 */
export function resolvePluginCapability(
  plugins: ExtPluginView[] | undefined,
  builtins: PluginState[] | null | undefined,
  id: string,
): PluginCapability {
  const plugin = plugins?.find((p) => p.id === id) ?? null;
  if (plugin) {
    const name = plugin.name;
    if (!plugin.installed) return { state: "not_installed", plugin, name };
    if (!plugin.enabled || !plugin.ready) return { state: "disabled", plugin, name };
    return { state: "ready", plugin, name };
  }
  const builtin = builtins?.find((p) => p.id === id);
  if (!builtin) {
    // 外部目录或内置列表还没读到时不能断言“没有提供”，交给调用方暂不提示。
    if (!plugins || !builtins) return { state: "unknown", plugin: null, name: null };
    return { state: "unsupported", plugin: null, name: null };
  }
  if (builtin.status === "unsupported") return { state: "unsupported", plugin: null, name: builtin.name };
  if (!builtin.enabled || builtin.status === "failed" || builtin.status === "off") {
    return { state: "disabled", plugin: null, name: builtin.name };
  }
  return { state: "ready", plugin: null, name: builtin.name };
}
