import type { TaskManagerSnapshot } from "./actions";
import { normalizeRuntime } from "./normalizers";
import { callDesktop } from "./transport";
import type {
  core_UnlockFileHoldersResult,
  lockprobe_LockInspectResult,
  safety_ProcessIdentity,
} from "./types.gen";
import type {
  DockerInventory,
  MemorySample,
  MonitorHistoryView,
  MonitorHistoryWindow,
  MonitorView,
  ProcessIdentity,
  RuntimeSnapshot,
} from "./types";

export const runtimeApi = {
  getMonitor: (top = 0) => callDesktop<MonitorView>("GetMonitorSnapshot", top),
  getMonitorHistory: (window: MonitorHistoryWindow, keys: string[] = []) =>
    callDesktop<MonitorHistoryView>("GetMonitorHistory", window, keys),
  openServiceLogWindow: (project: string, name: string, container: string, sinceStart: boolean) =>
    callDesktop<void>("OpenServiceLogWindow", project, name, container, sinceStart),
  taskManager: () => callDesktop<TaskManagerSnapshot>("GetTaskManager"),
  refreshTaskManager: () => callDesktop<void>("RefreshTaskManager"),
  setTaskManagerVisible: (owner: string, visible: boolean) => callDesktop<void>("SetTaskManagerVisible", owner, visible),
  sampleMemory: (fresh = false) => callDesktop<MemorySample>("SampleMemory", fresh),
  getServiceStates: async () =>
    normalizeRuntime({ managed_services: await callDesktop<RuntimeSnapshot["managed_services"]>("GetServiceStates") }).managed_services,
  getRuntime: async (fresh = false): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("GetRuntimeWorkspace", fresh)),
  startProject: async (projectID: string, services: string[], approveCommand: boolean): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("StartProject", projectID, services, approveCommand)),
  stopProject: async (projectID: string): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("StopProject", projectID)),
  stopService: async (projectID: string, serviceName: string): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("StopService", projectID, serviceName)),
  restartService: async (projectID: string, serviceName: string): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("RestartService", projectID, serviceName)),
  getServiceLogs: async (projectID: string, serviceName: string, limit = 200): Promise<string[]> => {
    const lines = await callDesktop<string[] | null>("GetServiceLogs", projectID, serviceName, limit);
    return lines ?? [];
  },
  subscribeServiceLog: async (key: string, projectID: string, service: string, containerRef = "", sinceStart = true): Promise<string[]> =>
    (await callDesktop<string[] | null>("SubscribeServiceLog", key, projectID, service, containerRef, sinceStart)) ?? [],
  unsubscribeServiceLog: (key: string) => callDesktop<void>("UnsubscribeServiceLog", key),
  stopUnregistered: async (id: ProcessIdentity): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("StopUnregistered", id)),
  adoptUnregistered: (projectName: string, localPath: string, serviceName: string, command: string, port: number) =>
    callDesktop<object>("AdoptUnregistered", projectName, localPath, serviceName, command, port),
  adoptAndRestartService: async (
    identity: ProcessIdentity,
    projectName: string,
    localPath: string,
    serviceName: string,
    command: string,
    port: number,
    confirmed = true,
  ): Promise<RuntimeSnapshot> =>
    normalizeRuntime(
      await callDesktop<Partial<RuntimeSnapshot>>(
        "AdoptAndRestartService",
        identity,
        projectName,
        localPath,
        serviceName,
        command,
        port,
        confirmed,
      ),
    ),
  startProjectWithOverrides: async (
    projectID: string,
    services: string[],
    portOverrides: Record<string, number>,
    confirmed = true,
  ): Promise<RuntimeSnapshot> =>
    normalizeRuntime(
      await callDesktop<Partial<RuntimeSnapshot>>(
        "StartProjectWithOverrides",
        projectID,
        services,
        portOverrides,
        confirmed,
      ),
    ),
  /** 本机页轻量读取：只列容器，不连带磁盘审计、项目扫描和工具缓存测量。 */
  getDockerContainers: async (fresh = false): Promise<DockerInventory> => {
    const res = await callDesktop<Partial<DockerInventory>>("GetDockerContainers", fresh);
    return {
      available: res.available ?? false,
      unavailable_reason: res.unavailable_reason,
      containers: res.containers ?? [],
      images: [],
      volumes: [],
      notes: [],
    };
  },
  controlDockerContainer: async (ref: string, action: "stop" | "start" | "restart"): Promise<RuntimeSnapshot> =>
    normalizeRuntime(await callDesktop<Partial<RuntimeSnapshot>>("ControlDockerContainer", ref, action)),
  getDockerContainerLogs: async (ref: string, limit = 200, sinceStart = true): Promise<string[]> => {
    const lines = await callDesktop<string[] | null>("GetDockerContainerLogs", ref, limit, sinceStart);
    return lines ?? [];
  },
  getIgnoredPatterns: async () => (await callDesktop<string[] | null>("GetIgnoredProcessPatterns")) ?? [],
  setIgnoredPatterns: async (patterns: string[]) =>
    (await callDesktop<string[] | null>("SetIgnoredProcessPatterns", patterns, true)) ?? [],
  openPortsWindow: () => callDesktop<void>("OpenPortsWindow"),
  openDockerWindow: () => callDesktop<void>("OpenDockerWindow"),
  inspectFileLocks: (targetPath: string, includeOSProbe = false, timeoutMs = 1500) =>
    callDesktop<lockprobe_LockInspectResult>("InspectFileLocks", targetPath, includeOSProbe, timeoutMs),
  unlockFileHolders: (targetPath: string, holders: safety_ProcessIdentity[], confirmed = true) =>
    callDesktop<core_UnlockFileHoldersResult>("UnlockFileHolders", targetPath, holders, confirmed),
};
