import type { ActionRun } from "./actions";
import { callDesktop } from "./transport";
import type { core_FastScanSnapshot, core_FastScanStartResult } from "./types.gen";
import type {
  DiskGauge,
  LocalDirListing,
  PlacementAudit,
  PlacementOldCacheMode,
  RelocationPlan,
  StorageWorkspaceRaw,
} from "./types";

export const spaceApi = {
  getVolumes: async () => (await callDesktop<DiskGauge[] | null>("GetVolumeOverview")) ?? [],
  getStorage: async (freshAudit = false, measureCaches = true): Promise<StorageWorkspaceRaw> => {
    const res = await callDesktop<Partial<StorageWorkspaceRaw>>("GetStorageWorkspace", freshAudit, measureCaches);
    const pl = res.placement;
    return {
      placement: {
        status: pl?.status ?? "ok",
        message: pl?.message ?? "",
        hot_root: pl?.hot_root ?? "",
        hot_free_gb: pl?.hot_free_gb ?? -1,
        min_free_gb: pl?.min_free_gb ?? 200,
        ask: pl?.ask ?? [],
        remind: pl?.remind ?? [],
        pending_restart: pl?.pending_restart ?? [],
        disks: pl?.disks ?? [],
        flows: pl?.flows ?? [],
        items: pl?.items ?? [],
        checked_at: pl?.checked_at ?? "",
        cached: pl?.cached ?? false,
      },
      volume_usage: res.volume_usage ?? [],
      scan_issues: res.scan_issues ?? {},
      scanned_at: res.scanned_at,
      tool_caches: res.tool_caches ?? [],
      toolchains: (res.toolchains ?? []).map((t) => ({ ...t, duplicates: t.duplicates ?? [] })),
      artifacts: (res.artifacts ?? []).map((g) => ({ ...g, entries: g.entries ?? [] })),
      docker: {
        available: res.docker?.available ?? false,
        unavailable_reason: res.docker?.unavailable_reason,
        containers: res.docker?.containers ?? [],
        images: (res.docker?.images ?? []).map((im) => ({
          ...im,
          tags: im.tags ?? [],
          container_refs: im.container_refs ?? [],
        })),
        volumes: (res.docker?.volumes ?? []).map((v) => ({
          ...v,
          container_refs: v.container_refs ?? [],
        })),
        build_cache: res.docker?.build_cache,
        notes: res.docker?.notes ?? [],
      },
      tasks: res.tasks ?? [],
      preflight: {
        blocked: res.preflight?.blocked ?? false,
        checks: res.preflight?.checks ?? [],
        software_list: res.preflight?.software_list ?? [],
      },
      relocation_backups: res.relocation_backups ?? [],
    };
  },
  startDeepVolumeScan: (mount: string) => callDesktop<ActionRun>("StartDeepVolumeScan", mount),
  planRelocation: (source: string, destination: string) => callDesktop<RelocationPlan>("PlanRelocation", source, destination),
  startRelocation: (plan: RelocationPlan, confirmed: boolean) => callDesktop<ActionRun>("StartRelocation", plan, confirmed),
  trashRelocationBackup: (operation: string) => callDesktop<void>("TrashRelocationBackup", operation),
  applyPlacement: (
    accept: string[],
    decline: string[],
    hotRoot = "",
    minFreeGB = 0,
    oldCacheMode?: PlacementOldCacheMode,
  ) =>
    oldCacheMode && oldCacheMode !== "keep"
      ? callDesktop<PlacementAudit>("ApplyPlacementWithMode", accept, decline, hotRoot, minFreeGB, oldCacheMode)
      : callDesktop<PlacementAudit>("ApplyPlacement", accept, decline, hotRoot, minFreeGB),
  cleanUserPath: () => callDesktop<Record<string, string[] | boolean>>("CleanUserPath"),
  cleanUserEnvDuplicates: () => callDesktop<Record<string, string[]>>("CleanUserEnvDuplicates"),
  fixWSLConfig: () => callDesktop<Record<string, string[] | boolean>>("FixWSLConfig"),
  miseUse: (spec: string) => callDesktop<string>("MiseUse", spec, true),
  miseInstall: (spec: string) => callDesktop<string>("MiseInstall", spec),
  startRecycle: (items: { kind: string; target: string }[], confirmed: boolean, idle: boolean, disposable: boolean) =>
    callDesktop<ActionRun>("StartRecycle", items, confirmed, idle, disposable),
  pickDirectory: (title: string, defaultDir = "") => callDesktop<string>("PickDirectory", title, defaultDir),
  pickExecutable: (title: string) => callDesktop<string>("PickExecutable", title),
  listLocalDirectory: async (dirPath = ""): Promise<LocalDirListing> => {
    const raw = await callDesktop<Partial<LocalDirListing>>("ListLocalDirectory", dirPath);
    return {
      path: raw.path ?? dirPath,
      parent: raw.parent,
      roots: raw.roots ?? [],
      entries: raw.entries ?? [],
    };
  },
  createLocalDirectory: (dirPath: string, confirmed = true) =>
    callDesktop<string>("CreateLocalDirectory", dirPath, confirmed),
  renameLocalEntry: (oldPath: string, newPath: string, confirmed = true) =>
    callDesktop<string>("RenameLocalEntry", oldPath, newPath, confirmed),
  trashLocalEntry: (targetPath: string, confirmed = true) =>
    callDesktop<void>("TrashLocalEntry", targetPath, confirmed),
  openSpaceWindow: (tab: "volumes" | "recycle" = "volumes") =>
    callDesktop<void>("OpenSpaceWindow", tab),
  startFastSpaceScan: (root: string, maxDepth = 3, topN = 24, skipCloud = true) =>
    callDesktop<core_FastScanStartResult>("StartFastSpaceScan", root, maxDepth, topN, skipCloud),
  cancelFastSpaceScan: (scanID: string) => callDesktop<void>("CancelFastSpaceScan", scanID),
  getFastSpaceScan: (scanID: string) => callDesktop<core_FastScanSnapshot>("GetFastSpaceScan", scanID),
};
