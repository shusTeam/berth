import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../api/client";
import type { MacPermissionsSnapshot, PlacementItem, PlacementOldCacheMode, RelocationPlan, StorageWorkspaceRaw } from "../api/types";
import {
  buildRecycleTreemapNodes,
  buildUnifiedRecycleItems,
  formatBytes,
  formatRelativeTime,
  type RecycleGroupKey,
  type RecycleItem,
} from "../api/viewModels";
import { StorageTreemap } from "../charts/StorageTreemap";
import { VolumeOverview } from "../charts/VolumeOverview";
import { t, useI18n } from "../i18n";
import { useBerthStore } from "../state/BerthStore";
import { AnchoredMenu, menuAnchor, type AnchoredMenuItem, type MenuAnchorPoint } from "../ui/AnchoredMenu";
import {
  Checkbox,
  DirectoryPicker,
  FoldCard,
  FoldCardGroup,
  IconTile,
  InlineCollapse,
  ListRow,
  SearchField,
  SettingRow,
  type IconTileTone,
} from "../ui/controls";
import { MorphIcon, type IconName } from "../ui/MorphIcon";
import { TuckStrip } from "../ui/RightOpsDock";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  FilterChipBar,
  IconButton,
  InlineActivity,
  InlineConfirmRow,
  PathChip,
  SegmentedPicker,
  SkeletonPanel,
  StatusBadge,
  SurfacePanel,
  Tooltip,
  ViewStage,
} from "../ui/primitives";

type PlacementAction = "accept" | "decline" | "wsl";
type CategoryFilter = "all" | "safe" | RecycleGroupKey;
type UsageCategoryKey = "project-data" | "tool-data" | "applications" | "personal" | "system" | "trash";

const ALL_VOLUMES_VALUE = "__all__";
const RECYCLE_GROUPS: readonly RecycleGroupKey[] = ["cache", "artifact", "docker", "toolchain", "backup"];
const USAGE_CATEGORY_KEYS: readonly UsageCategoryKey[] = [
  "project-data",
  "tool-data",
  "applications",
  "personal",
  "system",
  "trash",
];

function getRecycleGroupLabel(key: RecycleGroupKey): string {
  switch (key) {
    case "cache":
      return t("storage.recycleGroup.cache");
    case "artifact":
      return t("storage.recycleGroup.artifact");
    case "docker":
      return t("storage.recycleGroup.docker");
    case "toolchain":
      return t("storage.recycleGroup.toolchain");
    case "backup":
      return t("storage.recycleGroup.backup");
  }
}

function getRecycleCategoryMeta(key: RecycleGroupKey): {
  label: string;
  icon: IconName;
  tone: IconTileTone;
  summaryHint: string;
} {
  switch (key) {
    case "cache":
      return {
        label: t("storage.recycleMeta.cacheLabel"),
        icon: "storage",
        tone: "teal",
        summaryHint: t("storage.recycleMeta.cacheHint"),
      };
    case "artifact":
      return {
        label: t("storage.recycleMeta.artifactLabel"),
        icon: "code",
        tone: "indigo",
        summaryHint: t("storage.recycleMeta.artifactHint"),
      };
    case "docker":
      return {
        label: t("storage.recycleMeta.dockerLabel"),
        icon: "layers",
        tone: "blue",
        summaryHint: t("storage.recycleMeta.dockerHint"),
      };
    case "toolchain":
      return {
        label: t("storage.recycleMeta.toolchainLabel"),
        icon: "terminal",
        tone: "orange",
        summaryHint: t("storage.recycleMeta.toolchainHint"),
      };
    case "backup":
      return {
        label: t("storage.recycleMeta.backupLabel"),
        icon: "folder",
        tone: "neutral",
        summaryHint: t("storage.recycleMeta.backupHint"),
      };
  }
}

