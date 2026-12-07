import { actionApi, berthApi } from "../../api/client";
import type { PlacementItem, PlacementOldCacheMode, StorageWorkspaceRaw } from "../../api/types";
import { ALL_VOLUMES_VALUE, type RecycleGroupKey, type RecycleItem } from "../../api/viewModels";
import { t } from "../../i18n";
import type { IconName } from "../../ui/buttons";

export type PlacementAction = "accept" | "decline" | "wsl";
export type CategoryFilter = "all" | "safe" | RecycleGroupKey;
export type UsageCategoryKey = "project-data" | "tool-data" | "applications" | "personal" | "system" | "trash";

export const RECYCLE_GROUPS: readonly RecycleGroupKey[] = ["cache", "artifact", "docker", "toolchain", "backup"];

const RECYCLE_CATEGORY_ICONS: Record<RecycleGroupKey, IconName> = {
  cache: "storage",
  artifact: "code",
  docker: "layers",
  toolchain: "terminal",
  backup: "folder",
};

export function getRecycleCategoryMeta(key: RecycleGroupKey): { label: string; icon: IconName; inspectorHint: string } {
  switch (key) {
    case "cache":
      return { label: t("storage.recycleMeta.cacheLabel"), icon: RECYCLE_CATEGORY_ICONS.cache, inspectorHint: t("storage.recycleMeta.cacheHint") };
    case "artifact":
      return { label: t("storage.recycleMeta.artifactLabel"), icon: RECYCLE_CATEGORY_ICONS.artifact, inspectorHint: t("storage.recycleMeta.artifactHint") };
    case "docker":
      return { label: t("storage.recycleMeta.dockerLabel"), icon: RECYCLE_CATEGORY_ICONS.docker, inspectorHint: t("storage.recycleMeta.dockerHint") };
    case "toolchain":
      return { label: t("storage.recycleMeta.toolchainLabel"), icon: RECYCLE_CATEGORY_ICONS.toolchain, inspectorHint: t("storage.recycleMeta.toolchainHint") };
    case "backup":
      return { label: t("storage.recycleMeta.backupLabel"), icon: RECYCLE_CATEGORY_ICONS.backup, inspectorHint: t("storage.recycleMeta.backupHint") };
  }
}

const USAGE_CATEGORY_KEYS = new Set<UsageCategoryKey>([
  "project-data",
  "tool-data",
  "applications",
  "personal",
  "system",
  "trash",
]);

export function getUsageCategoryLabel(key: UsageCategoryKey): string {
  switch (key) {
    case "project-data":
      return t("storage.usageCat.projectData");
    case "tool-data":
      return t("storage.usageCat.toolData");
    case "applications":
      return t("storage.usageCat.applications");
    case "personal":
      return t("storage.usageCat.personal");
    case "system":
      return t("storage.usageCat.system");
    case "trash":
      return t("storage.usageCat.trash");
  }
}

/** 放置问题行的主动作：环境变量类改写缓存位置，.wslconfig 修段落，联接与运行目录走迁移预检。 */
export function placementPrimaryAction(item: PlacementItem): PlacementAction | "relocate" | null {
  if (!item.problem || item.decision === "declined") return null;
  if (item.kind === "wslconfig") return "wsl";
  if (item.kind === "env") return "accept";
  if (item.current_path) return "relocate";
  return null;
}

export function placementConfirmMessage(
  item: PlacementItem,
  action: PlacementAction,
  hotRoot: string,
  oldCacheMode: PlacementOldCacheMode = "keep",
): string {
  if (action === "wsl") {
    const details = (item.details ?? []).join(t("storage.placement.listSep")) || t("storage.placement.experimentalSettings");
    return t("storage.placement.confirmWsl", { details });
  }
  if (action === "accept") {
    const dest = item.target_path || hotRoot;
    if (oldCacheMode === "migrate") {
      return t("storage.placement.confirmMigrate", { label: item.label, dest });
    }
    if (oldCacheMode === "trash") {
      return t("storage.placement.confirmTrash", { label: item.label, dest });
    }
    return t("storage.placement.confirmKeep", { label: item.label, dest });
  }
  return t("storage.placement.confirmDecline", { label: item.label });
}

