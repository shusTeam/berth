import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { RecycleGroupKey, RecycleItem } from "../../../api/viewModels";
import { ALL_VOLUMES_VALUE, formatBytes, formatMountLabel } from "../../../api/viewModels";
import { FileLockDialog } from "../../../features/locks/FileLockDialog";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { TreemapCanvas } from "../TreemapCanvas";
import { buildCategoryTreemapTree } from "../treemapLayout";
import { useFeedback } from "../../../state/feedback";
import { useSpace } from "../../../state/space";
import { ActionButton, IconButton, MorphIcon } from "../../../ui/buttons";
import { CollapsibleGroup, DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn } from "../../../ui/data";
import { SegmentedPicker } from "../../../ui/form";
import { FeedbackBanner } from "../../../ui/overlays";
import { StatusBadge } from "../../../ui/readouts";
import { executeRecycleBatch, getRecycleCategoryMeta, RECYCLE_GROUPS } from "../model";
import { useI18n } from "../../../i18n";
import { FastScanStrip } from "./FastScanStrip";
import { SafeTrashBatchDialog } from "./SafeTrashBatchDialog";
import { fastScanNodeToTreemapItems, useFastSpaceScan } from "./useFastSpaceScan";

interface CategoryRow {
  key: RecycleGroupKey;
  label: string;
  rows: RecycleItem[];
  totalBytes: number;
  safeBytes: number;
  warnCount: number;
  skipCount: number;
}