function getUsageCategoryLabel(key: UsageCategoryKey): string {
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
function placementPrimaryAction(item: PlacementItem): PlacementAction | "relocate" | null {
  if (!item.problem || item.decision === "declined") return null;
  if (item.kind === "wslconfig") return "wsl";
  if (item.kind === "env") return "accept";
  if (item.current_path) return "relocate";
  return null;
}

function placementConfirmMessage(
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

function extractMount(rawPath?: string): string {
  if (!rawPath) return "—";
  if (rawPath.length >= 2 && rawPath[1] === ":") return rawPath.slice(0, 2).toUpperCase();
  if (rawPath.startsWith("/")) return "/";
  return "—";
}

function normalizeMountLabel(mount?: string): string {
  if (
    !mount ||
    mount === ALL_VOLUMES_VALUE ||
    mount === t("storage.common.allVolumes") ||
    mount === t("common.allVolumes")
  ) {
    return ALL_VOLUMES_VALUE;
  }
  if (mount.length >= 2 && mount[1] === ":") return mount.slice(0, 2).toUpperCase();
  return mount;
}

function isGlobalMountLabel(mount?: string): boolean {
  if (!mount) return true;
  return !/^[A-Z]:$/i.test(mount) && !mount.startsWith("/");
}

function normalizePathKey(raw?: string): string {
  return (raw ?? "").trim().replace(/[\\/]+$/, "").toLowerCase();
}

function normalizeCategoryFilter(raw: string): CategoryFilter {
  if (raw === "safe") return "safe";
  if (raw === "cache" || raw === "tool-cache") return "cache";
  if (raw === "artifact") return "artifact";
  if (raw === "docker" || raw === "docker-image" || raw === "docker-build-cache") return "docker";
  if (raw === "toolchain") return "toolchain";
  if (raw === "backup") return "backup";
  return "all";
}

function isUsageCategoryKey(raw: string): raw is UsageCategoryKey {
  return (USAGE_CATEGORY_KEYS as readonly string[]).includes(raw);
}

function baseDirName(rawPath: string, fallback: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return fallback;
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

function estimatePlacementBytes(item: PlacementItem, storage: StorageWorkspaceRaw): number | null {
  const key = normalizePathKey(item.real_path || item.current_path);
  if (!key) return null;
  const matchedCache = storage.tool_caches.find((c) => normalizePathKey(c.cache_dir) === key && c.bytes > 0);
  if (matchedCache) return matchedCache.bytes;
  const matchedUsage = (storage.volume_usage ?? []).find((u) => normalizePathKey(u.source) === key && u.bytes > 0);
  if (matchedUsage) return matchedUsage.bytes;
  return null;
}

function buildPlacementTooltip(item: PlacementItem): string | undefined {
  const detailReason = [item.note, ...(item.details ?? [])].filter(Boolean).join("; ");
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

function buildPlacementCaption(item: PlacementItem): string {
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
  return t("storage.placement.captionInPlace", {
    mount,
    mediaSuffix: item.media ? ` · ${item.media.toUpperCase()}` : "",
  });
}

async function executeRecycleBatch(items: RecycleItem[]): Promise<{ backupCount: number; standardCount: number }> {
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

/**
 * 空间工作区右侧上下文具体操作区：
 * - `placement`：目录放置问题项详情、旧缓存处置与迁移/修复确认；
 * - `relocate`：自定义目录无损迁移向导（源/目标目录、预检与软链接切换）；
 * - `category`：空间/回收分类明细搜索、安全护栏勾选与移入系统回收站。
 */
export function SpaceRightPane({
  mode,
  targetId,
  mountFilter,
}: {
  mode: "placement" | "relocate" | "category";
  targetId: string;
  mountFilter?: string;
}) {
  const store = useBerthStore();
  const storage = store.storage;

  if (!storage) {
    return (
      <SkeletonPanel
        rows={4}
        variant="volumes"
        error={store.readErrors.storage}
        onRetry={() => void store.refreshStorage(true)}
      />
    );
  }

  return (
    <div key={`${mode}:${targetId ?? ""}`} className="workspace-stack pane-stage-enter">
      {mode === "placement" ? (
        <SpacePlacementPane storage={storage} targetId={targetId} />
      ) : mode === "relocate" ? (
        <SpaceRelocatePane storage={storage} />
      ) : (
        <SpaceCategoryPane storage={storage} targetId={targetId} mountFilter={mountFilter} />
      )}
    </div>
  );
}

function SpacePlacementPane({
  storage,
  targetId,
}: {
  storage: StorageWorkspaceRaw;
  targetId: string;
}) {
  const { t: tr, locale } = useI18n();
  const store = useBerthStore();
  const item = useMemo(
    () => (storage.placement.items ?? []).find((it) => it.id === targetId) ?? null,
    [storage.placement.items, targetId],
  );

  const defaultRelocTarget = useMemo(() => {
    if (!item?.current_path) return storage.placement.hot_root || "";
    const baseName = baseDirName(item.current_path, "cache");
    return item.target_path || (storage.placement.hot_root ? `${storage.placement.hot_root}\\${baseName}` : "");
  }, [item, storage.placement.hot_root]);

  const [oldCacheMode, setOldCacheMode] = useState<PlacementOldCacheMode>("keep");
  const [targetDir, setTargetDir] = useState(defaultRelocTarget);
  const [relocPlan, setRelocPlan] = useState<RelocationPlan | null>(null);
  const [pendingAction, setPendingAction] = useState<PlacementAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyPlan, setBusyPlan] = useState(false);
  const [error, setError] = useState<StructuredUIError | null>(null);
  const lastAcceptConfirmRef = useRef<{ message: string; confirmLabel: string } | null>(null);

  useEffect(() => {
    setOldCacheMode("keep");
    setTargetDir(defaultRelocTarget);
    setRelocPlan(null);
    setPendingAction(null);
    setError(null);
    lastAcceptConfirmRef.current = null;
  }, [targetId, defaultRelocTarget]);

  useEffect(() => {
    if (!item || (pendingAction !== "accept" && pendingAction !== "decline")) return;
    lastAcceptConfirmRef.current = {
      message: placementConfirmMessage(item, pendingAction, storage.placement.hot_root, oldCacheMode),
      confirmLabel: pendingAction === "accept" ? tr("storage.placement.btnToSsd") : tr("storage.placement.btnKeepPlace"),
    };
  }, [item, pendingAction, storage.placement.hot_root, oldCacheMode, locale, tr]);

  if (!item) {
    return (
      <SurfacePanel title={tr("storage.placement.panelTitle")}>
        <EmptyState summary={tr("storage.placement.notFound")} />
      </SurfacePanel>
    );
  }

  const pathText = item.real_path || item.current_path || "";
  const recommendedTarget = item.target_path || defaultRelocTarget;
  const primary = placementPrimaryAction(item);
  const matchedBytes = estimatePlacementBytes(item, storage);
  const reasonText = buildPlacementTooltip(item);

  const runPlacementAction = (action: PlacementAction) => {
    setBusy(true);
    setError(null);
    const mode: PlacementOldCacheMode = action === "accept" && item.kind === "env" ? oldCacheMode : "keep";
    const acceptToast =
      mode === "migrate"
        ? tr("storage.placement.toastMigrated", { label: item.label })
        : mode === "trash"
          ? tr("storage.placement.toastTrashed", { label: item.label })
          : tr("storage.placement.toastAccepted", { label: item.label });

    const request =
      action === "wsl"
        ? berthApi.fixWSLConfig().then(() => tr("storage.placement.toastFixedWsl"))
        : action === "accept"
          ? berthApi.applyPlacement([item.id], [], "", 0, mode).then(() => acceptToast)
          : berthApi.applyPlacement([], [item.id], "", 0).then(() => tr("storage.placement.toastDeclined", { label: item.label }));

    void request
      .then(async (message) => {
        setPendingAction(null);
        setOldCacheMode("keep");
        await store.refreshStorage(true);
        store.showToast(message);
      })
      .catch((err) => setError(classifyError(err as Error)))
      .finally(() => setBusy(false));
  };

  const runRelocPlan = () => {
    const src = item.current_path?.trim() ?? "";
    const dst = targetDir.trim();
    if (!src || !dst) return;
    setPendingAction(null);
    setBusyPlan(true);
    setError(null);
    void berthApi
      .planRelocation(src, dst)
      .then((plan) => {
        setRelocPlan(plan);
      })
      .catch((err) => setError(classifyError(err as Error)))
      .finally(() => setBusyPlan(false));
  };

  const runStartRelocation = () => {
    if (!relocPlan) return;
    setBusy(true);
    setError(null);
    void berthApi
      .startRelocation(relocPlan, true)
      .then(async (run) => {
        setRelocPlan(null);
        await actionApi.show(run.run_id);
        await store.refreshStorage(true);
      })
      .catch((err) => setError(classifyError(err as Error)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="workspace-stack" data-placement-row={item.id}>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />

      <SurfacePanel
        title={item.label}
        meta={buildPlacementCaption(item)}
        actions={
          pathText ? (
            <div className="toolbar-row">
              <ActionButton
                size="sm"
                onClick={() =>
                  void berthApi.openDirectory(pathText).catch((err) => setError(classifyError(err as Error)))
                }
              >
                {tr("storage.common.openDir")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(pathText)
                    .then(() => store.showToast(tr("storage.common.toastCopiedDirPath")))
                    .catch(() => undefined);
                }}
              >
                {tr("storage.common.copyPath")}
              </ActionButton>
            </div>
          ) : undefined
        }
      >
        <div className="workspace-stack">
          {pathText ? (
            <SettingRow
              title={tr("storage.placement.rowCurrentPath")}
              hint={tr("storage.placement.rowCurrentPathHint", {
                mount: extractMount(pathText),
                media: item.media ? item.media.toUpperCase() : tr("storage.placement.unknownMedia"),
              })}
            >
              <PathChip path={pathText} maxChars={48} />
            </SettingRow>
          ) : null}

          {recommendedTarget && item.kind !== "wslconfig" ? (
            <SettingRow title={tr("storage.placement.rowHotTarget")} hint={tr("storage.placement.rowHotTargetHint")}>
              <PathChip path={recommendedTarget} maxChars={48} />
            </SettingRow>
          ) : null}

          {matchedBytes !== null ? (
            <SettingRow title={tr("storage.placement.rowOccupiedSize")} hint={tr("storage.placement.rowOccupiedSizeHint")}>
              <strong className="tabular-nums">{formatBytes(matchedBytes)}</strong>
            </SettingRow>
          ) : null}

          {reasonText ? (
            <SettingRow title={tr("storage.placement.rowReason")} hint={tr("storage.placement.rowReasonHint")}>
              <span className="collection-note">{reasonText}</span>
            </SettingRow>
          ) : null}
        </div>
      </SurfacePanel>

      {primary === "accept" ? (
        <SurfacePanel title={tr("storage.placement.envPanelTitle")}>
          <div className="workspace-stack">
            <div className="toolbar-row">
              <span className="collection-note">{tr("storage.placement.oldCacheModeLabel")}</span>
              <SegmentedPicker<PlacementOldCacheMode>
                ariaLabel={tr("storage.placement.oldCacheModeLabel")}
                size="sm"
                value={oldCacheMode}
                onChange={setOldCacheMode}
                options={[
                  { value: "keep", label: tr("storage.placement.modeKeep") },
                  { value: "migrate", label: tr("storage.placement.modeMigrate") },
                  { value: "trash", label: tr("storage.placement.modeTrash") },
                ]}
              />
            </div>

            <div className="toolbar-row">
              <ActionButton
                variant="primary"
                size="sm"
                busy={busy}
                onClick={() => setPendingAction("accept")}
              >
                {tr("storage.placement.btnToSsd")}
              </ActionButton>
              <ActionButton
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => setPendingAction("decline")}
              >
                {tr("storage.placement.btnDecline")}
              </ActionButton>
            </div>

            <InlineConfirmRow
              open={pendingAction === "accept" || pendingAction === "decline"}
              danger={false}
              busy={busy}
              message={
                pendingAction === "accept" || pendingAction === "decline"
                  ? placementConfirmMessage(item, pendingAction, storage.placement.hot_root, oldCacheMode)
                  : (lastAcceptConfirmRef.current?.message ?? "")
              }
              confirmLabel={
                pendingAction === "accept" || pendingAction === "decline"
                  ? pendingAction === "accept"
                    ? tr("storage.placement.btnToSsd")
                    : tr("storage.placement.btnKeepPlace")
                  : (lastAcceptConfirmRef.current?.confirmLabel ?? tr("storage.common.confirm"))
              }
              onConfirm={() => {
                if (pendingAction === "accept" || pendingAction === "decline") {
                  runPlacementAction(pendingAction);
                }
              }}
              onCancel={() => setPendingAction(null)}
            />
          </div>
        </SurfacePanel>
      ) : null}

      {primary === "wsl" ? (
        <SurfacePanel title={tr("storage.placement.wslPanelTitle")}>
          <div className="workspace-stack">
            <div className="toolbar-row">
              <ActionButton
                variant="primary"
                size="sm"
                busy={busy}
                onClick={() => setPendingAction("wsl")}
              >
                {tr("storage.placement.btnFix")}
              </ActionButton>
            </div>

            <InlineConfirmRow
              open={pendingAction === "wsl"}
              danger={false}
              busy={busy}
              message={placementConfirmMessage(item, "wsl", storage.placement.hot_root)}
              confirmLabel={tr("storage.placement.btnFix")}
              onConfirm={() => runPlacementAction("wsl")}
              onCancel={() => setPendingAction(null)}
            />
          </div>
        </SurfacePanel>
      ) : null}

      {primary === "relocate" ? (
        <SurfacePanel
          title={tr("storage.placement.relocPreviewTitle")}
          meta={tr("storage.placement.relocPreviewMeta")}
        >
          <div className="workspace-stack">
            <SettingRow title={tr("storage.placement.targetDirTitle")} hint={tr("storage.placement.targetDirHint")}>
              <DirectoryPicker
                value={targetDir}
                onChange={(val) => {
                  setTargetDir(val);
                  setRelocPlan(null);
                  setError(null);
                }}
                label={tr("storage.placement.btnChange")}
                placeholder={tr("storage.placement.targetDirPlaceholder")}
                title={tr("storage.placement.targetDirPickerTitle")}
                disabled={busy || busyPlan}
              />
            </SettingRow>

            {relocPlan ? (
              <div className="reloc-plan-summary">
                <StatusBadge tone="ok" label={tr("storage.placement.planPassed")} />
                <span className="collection-note">
                  {tr("storage.placement.planSummary", { source: relocPlan.source, destination: relocPlan.destination })}
                </span>
              </div>
            ) : null}

            <div className="toolbar-row">
              {relocPlan ? (
                <ActionButton variant="primary" size="sm" busy={busy} onClick={runStartRelocation}>
                  {tr("storage.placement.btnStartReloc")}
                </ActionButton>
              ) : (
                <ActionButton
                  variant="primary"
                  size="sm"
                  busy={busyPlan}
                  disabled={!targetDir.trim()}
                  disabledReason={!targetDir.trim() ? tr("storage.placement.selectTargetFirst") : undefined}
                  onClick={runRelocPlan}
                >
                  {tr("storage.placement.btnPreflight")}
                </ActionButton>
              )}
              <ActionButton
                variant="ghost"
                size="sm"
                disabled={busy || busyPlan}
                onClick={() => setPendingAction("decline")}
              >
                {tr("storage.placement.btnDecline")}
              </ActionButton>
            </div>

            <InlineConfirmRow
              open={pendingAction === "decline"}
              danger={false}
              busy={busy}
              message={placementConfirmMessage(item, "decline", storage.placement.hot_root)}
              confirmLabel={tr("storage.placement.btnKeepPlace")}
              onConfirm={() => runPlacementAction("decline")}
              onCancel={() => setPendingAction(null)}
            />
          </div>
        </SurfacePanel>
      ) : null}

      {primary === null ? (
        <SurfacePanel title={tr("storage.placement.statusPanelTitle")}>
          <div className="toolbar-row">
            <StatusBadge
              tone={item.pending_restart ? "info" : "ok"}
              label={
                item.pending_restart
                  ? tr("storage.placement.badgePendingRestart")
                  : item.decision === "declined"
                    ? tr("storage.placement.badgeDeclined")
                    : tr("storage.placement.badgeInPlace")
              }
            />
            <span className="collection-note">
              {item.pending_restart
                ? tr("storage.placement.descPendingRestart")
                : item.decision === "declined"
                  ? tr("storage.placement.descDeclined")
                  : tr("storage.placement.descInPlace")}
            </span>
          </div>
        </SurfacePanel>
      ) : null}
    </div>
  );
}

function SpaceRelocatePane({ storage }: { storage: StorageWorkspaceRaw }) {
  const { t: tr } = useI18n();
  const store = useBerthStore();
  const disks = useMemo(
    () => (Array.isArray(store.volumes) ? store.volumes : Array.isArray(storage.placement.disks) ? storage.placement.disks : []),
    [store.volumes, storage.placement.disks],
  );

  const [srcDir, setSrcDir] = useState("");
  const [dstDir, setDstDir] = useState(storage.placement.hot_root || "");
  const [relocPlan, setRelocPlan] = useState<RelocationPlan | null>(null);
  const [busyPlan, setBusyPlan] = useState(false);
  const [busyReloc, setBusyReloc] = useState(false);
  const [relocError, setRelocError] = useState<StructuredUIError | null>(null);

  const srcTrim = srcDir.trim();
  const dstTrim = dstDir.trim();
  const srcBase = baseDirName(srcTrim, "").toLowerCase();
  const dstBase = baseDirName(dstTrim, "").toLowerCase();
  const missingSubdirHint = Boolean(srcTrim && dstTrim && srcBase && dstBase && srcBase !== dstBase);

  const describeMountMedia = (rawPath: string) => {
    const mount = extractMount(rawPath);
    if (mount === "—") return tr("storage.common.notSelected");
    const hit = disks.find((d) => extractMount(d.mount) === mount);
    if (!hit || hit.media === "unknown") return mount;
    return `${mount} ${hit.media === "ssd" ? tr("storage.common.ssd") : tr("storage.common.hdd")}`;
  };

  const runPlan = () => {
    if (!srcTrim || !dstTrim) return;
    setBusyPlan(true);
    setRelocError(null);
    void berthApi
      .planRelocation(srcTrim, dstTrim)
      .then((plan) => {
        setRelocPlan(plan);
      })
      .catch((err) => setRelocError(classifyError(err as Error)))
      .finally(() => setBusyPlan(false));
  };

  const startReloc = () => {
    if (!relocPlan) return;
    setBusyReloc(true);
    setRelocError(null);
    void berthApi
      .startRelocation(relocPlan, true)
      .then(async (run) => {
        setRelocPlan(null);
        await actionApi.show(run.run_id);
        await store.refreshStorage(true);
      })
      .catch((err) => setRelocError(classifyError(err as Error)))
      .finally(() => setBusyReloc(false));
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={relocError} onDismiss={() => setRelocError(null)} />

      <SurfacePanel
        title={tr("storage.relocate.panelTitle")}
        meta={tr("storage.relocate.panelMeta")}
      >
        <div className="workspace-stack">
          <div className="reloc-sheet-flow" aria-label={tr("storage.relocate.flowAria")}>
            <div className="reloc-flow-node">
              <IconTile icon="folder" tone="orange" />
              <div className="reloc-flow-copy">
                <Tooltip label={(relocPlan?.source || srcTrim) || undefined}>
                  <strong>{baseDirName(relocPlan?.source || srcTrim, tr("storage.relocate.pickSource"))}</strong>
                </Tooltip>
                <small className="tabular-nums">{describeMountMedia(relocPlan?.source || srcTrim)}</small>
              </div>
            </div>
            <span className="reloc-flow-arrow" aria-hidden="true">
              →
            </span>
            <div className="reloc-flow-node">
              <IconTile icon="storage" tone="blue" />
              <div className="reloc-flow-copy">
                <Tooltip label={(relocPlan?.destination || dstTrim) || undefined}>
                  <strong>{baseDirName(relocPlan?.destination || dstTrim, tr("storage.relocate.pickDest"))}</strong>
                </Tooltip>
                <small className="tabular-nums">{describeMountMedia(relocPlan?.destination || dstTrim)}</small>
              </div>
            </div>
          </div>

          <SettingRow title={tr("storage.relocate.sourceTitle")} hint={tr("storage.relocate.sourceHint")}>
            <DirectoryPicker
              value={srcDir}
              onChange={(val) => {
                setSrcDir(val);
                setRelocPlan(null);
                setRelocError(null);
              }}
              label={tr("storage.relocate.btnSelect")}
              placeholder={tr("storage.relocate.sourcePlaceholder")}
              title={tr("storage.relocate.pickSource")}
              disabled={busyReloc || busyPlan}
            />
          </SettingRow>

          <SettingRow title={tr("storage.placement.targetDirTitle")} hint={tr("storage.relocate.destHint")}>
            <DirectoryPicker
              value={dstDir}
              onChange={(val) => {
                setDstDir(val);
                setRelocPlan(null);
                setRelocError(null);
              }}
              label={tr("storage.placement.btnChange")}
              placeholder={tr("storage.placement.targetDirPlaceholder")}
              title={tr("storage.placement.targetDirPickerTitle")}
              disabled={busyReloc || busyPlan}
            />
          </SettingRow>

          {relocPlan ? (
            <div className="reloc-plan-summary">
              <StatusBadge tone="ok" label={tr("storage.placement.planPassed")} />
              <span className="collection-note">
                {tr("storage.relocate.planSummary", {
                  source: relocPlan.source,
                  destination: relocPlan.destination,
                  backupPart: relocPlan.backup ? tr("storage.relocate.backupPart", { backup: relocPlan.backup }) : "",
                })}
              </span>
            </div>
          ) : missingSubdirHint ? (
            <span className="collection-note">{tr("storage.relocate.subdirHint")}</span>
          ) : null}

          <div className="toolbar-row">
            {relocPlan ? (
              <>
                <ActionButton variant="primary" size="sm" busy={busyReloc} onClick={startReloc}>
                  {tr("storage.placement.btnStartReloc")}
                </ActionButton>
                <ActionButton
                  variant="ghost"
                  size="sm"
                  disabled={busyReloc}
                  onClick={() => setRelocPlan(null)}
                >
                  {tr("storage.relocate.btnReplan")}
                </ActionButton>
              </>
            ) : (
              <ActionButton
                variant="primary"
                size="sm"
                busy={busyPlan}
                disabled={!srcTrim || !dstTrim}
                disabledReason={
                  !srcTrim
                    ? tr("storage.relocate.reasonNoSource")
                    : !dstTrim
                      ? tr("storage.relocate.reasonNoDest")
                      : undefined
                }
                onClick={runPlan}
              >
                {tr("storage.placement.btnPreflight")}
              </ActionButton>
            )}
          </div>
        </div>
      </SurfacePanel>
    </div>
  );
}

function SpaceCategoryPane({
  storage,
  targetId,
  mountFilter,
}: {
  storage: StorageWorkspaceRaw;
  targetId: string;
  mountFilter?: string;
}) {
  const { t: tr, locale } = useI18n();
  const store = useBerthStore();
  const isUsageCategory = isUsageCategoryKey(targetId);
  const [groupFilter, setGroupFilter] = useState<CategoryFilter>(() => normalizeCategoryFilter(targetId));
  const [activeMount, setActiveMount] = useState(() => normalizeMountLabel(mountFilter));
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [busyTrash, setBusyTrash] = useState(false);
  const [trashError, setTrashError] = useState<StructuredUIError | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [rowMenu, setRowMenu] = useState<{ id: string; label: string; anchor: MenuAnchorPoint; items: AnchoredMenuItem[] } | null>(null);

  useEffect(() => {
    setGroupFilter(normalizeCategoryFilter(targetId));
    setSelectedIds(new Set());
    setSearchQuery("");
    setConfirmTrash(false);
    setTrashError(null);
  }, [targetId]);

  useEffect(() => {
    setActiveMount(normalizeMountLabel(mountFilter));
    setSelectedIds(new Set());
  }, [mountFilter]);

  const disks = useMemo(
    () => (Array.isArray(store.volumes) ? store.volumes : Array.isArray(storage.placement.disks) ? storage.placement.disks : []),
    [store.volumes, storage.placement.disks],
  );
  const mountOptions = useMemo(
    () => [ALL_VOLUMES_VALUE, ...Array.from(new Set(disks.map((d) => normalizeMountLabel(d.mount))))],
    [disks],
  );

  const allItems = useMemo(() => buildUnifiedRecycleItems(storage), [storage, locale]);

  const mountScopedItems = useMemo(() => {
    if (activeMount === ALL_VOLUMES_VALUE) return allItems;
    return allItems.filter((item) => item.mount === activeMount || isGlobalMountLabel(item.mount));
  }, [allItems, activeMount]);

  const groupCounts = useMemo(
    () => ({
      all: mountScopedItems.length,
      safe: mountScopedItems.filter((x) => x.grade === "safe").length,
      cache: mountScopedItems.filter((x) => x.group === "cache").length,
      artifact: mountScopedItems.filter((x) => x.group === "artifact").length,
      docker: mountScopedItems.filter((x) => x.group === "docker").length,
      toolchain: mountScopedItems.filter((x) => x.group === "toolchain").length,
      backup: mountScopedItems.filter((x) => x.group === "backup").length,
    }),
    [mountScopedItems],
  );

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return mountScopedItems.filter((item) => {
      if (groupFilter === "safe" && item.grade !== "safe") return false;
      if (groupFilter !== "all" && groupFilter !== "safe" && item.group !== groupFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.path.toLowerCase().includes(q) ||
        item.note.toLowerCase().includes(q)
      );
    });
  }, [mountScopedItems, groupFilter, searchQuery]);

  const safeItems = useMemo(() => filteredItems.filter((it) => it.grade === "safe"), [filteredItems]);
  const safeBytes = safeItems.reduce((sum, it) => sum + it.bytes, 0);
  const selectedItems = useMemo(
    () => filteredItems.filter((it) => selectedIds.has(it.id) && it.grade !== "skip"),
    [filteredItems, selectedIds],
  );
  const selectedBytes = selectedItems.reduce((sum, it) => sum + it.bytes, 0);
  const selectedWarnCount = selectedItems.filter((it) => it.grade === "warn").length;

  const usageEntries = useMemo(() => {
    if (!isUsageCategory) return [];
    const q = searchQuery.trim().toLowerCase();
    return (storage.volume_usage ?? [])
      .filter((u) => {
        if (u.category !== targetId) return false;
      if (activeMount !== ALL_VOLUMES_VALUE && normalizeMountLabel(u.mount) !== activeMount) return false;
        if (!q) return true;
        return (u.source ?? "").toLowerCase().includes(q) || u.mount.toLowerCase().includes(q);
      })
      .sort((a, b) => b.bytes - a.bytes);
  }, [isUsageCategory, storage.volume_usage, targetId, activeMount, searchQuery]);

  const toggleItem = (id: string, checked: boolean) => {
    setSelectedIds((cur) => {
      const next = new Set(cur);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const openMenu = (event: MouseEvent<HTMLElement>, id: string, label: string, items: AnchoredMenuItem[]) => {
    event.preventDefault();
    setRowMenu({ id, label, anchor: menuAnchor(event), items });
  };

  const executeSelectedRecycle = async () => {
    setBusyTrash(true);
    setLocalError(null);
    setTrashError(null);
    let closed = false;
    try {
      const { backupCount, standardCount } = await executeRecycleBatch(selectedItems);
      setSelectedIds(new Set());
      closed = true;
      setConfirmTrash(false);
      await store.refreshStorage(true);
      if (backupCount > 0 && standardCount === 0) {
        store.showToast(tr("storage.category.toastBackupsOnly", { count: backupCount }));
      } else if (backupCount > 0) {
        store.showToast(tr("storage.category.toastMixed", { backupCount, standardCount }));
      }
    } catch (err) {
      const failure = classifyError(err as Error);
      if (closed) setLocalError(failure);
      else setTrashError(failure);
    } finally {
      setBusyTrash(false);
    }
  };

  const paneTitle = isUsageCategory
    ? getUsageCategoryLabel(targetId as UsageCategoryKey)
    : groupFilter === "all"
      ? tr("storage.category.titleAll")
      : groupFilter === "safe"
        ? tr("storage.category.titleSafe")
        : getRecycleCategoryMeta(groupFilter).label;

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <SurfacePanel
        title={paneTitle}
        meta={
          isUsageCategory
            ? tr("storage.category.metaUsage", { count: usageEntries.length })
            : tr("storage.category.metaRecycle", {
                count: filteredItems.length,
                size: formatBytes(filteredItems.filter((i) => i.grade !== "skip").reduce((s, i) => s + i.bytes, 0)),
              })
        }
      >
        <div className="workspace-stack">
          <div className="toolbar-row">
            <SearchField
              label={tr("storage.category.searchLabel")}
              placeholder={tr("storage.category.searchPlaceholder")}
              value={searchQuery}
              onChange={setSearchQuery}
            />
            {mountOptions.length > 2 ? (
              <SegmentedPicker
                size="sm"
                ariaLabel={tr("storage.common.filterByVolumeAria")}
                value={activeMount}
                onChange={setActiveMount}
                options={mountOptions.map((m) => ({
                  value: m,
                  label: m === ALL_VOLUMES_VALUE ? tr("storage.common.allVolumes") : m,
                }))}
              />
            ) : null}
          </div>

          {!isUsageCategory ? (
            <FilterChipBar<CategoryFilter>
              ariaLabel={tr("storage.category.chipBarAria")}
              value={groupFilter}
              onChange={(next) => {
                setGroupFilter(next);
                setSelectedIds(new Set());
              }}
              items={[
                { value: "all", label: tr("storage.common.all"), count: groupCounts.all },
                { value: "safe", label: tr("storage.category.chipSafe"), count: groupCounts.safe },
                { value: "cache", label: getRecycleGroupLabel("cache"), count: groupCounts.cache },
                { value: "artifact", label: getRecycleGroupLabel("artifact"), count: groupCounts.artifact },
                { value: "docker", label: getRecycleGroupLabel("docker"), count: groupCounts.docker },
                { value: "toolchain", label: getRecycleGroupLabel("toolchain"), count: groupCounts.toolchain },
                { value: "backup", label: getRecycleGroupLabel("backup"), count: groupCounts.backup },
              ]}
            />
          ) : null}
        </div>
      </SurfacePanel>

      {isUsageCategory ? (
        <SurfacePanel title={tr("storage.category.usagePanelTitle")} flush>
          {usageEntries.length === 0 ? (
            <EmptyState summary={tr("storage.category.usageEmpty")} />
          ) : (
            <div role="list" aria-label={tr("storage.category.usageListAria", { title: paneTitle })}>
              {usageEntries.map((entry, idx) => {
                const sourcePath = entry.source || entry.mount;
                const normMount = normalizeMountLabel(entry.mount);
                return (
                  <ListRow
                    key={`${entry.mount}:${sourcePath}:${idx}`}
                    role="listitem"
                    leading={<IconTile icon="folder" tone="neutral" />}
                    title={baseDirName(sourcePath, entry.mount)}
                    meta={
                      <span className="tabular-nums">
                        {normMount === ALL_VOLUMES_VALUE ? tr("storage.common.allVolumes") : normMount}
                        {entry.status && entry.status !== "complete"
                          ? tr("storage.category.partialScan", { status: entry.status })
                          : ""}
                      </span>
                    }
                    detail={<PathChip path={sourcePath} maxChars={44} />}
                    status={<strong className="tabular-nums">{formatBytes(entry.bytes)}</strong>}
                    actions={
                      entry.source ? (
                        <IconButton
                          icon="menu"
                          label={tr("storage.category.dirMenuLabel", { name: sourcePath })}
                          expanded={rowMenu?.id === `usage:${idx}`}
                          onClick={(e) =>
                            openMenu(
                              e,
                              `usage:${idx}`,
                              tr("storage.category.dirMenuLabel", { name: baseDirName(sourcePath, entry.mount) }),
                              [
                                {
                                  label: tr("storage.common.openParentDir"),
                                  action: () =>
                                    void berthApi
                                      .openDirectory(sourcePath)
                                      .catch((err) => setLocalError(classifyError(err as Error))),
                                },
                                {
                                  label: tr("storage.common.copyPath"),
                                  action: () => {
                                    void navigator.clipboard
                                      .writeText(sourcePath)
                                      .then(() => store.showToast(tr("storage.common.toastCopiedPath")))
                                      .catch(() => undefined);
                                  },
                                },
                              ],
                            )
                          }
                        />
                      ) : undefined
                    }
                  />
                );
              })}
            </div>
          )}
        </SurfacePanel>
      ) : (
        <>
          <SurfacePanel
            title={tr("storage.category.recyclePanelTitle")}
            actions={
              <div className="toolbar-row">
                {safeItems.length > 0 ? (
                  <ActionButton
                    size="sm"
                    variant="primary"
                    title={tr("storage.category.selectAllSafeTip")}
                    onClick={() => {
                      const next = new Set(selectedIds);
                      for (const s of safeItems) next.add(s.id);
                      setSelectedIds(next);
                    }}
                  >
                    {tr("storage.category.selectAllSafeBtn", { count: safeItems.length, size: formatBytes(safeBytes) })}
                  </ActionButton>
                ) : null}
                {selectedItems.length > 0 ? (
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    disabled={busyTrash}
                    onClick={() => setSelectedIds(new Set())}
                  >
                    {tr("storage.category.clearSelectionBtn")}
                  </ActionButton>
                ) : null}
              </div>
            }
            flush
          >
            {filteredItems.length === 0 ? (
              <EmptyState summary={tr("storage.category.emptyRecycle")} />
            ) : (
              <div role="list" aria-label={tr("storage.category.recycleListAria", { title: paneTitle })}>
                {filteredItems.map((row) => {
                  const skipped = row.grade === "skip";
                  const checked = selectedIds.has(row.id);
                  const menuItems: AnchoredMenuItem[] = [
                    ...(row.path
                      ? [
                          {
                            label: tr("storage.common.copyPath"),
                            action: () => {
                              void navigator.clipboard
                                .writeText(row.path)
                                .then(() => store.showToast(tr("storage.common.toastCopiedPath")))
                                .catch(() => undefined);
                            },
                          },
                          {
                            label: tr("storage.common.openParentDir"),
                            action: () =>
                              void berthApi
                                .openDirectory(row.path)
                                .catch((err) => setLocalError(classifyError(err as Error))),
                          },
                        ]
                      : []),
                    ...(!skipped
                      ? [
                          {
                            label: checked ? tr("storage.category.menuUnselect") : tr("storage.category.menuSelect"),
                            dividerBefore: Boolean(row.path),
                            action: () => toggleItem(row.id, !checked),
                          },
                        ]
                      : []),
                  ];

                  return (
                    <ListRow
                      key={row.id}
                      role="listitem"
                      selected={checked}
                      leading={
                        <Checkbox
                          label={tr("storage.category.checkboxLabel", { title: row.title })}
                          checked={checked}
                          disabled={skipped}
                          disabledReason={
                            skipped
                              ? row.note || tr("storage.category.skipDefaultReason")
                              : undefined
                          }
                          onChange={(next) => toggleItem(row.id, next)}
                        />
                      }
                      title={row.title}
                      titleTooltip={row.path || undefined}
                      meta={
                        <StatusBadge
                          tone={skipped ? "neutral" : row.grade === "safe" ? "ok" : "warn"}
                          label={
                            skipped
                              ? tr("storage.category.badgeSkipped")
                              : row.grade === "safe"
                                ? tr("storage.category.badgeSafe")
                                : tr("storage.category.badgeWarn")
                          }
                          tooltip={
                            skipped
                              ? row.note
                                ? tr("storage.category.tipSkipWithNote", { note: row.note })
                                : tr("storage.category.tipSkipDefault")
                              : row.grade === "safe"
                                ? tr("storage.category.selectAllSafeTip")
                                : row.note || tr("storage.category.tipWarnDefault")
                          }
                        />
                      }
                      detail={
                        <div className="workspace-stack">
                          <PathChip path={row.path} maxChars={44} />
                          {row.note ? <span className="collection-note">{row.note}</span> : null}
                        </div>
                      }
                      status={<strong className="tabular-nums">{formatBytes(row.bytes)}</strong>}
                      actions={
                        menuItems.length > 0 ? (
                          <IconButton
                            icon="menu"
                            label={tr("storage.category.itemMenuLabel", { title: row.title })}
                            expanded={rowMenu?.id === row.id}
                            onClick={(e) => openMenu(e, row.id, tr("storage.category.itemMenuLabel", { title: row.title }), menuItems)}
                          />
                        ) : undefined
                      }
                      onContextMenu={
                        menuItems.length > 0
                          ? (e) => openMenu(e, row.id, tr("storage.category.itemMenuLabel", { title: row.title }), menuItems)
                          : undefined
                      }
                    />
                  );
                })}
              </div>
            )}
          </SurfacePanel>

          <SurfacePanel>
            <div className="toolbar-row">
              <span className="collection-note tabular-nums">
                {selectedItems.length > 0
                  ? tr("storage.category.selectedSummary", { count: selectedItems.length, size: formatBytes(selectedBytes) })
                  : tr("storage.category.unselectedSummary")}
              </span>
              {selectedWarnCount > 0 ? (
                <StatusBadge
                  tone="warn"
                  label={tr("storage.category.warnBadge", { count: selectedWarnCount })}
                  tooltip={tr("storage.category.warnBadgeTip")}
                />
              ) : null}
              <span className="toolbar-spacer" />
              <ActionButton
                size="sm"
                variant="primary"
                disabled={busyTrash || selectedItems.length === 0}
                disabledReason={
                  selectedItems.length === 0
                    ? tr("storage.category.reasonEmpty")
                    : busyTrash
                      ? tr("storage.category.reasonBusy")
                      : undefined
                }
                onClick={() => setConfirmTrash(true)}
              >
                {tr("storage.category.btnMoveToTrash")}
              </ActionButton>
            </div>
          </SurfacePanel>

          <ConfirmDialog
            open={confirmTrash}
            danger
            title={tr("storage.category.confirmTitle", { count: selectedItems.length })}
            items={[]}
            consequence={tr("storage.category.confirmConsequence", {
              size: formatBytes(selectedBytes),
              dockerNote: selectedItems.some((item) => item.actionKind === "docker-volume")
                ? tr("storage.category.confirmDockerNote")
                : "",
            })}
            confirmLabel={tr("storage.category.confirmLabel")}
            busy={busyTrash}
            error={trashError}
            onCancel={() => {
              setConfirmTrash(false);
              setTrashError(null);
            }}
            onConfirm={() => void executeSelectedRecycle()}
          />
        </>
      )}

      {rowMenu ? (
        <AnchoredMenu
          anchor={rowMenu.anchor}
          label={rowMenu.label}
          items={rowMenu.items}
          onClose={() => setRowMenu(null)}
        />
      ) : null}
    </div>
  );
}

/**
 * 一级菜单「维护 · 空间」工作区（ADR 0040 主内容区极简一级视图 + 右侧上下文具体操作区）：
 * - 「卷」：磁盘容量条 + 储存分类汇总行 + 目录放置单行列表（具体确认/迁移在右侧操作区完成）；
 * - 「回收」：默认收起的分部树图 + 5 大可回收分类一级汇总列表（明细勾选与清理在右侧操作区完成）；
 * - `detached === true`（独立窗口）：选中项在独立窗口内直接钻取渲染 `SpaceRightPane` 并支持返回。
 */
export function SpaceWorkspace({
  detached = false,
  initialTab,
}: {
  detached?: boolean;
  initialTab?: "volumes" | "recycle";
} = {}) {
  const { t: tr, locale } = useI18n();
  const store = useBerthStore();
  const { setSpaceTab, refreshStorage } = store;

  useEffect(() => {
    if (!detached) return;
    if (initialTab) setSpaceTab(initialTab);
    void refreshStorage(false);
  }, [detached, initialTab, setSpaceTab, refreshStorage]);

  const [mountFilter, setMountFilter] = useState(ALL_VOLUMES_VALUE);
  const [showHealthyPlacements, setShowHealthyPlacements] = useState(false);
  const [confirmSafeTrash, setConfirmSafeTrash] = useState(false);
  const [safeTrashBusy, setSafeTrashBusy] = useState(false);
  const [safeTrashError, setSafeTrashError] = useState<StructuredUIError | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [rowMenu, setRowMenu] = useState<{ id: string; label: string; anchor: MenuAnchorPoint; items: AnchoredMenuItem[] } | null>(null);
  const [macPerms, setMacPerms] = useState<MacPermissionsSnapshot | null>(null);
  const [detachedFocus, setDetachedFocus] = useState<{
    mode: "placement" | "relocate" | "category";
    targetId: string;
    mountFilter?: string;
    title: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    if (typeof berthApi.getMacPermissions === "function") {
      void berthApi
        .getMacPermissions()
        .then((res) => {
          if (active && res) setMacPerms(res);
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, []);

  const openMenu = (event: MouseEvent<HTMLElement>, id: string, label: string, items: AnchoredMenuItem[]) => {
    event.preventDefault();
    setRowMenu({ id, label, anchor: menuAnchor(event), items });
  };

  const storage = store.storage;
  const disks = useMemo(
    () => (Array.isArray(store.volumes) ? store.volumes : Array.isArray(storage?.placement.disks) ? storage.placement.disks : []),
    [store.volumes, storage?.placement.disks],
  );
  const usage = useMemo(() => storage?.volume_usage ?? [], [storage?.volume_usage]);
  const allItems = useMemo(() => buildUnifiedRecycleItems(storage), [storage, locale]);

  const mountScopedItems = useMemo(() => {
    if (mountFilter === ALL_VOLUMES_VALUE) return allItems;
    return allItems.filter((item) => item.mount === mountFilter || isGlobalMountLabel(item.mount));
  }, [allItems, mountFilter]);

  const treemapNodes = useMemo(() => buildRecycleTreemapNodes(mountScopedItems), [mountScopedItems]);
  const mountSafeItems = useMemo(() => mountScopedItems.filter((it) => it.grade === "safe"), [mountScopedItems]);
  const mountSafeBytes = mountSafeItems.reduce((sum, it) => sum + it.bytes, 0);
  const mountReclaimableBytes = mountScopedItems
    .filter((it) => it.grade !== "skip")
    .reduce((sum, it) => sum + it.bytes, 0);

  const mountOptions = useMemo(
    () => [ALL_VOLUMES_VALUE, ...Array.from(new Set(disks.map((d) => normalizeMountLabel(d.mount))))],
    [disks],
  );

  if (!storage && disks.length === 0) {
    return (
      <SkeletonPanel
        rows={4}
        variant="volumes"
        error={store.readErrors.storage}
        onRetry={() => void store.refreshStorage(true)}
      />
    );
  }

  const openPlacementPane = (item: PlacementItem) => {
    if (detached) {
      setDetachedFocus({ mode: "placement", targetId: item.id, title: item.label });
      return;
    }
    store.focusRightDock({
      entityType: "space-placement",
      entityId: item.id,
      title: item.label,
      workspace: "space",
      forceOpen: true,
    });
  };

  const openRelocatePane = () => {
    const dockTitle = tr("storage.relocate.dockTitle");
    if (detached) {
      setDetachedFocus({ mode: "relocate", targetId: "custom", title: dockTitle });
      return;
    }
    store.focusRightDock({
      entityType: "space-relocate",
      entityId: "custom",
      title: dockTitle,
      workspace: "space",
      forceOpen: true,
    });
  };

  const openCategoryPane = (categoryId: string, title: string, mount?: string) => {
    const cleanMount = mount && mount !== ALL_VOLUMES_VALUE ? normalizeMountLabel(mount) : undefined;
    if (detached) {
      setDetachedFocus({ mode: "category", targetId: categoryId, mountFilter: cleanMount, title });
      return;
    }
    store.focusRightDock({
      entityType: "space-category",
      entityId: categoryId,
      title,
      workspace: "space",
      extra: cleanMount ? { mount: cleanMount } : undefined,
      forceOpen: true,
    });
  };

  const activeDock = !detached ? store.rightDockFocus : null;
  const isPlacementSelected = (id: string) =>
    detached
      ? detachedFocus?.mode === "placement" && detachedFocus.targetId === id
      : activeDock?.entityType === "space-placement" && activeDock.entityId === id;
  const isCategorySelected = (catId: string) =>
    detached
      ? detachedFocus?.mode === "category" && detachedFocus.targetId === catId
      : activeDock?.entityType === "space-category" && activeDock.entityId === catId;

  const startDeepScan = async (mount: string) => {
    setLocalError(null);
    try {
      const run = await berthApi.startDeepVolumeScan(mount);
      await actionApi.show(run.run_id);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    }
  };

  const executeAllSafeTrash = async () => {
    setSafeTrashBusy(true);
    setLocalError(null);
    setSafeTrashError(null);
    let closed = false;
    try {
      const { backupCount, standardCount } = await executeRecycleBatch(mountSafeItems);
      closed = true;
      setConfirmSafeTrash(false);
      await store.refreshStorage(true);
      if (backupCount > 0 && standardCount === 0) {
        store.showToast(tr("storage.category.toastBackupsOnly", { count: backupCount }));
      } else if (backupCount > 0) {
        store.showToast(tr("storage.workspace.toastSafeMixed", { backupCount, standardCount }));
      }
    } catch (err) {
      const failure = classifyError(err as Error);
      if (closed) setLocalError(failure);
      else setSafeTrashError(failure);
    } finally {
      setSafeTrashBusy(false);
    }
  };

  const allPlacementItems = storage?.placement.items ?? [];
  const placementProblems = allPlacementItems.filter((item) => item.problem && item.decision !== "declined");
  const placementHealthy = allPlacementItems.filter((item) => !item.problem || item.decision === "declined");
  const allSafeItems = allItems.filter((item) => item.grade === "safe");
  const allSafeBytes = allSafeItems.reduce((sum, item) => sum + item.bytes, 0);

  const renderPlacementRow = (item: PlacementItem) => {
    const pathText = item.real_path || item.current_path || "";
    const primary = placementPrimaryAction(item);
    const tone: IconTileTone = item.pending_restart ? "blue" : item.problem && item.decision !== "declined" ? "orange" : "neutral";
    const menuItems: AnchoredMenuItem[] = [
      ...(pathText
        ? [
            {
              label: tr("storage.common.openDir"),
              action: () =>
                void berthApi
                  .openDirectory(pathText)
                  .catch((err) => setLocalError(classifyError(err as Error))),
            },
            {
              label: tr("storage.common.copyPath"),
              action: () => {
                void navigator.clipboard
                  .writeText(pathText)
                  .then(() => store.showToast(tr("storage.common.toastCopiedDirPath")))
                  .catch(() => undefined);
              },
            },
          ]
        : []),
      {
        label:
          primary === "wsl"
            ? tr("storage.workspace.menuInspectFix")
            : primary
              ? tr("storage.workspace.menuOpenRightPane")
              : tr("storage.workspace.menuViewDetails"),
        dividerBefore: Boolean(pathText),
        action: () => openPlacementPane(item),
      },
    ];

    return (
      <ListRow
        key={item.id}
        dataPlacementRow={item.id}
        selected={isPlacementSelected(item.id)}
        onActivate={() => openPlacementPane(item)}
        leading={<IconTile icon={item.kind === "wslconfig" ? "terminal" : "folder"} tone={tone} />}
        title={item.label}
        titleTooltip={pathText || undefined}
        meta={<span className="tabular-nums">{buildPlacementCaption(item)}</span>}
        metaTooltip={buildPlacementTooltip(item)}
        detail={pathText ? <PathChip path={pathText} maxChars={52} /> : item.note || undefined}
        actions={
          <>
            {primary === null ? (
              <StatusBadge
                tone={item.pending_restart ? "info" : "neutral"}
                label={
                  item.pending_restart
                    ? tr("storage.workspace.badgePending")
                    : item.decision === "declined"
                      ? tr("storage.workspace.badgeKept")
                      : tr("storage.placement.badgeInPlace")
                }
              />
            ) : (
              <ActionButton size="sm" onClick={() => openPlacementPane(item)}>
                {primary === "wsl"
                  ? tr("storage.workspace.btnFix")
                  : primary === "relocate"
                    ? tr("storage.placement.btnPreflight")
                    : tr("storage.workspace.btnGovern")}
              </ActionButton>
            )}
            <IconButton
              icon="menu"
              label={tr("storage.workspace.placementMenuLabel", { label: item.label })}
              expanded={rowMenu?.id === `place:${item.id}`}
              onClick={(e) => openMenu(e, `place:${item.id}`, tr("storage.workspace.placementMenuLabel", { label: item.label }), menuItems)}
            />
          </>
        }
        onContextMenu={(e) => openMenu(e, `place:${item.id}`, tr("storage.workspace.placementMenuLabel", { label: item.label }), menuItems)}
      />
    );
  };

  const sumRecycle = (g: RecycleGroupKey) => allItems.filter((it) => it.group === g).reduce((s, it) => s + it.bytes, 0);
  const sumUsage = (cat: string) => usage.filter((u) => u.category === cat).reduce((s, u) => s + u.bytes, 0);
  const rawUserCats: {
    key: string;
    label: string;
    icon: IconName;
    tone: IconTileTone;
    bytes: number;
    targetGroup: string;
  }[] = [
    { key: "cache", label: tr("storage.recycleMeta.cacheLabel"), icon: "storage", tone: "teal", bytes: sumRecycle("cache"), targetGroup: "cache" },
    { key: "artifact", label: tr("storage.recycleMeta.artifactLabel"), icon: "code", tone: "indigo", bytes: sumRecycle("artifact"), targetGroup: "artifact" },
    { key: "docker", label: tr("storage.userCat.dockerLabel"), icon: "layers", tone: "blue", bytes: sumRecycle("docker"), targetGroup: "docker" },
    { key: "toolchain", label: tr("storage.userCat.toolchainLabel"), icon: "terminal", tone: "orange", bytes: sumRecycle("toolchain"), targetGroup: "toolchain" },
    { key: "backup", label: tr("storage.userCat.backupLabel"), icon: "folder", tone: "neutral", bytes: sumRecycle("backup"), targetGroup: "backup" },
    { key: "project-data", label: tr("storage.usageCat.projectData"), icon: "fleet", tone: "indigo", bytes: sumUsage("project-data"), targetGroup: "project-data" },
  ];
  const rawSysCats: {
    key: string;
    label: string;
    icon: IconName;
    tone: IconTileTone;
    bytes: number;
  }[] = [
    { key: "applications", label: tr("storage.usageCat.applications"), icon: "puzzle", tone: "blue", bytes: sumUsage("applications") },
    { key: "personal", label: tr("storage.usageCat.personal"), icon: "folder", tone: "teal", bytes: sumUsage("personal") },
    { key: "system", label: tr("storage.usageCat.system"), icon: "server", tone: "neutral", bytes: sumUsage("system") },
    { key: "trash", label: tr("storage.usageCat.trash"), icon: "trash", tone: "neutral", bytes: sumUsage("trash") },
  ];
  const categoryRows = {
    userCats: rawUserCats.filter((row) => row.bytes > 0),
    sysCats: rawSysCats.filter((row) => row.bytes > 0),
  };

  if (detached && detachedFocus) {
    return (
      <div className="workspace-stack">
        <div className="desktop-toolbar">
          <div className="desktop-toolbar-lead">
            <ActionButton size="sm" onClick={() => setDetachedFocus(null)}>
              {tr("storage.workspace.backToOverview")}
            </ActionButton>
            <strong>{detachedFocus.title}</strong>
          </div>
        </div>
        <SpaceRightPane
          mode={detachedFocus.mode}
          targetId={detachedFocus.targetId}
          mountFilter={detachedFocus.mountFilter}
        />
      </div>
    );
  }

  return (
    <ViewStage activeKey={store.spaceTab} className="workspace-stack">
      <FeedbackBanner error={localError ?? store.readErrors.storage ?? null} onDismiss={() => setLocalError(null)} />

      {store.spaceTab === "volumes" ? (
        <>
          <SurfacePanel
            title={tr("storage.workspace.volumesPanelTitle")}
            meta={
              storage?.category_scanning ? (
                <InlineActivity label={tr("storage.workspace.scanningMeta")} />
              ) : storage?.scanned_at ? (
                tr("storage.workspace.updatedAtMeta", { time: formatRelativeTime(storage.scanned_at) })
              ) : undefined
            }
            actions={
              disks.length > 0 ? (
                <div className="toolbar-row">
                  {disks.map((d) => (
                    <ActionButton key={d.mount} size="sm" onClick={() => void startDeepScan(d.mount)}>
                      {disks.length > 1
                        ? tr("storage.workspace.deepScanMount", { mount: d.mount })
                        : tr("storage.workspace.deepScanBtn")}
                    </ActionButton>
                  ))}
                </div>
              ) : undefined
            }
          >
            <VolumeOverview
              disks={disks}
              usage={usage}
              onDetails={(category, mount) => {
                const normMount = normalizeMountLabel(mount);
                const mountDisplay = normMount === ALL_VOLUMES_VALUE ? tr("storage.common.allVolumes") : normMount;
                const mappedGroup = normalizeCategoryFilter(category);
                const title =
                  mappedGroup === "all"
                    ? tr("storage.workspace.volumeAllTitle", { mount: mountDisplay })
                    : mappedGroup === "safe"
                      ? tr("storage.workspace.volumeSafeTitle", { mount: mountDisplay })
                      : tr("storage.workspace.volumeGroupTitle", {
                          group: getRecycleGroupLabel(mappedGroup),
                          mount: mountDisplay,
                        });
                openCategoryPane(mappedGroup, title, normMount);
              }}
            />
          </SurfacePanel>

          {allSafeBytes > 0 || placementProblems.length > 0 || (macPerms?.supported && !macPerms.full_disk_access && usage.some((u) => u.status === "permission")) ? (
            <SurfacePanel title={tr("storage.workspace.recommendPanelTitle")} flush>
              {macPerms?.supported && !macPerms.full_disk_access && usage.some((u) => u.status === "permission") ? (
                <ListRow
                  leading={<IconTile icon="shield" tone="orange" />}
                  title={tr("storage.macFda.rowTitle")}
                  detail={tr("storage.macFda.rowDetail")}
                  actions={
                    <ActionButton
                      size="sm"
                      icon="external"
                      onClick={() => {
                        setLocalError(null);
                        void berthApi.openMacSystemSettings("all_files").catch((e) => setLocalError(classifyError(e as Error)));
                      }}
                    >
                      {tr("storage.macFda.openBtn")}
                    </ActionButton>
                  }
                />
              ) : null}
              {allSafeBytes > 0 ? (
                <ListRow
                  leading={<IconTile icon="trash" tone="teal" />}
                  title={tr("storage.workspace.recommendCleanTitle")}
                  selected={isCategorySelected("safe")}
                  onActivate={() => openCategoryPane("safe", tr("storage.category.titleSafe"))}
                  detail={
                    <span className="tabular-nums">
                      {tr("storage.workspace.recommendCleanDetail", {
                        count: allSafeItems.length,
                        size: formatBytes(allSafeBytes),
                      })}
                    </span>
                  }
                  actions={
                    <ActionButton size="sm" onClick={() => openCategoryPane("safe", tr("storage.category.titleSafe"))}>
                      {tr("storage.workspace.btnGoClean")}
                    </ActionButton>
                  }
                />
              ) : null}
              {placementProblems.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="storage" tone="orange" />}
                  title={tr("storage.workspace.recommendPlaceTitle")}
                  detail={tr("storage.workspace.recommendPlaceDetail", { count: placementProblems.length })}
                  actions={
                    <ActionButton
                      size="sm"
                      onClick={() => {
                        document.getElementById("space-placement-section")?.scrollIntoView({ behavior: "smooth", block: "start" });
                        if (placementProblems[0]) openPlacementPane(placementProblems[0]);
                      }}
                    >
                      {tr("storage.workspace.btnViewSuggestions")}
                    </ActionButton>
                  }
                />
              ) : null}
            </SurfacePanel>
          ) : null}

          {categoryRows.userCats.length > 0 ? (
            <SurfacePanel flush>
              <div role="list" aria-label={tr("storage.workspace.userCatsAria")}>
                {categoryRows.userCats.map((cat) => (
                  <ListRow
                    key={cat.key}
                    role="listitem"
                    leading={<IconTile icon={cat.icon} tone={cat.tone} />}
                    title={cat.label}
                    selected={isCategorySelected(cat.targetGroup)}
                    onActivate={() => openCategoryPane(cat.targetGroup, cat.label)}
                    status={<span className="tabular-nums">{formatBytes(cat.bytes)}</span>}
                    actions={
                      <IconButton
                        icon="chevron-right"
                        label={tr("storage.workspace.viewCategoryDetails", { label: cat.label })}
                        onClick={() => openCategoryPane(cat.targetGroup, cat.label)}
                      />
                    }
                  />
                ))}
              </div>
            </SurfacePanel>
          ) : null}

          {categoryRows.sysCats.length > 0 ? (
            <SurfacePanel flush>
              <div role="list" aria-label={tr("storage.workspace.sysCatsAria")}>
                {categoryRows.sysCats.map((cat) => (
                  <ListRow
                    key={cat.key}
                    role="listitem"
                    leading={<IconTile icon={cat.icon} tone={cat.tone} />}
                    title={cat.label}
                    selected={isCategorySelected(cat.key)}
                    onActivate={() => openCategoryPane(cat.key, cat.label)}
                    status={<span className="tabular-nums">{formatBytes(cat.bytes)}</span>}
                    actions={
                      <IconButton
                        icon="chevron-right"
                        label={tr("storage.workspace.viewCategoryDetails", { label: cat.label })}
                        onClick={() => openCategoryPane(cat.key, cat.label)}
                      />
                    }
                  />
                ))}
              </div>
            </SurfacePanel>
          ) : null}

          <div id="space-placement-section">
            <SurfacePanel
              title={tr("storage.workspace.placementSectionTitle")}
              meta={
                allPlacementItems.length === 0
                  ? undefined
                  : placementProblems.length > 0
                    ? tr("storage.workspace.placementProblemsMeta", { count: placementProblems.length })
                    : tr("storage.workspace.placementAllHealthyMeta", { count: allPlacementItems.length })
              }
              actions={
                <ActionButton size="sm" onClick={openRelocatePane}>
                  {tr("storage.relocate.dockTitle")}
                </ActionButton>
              }
              flush
            >
              {allPlacementItems.length === 0 ? (
                <EmptyState summary={tr("storage.workspace.emptyPlacements")} />
              ) : (
                <div className="placement-list">
                  {placementProblems.map((item) => renderPlacementRow(item))}
                  {placementHealthy.length > 0 ? (
                    <>
                      <button
                        type="button"
                        className="placement-healthy-toggle ctrl-focus"
                        aria-expanded={showHealthyPlacements}
                        onClick={() => setShowHealthyPlacements((v) => !v)}
                      >
                        <MorphIcon name={showHealthyPlacements ? "chevron-down" : "chevron-right"} />
                        <span>{tr("storage.workspace.healthyToggleLabel", { count: placementHealthy.length })}</span>
                      </button>
                      <InlineCollapse open={showHealthyPlacements}>
                        <div className="placement-healthy-list">
                          {placementHealthy.map((item) => renderPlacementRow(item))}
                        </div>
                      </InlineCollapse>
                    </>
                  ) : null}
                </div>
              )}
            </SurfacePanel>
          </div>
        </>
      ) : null}

      {store.spaceTab === "recycle" ? (
        <>
          {treemapNodes.length > 0 ? (
            <TuckStrip
              title={tr("storage.workspace.treemapTitle")}
              summary={tr("storage.workspace.mountSummary", {
                count: mountScopedItems.length,
                size: formatBytes(mountReclaimableBytes),
              })}
              storageKey="space.recycleTreemap"
              defaultOpen={false}
            >
              <StorageTreemap
                nodes={treemapNodes}
                selectedIds={new Set()}
                onLocateNode={(node) => {
                  const group = normalizeCategoryFilter(node.category);
                  const targetGroup = group === "all" || group === "safe" ? "cache" : group;
                  openCategoryPane(targetGroup, getRecycleCategoryMeta(targetGroup).label, node.volumeMount);
                }}
              />
            </TuckStrip>
          ) : null}

          <div className="desktop-toolbar">
            <div className="desktop-toolbar-lead">
              {mountOptions.length > 2 ? (
                <SegmentedPicker
                  size="sm"
                  ariaLabel={tr("storage.common.filterByVolumeAria")}
                  value={mountFilter}
                  onChange={setMountFilter}
                  options={mountOptions.map((m) => ({
                    value: m,
                    label: m === ALL_VOLUMES_VALUE ? tr("storage.common.allVolumes") : m,
                  }))}
                />
              ) : null}
              <span className="collection-note tabular-nums">
                {tr("storage.workspace.mountSummary", {
                  count: mountScopedItems.length,
                  size: formatBytes(mountReclaimableBytes),
                })}
              </span>
            </div>
            <div className="desktop-toolbar-actions">
              {!detached ? (
                <IconButton
                  icon="external"
                  label={tr("storage.workspace.openWindowLabel")}
                  onClick={() =>
                    void berthApi
                      .openSpaceWindow("recycle")
                      .catch((e) => setLocalError(classifyError(e as Error)))
                  }
                />
              ) : null}
              {mountSafeItems.length > 0 ? (
                <ActionButton
                  size="sm"
                  variant="primary"
                  title={tr("storage.category.selectAllSafeTip")}
                  onClick={() => setConfirmSafeTrash(true)}
                >
                  {tr("storage.workspace.cleanAllSafeBtn", {
                    count: mountSafeItems.length,
                    size: formatBytes(mountSafeBytes),
                  })}
                </ActionButton>
              ) : null}
            </div>
          </div>

          <SurfacePanel
            title={tr("storage.workspace.recycleOverviewTitle")}
            meta={tr("storage.workspace.recycleOverviewMeta")}
            flush
          >
            <FoldCardGroup>
              {RECYCLE_GROUPS.map((gKey) => {
                const meta = getRecycleCategoryMeta(gKey);
                const rows = mountScopedItems.filter((r) => r.group === gKey);
                const totalBytes = rows.reduce((sum, r) => sum + r.bytes, 0);
                const safeRows = rows.filter((r) => r.grade === "safe");
                const safeGroupBytes = safeRows.reduce((sum, r) => sum + r.bytes, 0);
                const warnCount = rows.filter((r) => r.grade === "warn").length;
                const skipCount = rows.filter((r) => r.grade === "skip").length;

                return (
                  <FoldCard
                    key={gKey}
                    icon={meta.icon}
                    dotTone={rows.length === 0 ? "neutral" : safeRows.length > 0 ? "ok" : "warn"}
                    title={meta.label}
                    subtitle={meta.summaryHint}
                    selected={isCategorySelected(gKey)}
                    onSelect={() =>
                      openCategoryPane(
                        gKey,
                        meta.label,
                        mountFilter === ALL_VOLUMES_VALUE ? undefined : mountFilter,
                      )
                    }
                    badges={
                      <>
                        <StatusBadge tone="neutral" label={tr("storage.workspace.badgeCount", { count: rows.length })} />
                        {safeRows.length > 0 ? (
                          <StatusBadge tone="ok" label={tr("storage.workspace.badgeSafeSize", { size: formatBytes(safeGroupBytes) })} />
                        ) : null}
                        {warnCount > 0 ? (
                          <StatusBadge tone="warn" label={tr("storage.workspace.badgeWarnCount", { count: warnCount })} />
                        ) : null}
                        {skipCount > 0 ? (
                          <StatusBadge tone="neutral" label={tr("storage.workspace.badgeSkipCount", { count: skipCount })} />
                        ) : null}
                      </>
                    }
                    summaryRight={<strong className="tabular-nums">{formatBytes(totalBytes)}</strong>}
                    actions={
                      <IconButton
                        icon="chevron-right"
                        label={tr("storage.workspace.viewCategoryDetails", { label: meta.label })}
                        onClick={() =>
                          openCategoryPane(
                            gKey,
                            meta.label,
                            mountFilter === ALL_VOLUMES_VALUE ? undefined : mountFilter,
                          )
                        }
                      />
                    }
                  />
                );
              })}
            </FoldCardGroup>
          </SurfacePanel>

          <ConfirmDialog
            open={confirmSafeTrash}
            danger
            title={tr("storage.workspace.confirmSafeTitle", { count: mountSafeItems.length })}
            items={[]}
            consequence={tr("storage.workspace.confirmSafeConsequence", { size: formatBytes(mountSafeBytes) })}
            confirmLabel={tr("storage.category.confirmLabel")}
            busy={safeTrashBusy}
            error={safeTrashError}
            onCancel={() => {
              setConfirmSafeTrash(false);
              setSafeTrashError(null);
            }}
            onConfirm={() => void executeAllSafeTrash()}
          />
        </>
      ) : null}

      {rowMenu ? (
        <AnchoredMenu
          anchor={rowMenu.anchor}
          label={rowMenu.label}
          items={rowMenu.items}
          onClose={() => setRowMenu(null)}
        />
      ) : null}
    </ViewStage>
  );
}