export function extractMount(rawPath?: string): string {
  if (!rawPath) return "—";
  if (rawPath.length >= 2 && rawPath[1] === ":") return rawPath.slice(0, 2).toUpperCase();
  if (rawPath.startsWith("/")) return "/";
  return "—";
}

export function normalizeMountLabel(mount?: string): string {
  if (!mount || mount === ALL_VOLUMES_VALUE) return ALL_VOLUMES_VALUE;
  if (mount.length >= 2 && mount[1] === ":") return mount.slice(0, 2).toUpperCase();
  return mount;
}

export function normalizePathKey(raw?: string): string {
  return (raw ?? "").trim().replace(/[\\/]+$/, "").toLowerCase();
}

export function normalizeCategoryFilter(raw: string): CategoryFilter {
  if (raw === "safe") return "safe";
  if (raw === "cache" || raw === "tool-cache") return "cache";
  if (raw === "artifact") return "artifact";
  if (raw === "docker" || raw === "docker-image" || raw === "docker-build-cache") return "docker";
  if (raw === "toolchain") return "toolchain";
  if (raw === "backup") return "backup";
  return "all";
}

export function isUsageCategoryKey(raw: string): raw is UsageCategoryKey {
  return USAGE_CATEGORY_KEYS.has(raw as UsageCategoryKey);
}

export function baseDirName(rawPath: string, fallback: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return fallback;
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

export function estimatePlacementBytes(item: PlacementItem, storage: StorageWorkspaceRaw): number | null {
  const key = normalizePathKey(item.real_path || item.current_path);
  if (!key) return null;
  const matchedCache = storage.tool_caches.find((c) => normalizePathKey(c.cache_dir) === key && c.bytes > 0);
  if (matchedCache) return matchedCache.bytes;
  const matchedUsage = (storage.volume_usage ?? []).find((u) => normalizePathKey(u.source) === key && u.bytes > 0);
  if (matchedUsage) return matchedUsage.bytes;
  return null;
}

export function buildPlacementTooltip(item: PlacementItem): string | undefined {
  const detailReason = [item.note, ...(item.details ?? [])].filter(Boolean).join(t("storage.v2.common.detailSep"));
  if (item.pending_restart) {
    return t("storage.placement.tipPendingRestart");
  }
  if (item.problem && item.decision !== "declined") {
    return (
      detailReason ||
      (item.kind === "wslconfig"
        ? t("storage.placement.tipWslProblem")
        : t("storage.placement.tipHddProblem"))
    );
  }
  if (item.decision === "declined") {
    return t("storage.placement.tipDeclined");
  }
  return detailReason || undefined;
}

export function buildPlacementCaption(item: PlacementItem): string {
  const pathText = item.real_path || item.current_path || "";
  const mount = extractMount(pathText);
  const targetMount = item.target_path ? extractMount(item.target_path) : "";
  if (item.pending_restart) return t("storage.placement.captionPendingRestart");
  if (item.problem && item.decision !== "declined") {
    const media = item.media ? item.media.toUpperCase() : t("storage.placement.lowSpeedDisk");
    return targetMount && targetMount !== "—"
      ? t("storage.placement.captionProblemTarget", { mount, media, target: targetMount })
      : t("storage.placement.captionProblemMove", { mount, media });
  }
  const mediaSuffix = item.media ? ` · ${item.media.toUpperCase()}` : "";
  return t("storage.placement.captionInPlace", { mount, mediaSuffix });
}

export async function executeRecycleBatch(items: RecycleItem[]): Promise<{ backupCount: number; standardCount: number }> {
  const backupItems = items.filter((item) => item.actionKind === "relocation-backup");
  const standardItems = items.filter((item) => item.actionKind !== "relocation-backup");

  for (const item of backupItems) {
    await berthApi.trashRelocationBackup(item.actionTarget);
  }

  if (standardItems.length > 0) {
    const payload = standardItems.map((item) => ({
      kind: item.actionKind === "docker-buildcache" ? "docker-build-cache" : item.actionKind,
      target: item.actionTarget,
    }));
    const run = await berthApi.startRecycle(
      payload,
      true,
      true,
      payload.some((item) => item.kind === "docker-volume"),
    );
    await actionApi.show(run.run_id);
  }

  return { backupCount: backupItems.length, standardCount: standardItems.length };
}