export function ReclaimView({
  allItems,
  mountOptions,
  mountFilter,
  detached,
  onMountFilterChange,
  onOpenCategory,
}: {
  allItems: RecycleItem[];
  mountOptions: string[];
  mountFilter: string;
  detached: boolean;
  onMountFilterChange: (next: string) => void;
  onOpenCategory: (categoryId: string, title: string, mount?: string) => void;
}) {
  const { t, locale } = useI18n();
  const spaceStore = useSpace();
  const feedbackStore = useFeedback();
  const [confirmSafeTrash, setConfirmSafeTrash] = useState(false);
  const [safeTrashBusy, setSafeTrashBusy] = useState(false);
  const [safeTrashError, setSafeTrashError] = useState<StructuredUIError | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [lockProbePath, setLockProbePath] = useState<string | null>(null);
  const fastScan = useFastSpaceScan();

  const mountScopedItems = useMemo(() => {
    if (mountFilter === ALL_VOLUMES_VALUE) return allItems;
    return allItems.filter((item) => item.mount === ALL_VOLUMES_VALUE || item.mount === mountFilter);
  }, [allItems, mountFilter]);

  const categoryRows = useMemo<CategoryRow[]>(() => RECYCLE_GROUPS.map((key) => {
    const rows = mountScopedItems.filter((item) => item.group === key);
    const safeRows = rows.filter((item) => item.grade === "safe");
    return {
      key,
      label: getRecycleCategoryMeta(key).label,
      rows,
      totalBytes: rows.reduce((sum, item) => sum + item.bytes, 0),
      safeBytes: safeRows.reduce((sum, item) => sum + item.bytes, 0),
      warnCount: rows.filter((item) => item.grade === "warn").length,
      skipCount: rows.filter((item) => item.grade === "skip").length,
    };
  }), [mountScopedItems, locale, t]);
  usePaneVisibleEntities("space:reclaim", categoryRows.map((row) => row.key));

  const safeItems = useMemo(() => mountScopedItems.filter((item) => item.grade === "safe"), [mountScopedItems]);
  const safeBytes = safeItems.reduce((sum, item) => sum + item.bytes, 0);
  const reclaimableBytes = mountScopedItems.filter((item) => item.grade !== "skip").reduce((sum, item) => sum + item.bytes, 0);
  const categoryTreemapItems = useMemo(
    () => buildCategoryTreemapTree(mountScopedItems, (key) => getRecycleCategoryMeta(key).label),
    [mountScopedItems, locale],
  );
  const liveTreemapItems = useMemo(
    () => fastScanNodeToTreemapItems(fastScan.result?.Tree ?? null),
    [fastScan.result],
  );
  const activeTreemapItems = fastScan.result?.Tree ? liveTreemapItems : categoryTreemapItems;

  const openCategory = (key: RecycleGroupKey) => {
    onOpenCategory(key, getRecycleCategoryMeta(key).label, mountFilter === ALL_VOLUMES_VALUE ? undefined : mountFilter);
  };

  const triggerFastScan = async () => {
    setLocalError(null);
    try {
      const picked = await berthApi.pickDirectory(
        t("storage.v2.fastScan.scanDirBtn"),
        mountFilter !== ALL_VOLUMES_VALUE ? mountFilter : "",
      );
      if (picked) {
        await fastScan.startScan(picked);
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    }
  };

  const executeSelectedTrash = async (chosen: RecycleItem[]) => {
    setSafeTrashBusy(true);
    setLocalError(null);
    setSafeTrashError(null);
    let closed = false;
    try {
      const { backupCount, standardCount } = await executeRecycleBatch(chosen);
      closed = true;
      setConfirmSafeTrash(false);
      await spaceStore.refreshStorage(true);
      if (backupCount > 0 && standardCount === 0) {
        feedbackStore.showToast(t("storage.category.toastBackupsOnly", { count: backupCount }));
      } else if (backupCount > 0) {
        feedbackStore.showToast(t("storage.workspace.toastSafeMixed", { backupCount, standardCount }));
      }
    } catch (err) {
      const failure = classifyError(err as Error);
      if (closed) setLocalError(failure);
      else setSafeTrashError(failure);
    } finally {
      setSafeTrashBusy(false);
    }
  };

  const columns = useMemo<DataTableColumn<CategoryRow>[]>(() => [
    {
      key: "category",
      header: t("storage.v2.reclaim.colCategory"),
      width: "minmax(151px,1.2fr)",
      render: (row) => (
        <span className="sp-category-cell">
          <MorphIcon name={getRecycleCategoryMeta(row.key).icon} />
          <strong>{row.label}</strong>
        </span>
      ),
      sortValue: (row) => row.label,
    },
    {
      key: "count",
      header: t("storage.v2.reclaim.colItems"),
      width: "63px",
      align: "right",
      mono: true,
      render: (row) => t("storage.workspace.badgeCount", { count: row.rows.length }),
      sortValue: (row) => row.rows.length,
    },
    {
      key: "safe",
      header: t("storage.v2.reclaim.colSafe"),
      width: "105px",
      align: "right",
      mono: true,
      render: (row) => row.safeBytes > 0 ? formatBytes(row.safeBytes) : <span className="sp-muted">—</span>,
      sortValue: (row) => row.safeBytes,
    },
    {
      key: "state",
      header: t("storage.v2.reclaim.colGuard"),
      width: "111px",
      align: "right",
      render: (row) => (
        <span className="sp-inline-badges">
          {row.warnCount > 0 ? <StatusBadge tone="warn" label={t("storage.workspace.badgeWarnCount", { count: row.warnCount })} /> : null}
          {row.skipCount > 0 ? <StatusBadge tone="neutral" label={t("storage.v2.reclaim.badgeSkip", { count: row.skipCount })} /> : null}
          {row.warnCount === 0 && row.skipCount === 0 ? <StatusBadge tone="neutral" label={t("storage.v2.reclaim.badgeClear")} /> : null}
        </span>
      ),
    },
    {
      key: "bytes",
      header: t("storage.v2.common.colSize"),
      width: "91px",
      align: "right",
      mono: true,
      render: (row) => row.totalBytes > 0 ? formatBytes(row.totalBytes) : <span className="sp-muted">0 B</span>,
      sortValue: (row) => row.totalBytes,
    },
  ], [t, locale]);

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("storage.v2.reclaim.toolbarAria")}>
          <span className="sp-toolbar-summary tabular-nums">
            {t("storage.v2.reclaim.toolbarSummary", { count: mountScopedItems.length, size: formatBytes(reclaimableBytes) })}
          </span>
          {mountOptions.length > 2 ? (
            <SegmentedPicker
              size="sm"
              ariaLabel={t("storage.common.filterByVolumeAria")}
              value={mountFilter}
              onChange={onMountFilterChange}
              options={mountOptions.map((mount) => ({ value: mount, label: formatMountLabel(mount) }))}
            />
          ) : null}
          <ToolbarSpacer />
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("storage.v2.fastScan.scanDirBtn")}>
            <ActionButton size="sm" variant="ghost" icon="search" disabled={fastScan.scanning} onClick={() => void triggerFastScan()}>
              {t("storage.v2.fastScan.scanDirBtn")}
            </ActionButton>
          </span>
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("runtime.v2.locks.triggerBtn")}>
            <ActionButton
              size="sm"
              variant="ghost"
              icon="lock"
              onClick={() => setLockProbePath(mountFilter !== ALL_VOLUMES_VALUE ? mountFilter : "")}
            >
              {t("runtime.v2.locks.triggerBtn")}
            </ActionButton>
          </span>
          {!detached ? (
            <span data-toolbar-overflow="secondary" data-toolbar-label={t("common.openInNewWindow")}>
              <IconButton
                icon="external"
                label={t("storage.workspace.openWindowLabel")}
                onClick={() => void berthApi.openSpaceWindow("recycle").catch((err) => setLocalError(classifyError(err as Error)))}
              />
            </span>
          ) : null}
          <ActionButton
            size="sm"
            variant="primary"
            icon="trash"
            disabled={safeItems.length === 0 || safeTrashBusy}
            disabledReason={safeItems.length === 0 ? t("storage.v2.reclaim.noSafeItems") : safeTrashBusy ? t("storage.category.reasonBusy") : undefined}
            onClick={() => setConfirmSafeTrash(true)}
          >
            {t("storage.category.confirmLabel")}
          </ActionButton>
        </Toolbar>
      }
    >
      <FeedbackBanner
        error={localError ?? fastScan.error ?? feedbackStore.readErrors.storage ?? null}
        onDismiss={() => {
          setLocalError(null);
          fastScan.setError(null);
        }}
      />
      <FastScanStrip
        status={fastScan.status}
        root={fastScan.root}
        progress={fastScan.progress}
        result={fastScan.result}
        onCancel={() => void fastScan.cancelScan()}
        onRescan={() => void (fastScan.root ? fastScan.startScan(fastScan.root) : triggerFastScan())}
        onClear={fastScan.clearScan}
      />

      <section className="sp-section sp-reclaim-section" aria-label={t("storage.v2.reclaim.sectionTitle")}>
        <div className="sp-section-head">
          <h2>{t("storage.v2.reclaim.sectionTitle")}</h2>
          <span className="sp-section-meta tabular-nums">{t("storage.category.chipSafe")} {safeItems.length} · {formatBytes(safeBytes)}</span>
        </div>
        <DataTable
          ariaLabel={t("storage.v2.reclaim.sectionTitle")}
          columns={columns}
          rows={categoryRows}
          getRowId={(row) => row.key}
          selectionMode="single"
          onActivate={(row) => openCategory(row.key)}
          rowActions={(row) => (
            <IconButton icon="chevron-right" label={t("storage.v2.reclaim.openCategoryDetails", { label: row.label })} onClick={() => openCategory(row.key)} />
          )}
          contextMenu={(rows) => {
            const row = rows[0];
            return row ? [{ label: t("storage.v2.reclaim.menuOpenCategory"), icon: "chevron-right", action: () => openCategory(row.key) }] : [];
          }}
          rowTone={(row) => row.rows.length === 0 ? "off" : undefined}
        />
      </section>

      {activeTreemapItems.length > 0 ? (
        <div className="sp-reclaim-chart">
          <CollapsibleGroup
            title={fastScan.result?.Tree ? t("storage.v2.fastScan.treemapTitle") : t("storage.workspace.treemapTitle")}
            count={activeTreemapItems.length}
            summary={
              fastScan.result?.Tree
                ? formatBytes(fastScan.result.Tree.ExclusiveBytes || fastScan.result.Tree.LogicalBytes)
                : t("storage.v2.reclaim.treemapSummary", { size: formatBytes(reclaimableBytes) })
            }
            storageKey="space.recycleTreemap"
            defaultOpen={true}
          >
            <TreemapCanvas
              items={activeTreemapItems}
              onLocateItem={(item) => {
                if (item.groupKey) {
                  onOpenCategory(item.groupKey, getRecycleCategoryMeta(item.groupKey).label, item.volumeMount);
                  return;
                }
                if (item.id) setLockProbePath(item.id);
              }}
            />
          </CollapsibleGroup>
        </div>
      ) : null}

      <SafeTrashBatchDialog
        open={confirmSafeTrash}
        items={mountScopedItems}
        busy={safeTrashBusy}
        error={safeTrashError}
        onCancel={() => {
          setConfirmSafeTrash(false);
          setSafeTrashError(null);
        }}
        onInspectLocks={(path) => setLockProbePath(path)}
        onConfirm={(chosen) => void executeSelectedTrash(chosen)}
      />
      <FileLockDialog
        open={lockProbePath !== null}
        initialPath={lockProbePath ?? ""}
        onClose={() => setLockProbePath(null)}
        onUnlocked={() => void spaceStore.refreshStorage(true)}
      />
    </EdgeView>
  );
}
