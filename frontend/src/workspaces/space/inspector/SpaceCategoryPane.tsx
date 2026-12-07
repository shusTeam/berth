import { useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { VolumeUsage } from "../../../api/types";
import type { RecycleItem } from "../../../api/viewModels";
import { ALL_VOLUMES_VALUE, buildUnifiedRecycleItems, formatBytes, formatMountLabel } from "../../../api/viewModels";
import { FileLockDialog } from "../../../features/locks/FileLockDialog";
import { useFeedback } from "../../../state/feedback";
import { useNav } from "../../../state/nav";
import { useSpace } from "../../../state/space";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { DataTable, type DataTableColumn } from "../../../ui/data";
import { Checkbox, FilterChipBar, SearchField, SegmentedPicker } from "../../../ui/form";
import { InspectorActions, InspectorBody, InspectorSection, KeyValueRow } from "../../../ui/inspector";
import { PathChip, StatusBadge } from "../../../ui/readouts";
import { ConfirmDialog, EmptyState, FeedbackBanner } from "../../../ui/overlays";
import {
  executeRecycleBatch,
  isUsageCategoryKey,
  normalizeCategoryFilter,
  normalizeMountLabel,
  getRecycleCategoryMeta,
  RECYCLE_GROUPS,
  getUsageCategoryLabel,
  type CategoryFilter,
} from "../model";
import { useI18n } from "../../../i18n";

export function SpaceCategoryPane({
  targetId,
  mountFilter,
  onRetarget,
}: {
  targetId: string;
  mountFilter?: string;
  onRetarget?: (targetId: string, title: string, mount?: string) => void;
}) {
  const { t, locale } = useI18n();
  const { storage, refreshStorage } = useSpace();
  const feedbackStore = useFeedback();
  const navStore = useNav();
  const isUsage = isUsageCategoryKey(targetId);
  const [groupFilter, setGroupFilter] = useState<CategoryFilter>(() => normalizeCategoryFilter(targetId));
  const [gradeFilter, setGradeFilter] = useState<"all" | "safe">("all");
  const [search, setSearch] = useState("");
  const [activeMount, setActiveMount] = useState(() => normalizeMountLabel(mountFilter));
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [recycleBusy, setRecycleBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<StructuredUIError | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [lockDialogPath, setLockDialogPath] = useState<string | null>(null);

  useEffect(() => {
    setGroupFilter(normalizeCategoryFilter(targetId));
    setActiveMount(normalizeMountLabel(mountFilter));
    setSelectedIds(new Set());
    setSearch("");
    setConfirmError(null);
    setLocalError(null);
  }, [targetId, mountFilter]);

  const allItems = useMemo(() => buildUnifiedRecycleItems(storage), [storage, locale]);
  const mountOptions = useMemo(() => {
    const set = new Set<string>([ALL_VOLUMES_VALUE]);
    for (const item of allItems) if (item.mount !== ALL_VOLUMES_VALUE) set.add(item.mount);
    return [...set];
  }, [allItems]);

  const groupItems = useMemo(() => {
    if (groupFilter === "all") return allItems;
    if (groupFilter === "safe") return allItems.filter((item) => item.grade === "safe");
    return allItems.filter((item) => item.group === groupFilter);
  }, [allItems, groupFilter]);

  const mountScopedItems = useMemo(() => {
    if (activeMount === ALL_VOLUMES_VALUE) return groupItems;
    return groupItems.filter((item) => item.mount === ALL_VOLUMES_VALUE || item.mount === activeMount);
  }, [groupItems, activeMount]);

  const gradeScopedItems = useMemo(
    () => gradeFilter === "safe" ? mountScopedItems.filter((item) => item.grade === "safe") : mountScopedItems,
    [mountScopedItems, gradeFilter],
  );

  const visibleItems = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return gradeScopedItems;
    return gradeScopedItems.filter((item) => `${item.title} ${item.path} ${item.note}`.toLowerCase().includes(query));
  }, [gradeScopedItems, search]);

  useEffect(() => {
    setSelectedIds((previous) => {
      const visible = new Set(visibleItems.map((item) => item.id));
      const next = new Set([...previous].filter((id) => visible.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [visibleItems]);

  const selectedItems = useMemo(() => visibleItems.filter((item) => selectedIds.has(item.id) && item.grade !== "skip"), [visibleItems, selectedIds]);
  const safeItems = useMemo(() => visibleItems.filter((item) => item.grade === "safe"), [visibleItems]);
  const selectedBytes = selectedItems.reduce((sum, item) => sum + item.bytes, 0);
  const visibleSafeBytes = safeItems.reduce((sum, item) => sum + item.bytes, 0);
  const warnCount = visibleItems.filter((item) => item.grade === "warn").length;

  const usageRows = useMemo(() => {
    if (!isUsage) return [];
    const query = search.trim().toLowerCase();
    return (storage?.volume_usage ?? [])
      .filter((row) => row.category === targetId)
      .filter((row) => activeMount === ALL_VOLUMES_VALUE || normalizeMountLabel(row.mount) === activeMount)
      .filter((row) => !query || `${row.source ?? ""} ${row.mount}`.toLowerCase().includes(query))
      .sort((a, b) => b.bytes - a.bytes);
  }, [storage, isUsage, targetId, activeMount, search]);

  const usageBytes = usageRows.reduce((sum, row) => sum + row.bytes, 0);

  const copyPath = (path: string) => {
    void navigator.clipboard.writeText(path).then(() => feedbackStore.showToast(t("storage.common.toastCopiedDirPath"))).catch(() => undefined);
  };
  const openDirectory = (path: string) => {
    void berthApi.openDirectory(path).catch((err) => setLocalError(classifyError(err as Error)));
  };
  const toggleItem = (item: RecycleItem, force?: boolean) => {
    if (item.grade === "skip") return;
    setSelectedIds((previous) => {
      const next = new Set(previous);
      const shouldSelect = force ?? !next.has(item.id);
      if (shouldSelect) next.add(item.id);
      else next.delete(item.id);
      return next;
    });
  };

  const changeCategory = (next: CategoryFilter) => {
    setGroupFilter(next);
    const label = next === "all" ? t("storage.v2.category.allReclaimable") : next === "safe" ? t("storage.category.titleSafe") : getRecycleCategoryMeta(next).label;
    if (onRetarget) {
      onRetarget(next, label, activeMount === ALL_VOLUMES_VALUE ? undefined : activeMount);
      return;
    }
    navStore.focusRightDock({
      entityType: "space-category",
      entityId: next,
      title: label,
      workspace: "space",
      forceOpen: true,
      extra: activeMount !== ALL_VOLUMES_VALUE ? { mount: activeMount } : undefined,
    });
  };

  const executeSelectedRecycle = async () => {
    setRecycleBusy(true);
    setConfirmError(null);
    setLocalError(null);
    let closed = false;
    try {
      const { backupCount, standardCount } = await executeRecycleBatch(selectedItems);
      closed = true;
      setConfirmOpen(false);
      setSelectedIds(new Set());
      await refreshStorage(true);
      if (backupCount > 0 && standardCount === 0) {
        feedbackStore.showToast(t("storage.category.toastBackupsOnly", { count: backupCount }));
      } else if (backupCount > 0) {
        feedbackStore.showToast(t("storage.category.toastMixed", { backupCount, standardCount }));
      }
    } catch (err) {
      const failure = classifyError(err as Error);
      if (closed) setLocalError(failure);
      else setConfirmError(failure);
    } finally {
      setRecycleBusy(false);
    }
  };

  const usageColumns = useMemo<DataTableColumn<VolumeUsage>[]>(() => [
    {
      key: "source",
      header: t("storage.v2.common.colFolder"),
      width: "minmax(121px,1fr)",
      render: (row) => row.source ? (
        <span className="sp-category-object"><span className="sp-cell-main" title={row.source}>{row.source}</span></span>
      ) : <span className="sp-muted">{t("common.storage.unknownDir")}</span>,
      sortValue: (row) => row.source ?? "",
    },
    {
      key: "path",
      header: t("storage.v2.common.colPath"),
      width: "minmax(81px,0.7fr)",
      render: (row) => row.source ? <PathChip path={row.source} maxChars={15} /> : <span className="sp-muted">—</span>,
    },
    {
      key: "bytes",
      header: t("storage.v2.common.colSize"),
      width: "61px",
      align: "right",
      mono: true,
      render: (row) => formatBytes(row.bytes),
      sortValue: (row) => row.bytes,
    },
  ], [t, locale]);

  const recycleColumns = useMemo<DataTableColumn<RecycleItem>[]>(() => [
    {
      key: "select",
      header: "",
      width: "23px",
      render: (item) => (
        <Checkbox
          checked={selectedIds.has(item.id)}
          disabled={item.grade === "skip"}
          label={t("storage.category.checkboxLabel", { title: item.title })}
          onChange={(checked) => toggleItem(item, checked)}
        />
      ),
    },
    {
      key: "item",
      header: t("storage.v2.category.colItemPath"),
      width: "minmax(141px,1fr)",
      render: (item) => (
        <span className="sp-category-object">
          <span className="sp-cell-main" title={item.title}>{item.title}</span>
          {item.path ? <PathChip path={item.path} maxChars={16} /> : null}
        </span>
      ),
      sortValue: (item) => item.title,
    },
    {
      key: "bytes",
      header: t("storage.v2.common.colSize"),
      width: "61px",
      align: "right",
      mono: true,
      render: (item) => formatBytes(item.bytes),
      sortValue: (item) => item.bytes,
    },
    {
      key: "state",
      header: t("storage.v2.common.colStatus"),
      width: "51px",
      align: "right",
      render: (item) => (
        <StatusBadge
          tone={item.grade === "safe" ? "ok" : item.grade === "warn" ? "warn" : "neutral"}
          label={item.grade === "safe" ? t("storage.v2.category.gradeSafe") : item.grade === "warn" ? t("storage.v2.category.gradeWarn") : t("storage.v2.category.gradeSkip")}
          tooltip={item.note}
        />
      ),
    },
  ], [selectedIds, t, locale]);

  if (isUsage) {
    return (
      <InspectorBody>
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        <InspectorSection title={t("storage.v2.category.sectionSummary")}>
          <KeyValueRow label={t("storage.v2.category.visibleItemsLabel")} value={t("storage.workspace.badgeCount", { count: usageRows.length })} mono />
          <KeyValueRow label={t("storage.v2.category.measuredSizeLabel")} value={formatBytes(usageBytes)} mono />
          <KeyValueRow label={t("storage.v2.category.volumeFilterLabel")} value={formatMountLabel(activeMount)} mono />
        </InspectorSection>
        <InspectorSection title={t("storage.v2.category.sectionFilter")}>
          <div className="sp-inspector-filter-row">
            <SearchField value={search} onChange={setSearch} label={t("storage.v2.category.searchDirsLabel")} placeholder={t("storage.v2.category.searchDirsPlaceholder")} />
            {mountOptions.length > 2 ? (
              <SegmentedPicker size="sm" ariaLabel={t("storage.common.filterByVolumeAria")} value={activeMount} onChange={setActiveMount} options={mountOptions.map((mount) => ({ value: mount, label: formatMountLabel(mount) }))} />
            ) : null}
          </div>
        </InspectorSection>
        <InspectorSection title={t("storage.v2.category.dirDetailsTitle")}>
          <DataTable
            ariaLabel={t("storage.category.usageListAria", { title: isUsageCategoryKey(targetId) ? getUsageCategoryLabel(targetId) : targetId })}
            columns={usageColumns}
            rows={usageRows}
            getRowId={(row) => `${row.mount}|${row.source}|${row.category}`}
            compact
            empty={<div className="sp-centered-empty"><EmptyState title={t("storage.v2.category.emptyDirsTitle")} summary={t("storage.v2.category.emptyDirsSummary")} icon="folder" /></div>}
            rowActions={(row) => row.source ? <IconButton icon="folder" label={t("storage.common.openDir")} onClick={() => openDirectory(row.source ?? "")} /> : null}
            contextMenu={(rows) => {
              const row = rows[0];
              if (!row?.source) return [];
              return [
                { label: t("storage.common.openDir"), icon: "folder", action: () => openDirectory(row.source ?? "") },
                { label: t("runtime.v2.locks.menuInspectPath"), icon: "lock" as const, action: () => setLockDialogPath(row.source ?? "") },
                { label: t("storage.common.copyPath"), icon: "copy", action: () => copyPath(row.source ?? "") },
              ];
            }}
          />
        </InspectorSection>
        <FileLockDialog
          open={lockDialogPath !== null}
          initialPath={lockDialogPath ?? ""}
          onClose={() => setLockDialogPath(null)}
          onUnlocked={() => void refreshStorage(true)}
        />
      </InspectorBody>
    );
  }

  return (
    <InspectorBody>
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <InspectorSection title={t("storage.v2.category.sectionSummary")}>
        <KeyValueRow label={t("storage.v2.category.visibleItemsLabel")} value={t("storage.workspace.badgeCount", { count: visibleItems.length })} mono />
        <KeyValueRow label={t("storage.category.badgeSafe")} value={formatBytes(visibleSafeBytes)} mono tone={visibleSafeBytes > 0 ? "ok" : undefined} />
        <KeyValueRow label={t("storage.v2.category.selectedReclaimLabel")} value={formatBytes(selectedBytes)} mono tone={warnCount > 0 ? "warn" : undefined} />
      </InspectorSection>

      <InspectorSection title={t("storage.v2.category.sectionFilter")}>
        <FilterChipBar
          ariaLabel={t("storage.category.chipBarAria")}
          value={groupFilter}
          onChange={changeCategory}
          items={[
            { value: "all" as const, label: t("storage.common.all"), count: allItems.length },
            { value: "safe" as const, label: t("storage.v2.category.gradeSafe"), count: allItems.filter((item) => item.grade === "safe").length },
            ...RECYCLE_GROUPS.slice(0, 2).map((key) => ({ value: key as CategoryFilter, label: getRecycleCategoryMeta(key).label, count: allItems.filter((item) => item.group === key).length })),
          ]}
          moreItems={RECYCLE_GROUPS.slice(2).map((key) => ({ value: key as CategoryFilter, label: getRecycleCategoryMeta(key).label, count: allItems.filter((item) => item.group === key).length }))}
          moreLabel={t("storage.v2.category.moreCategories")}
        />
        <div className="sp-inspector-filter-row">
          <SearchField value={search} onChange={setSearch} label={t("storage.v2.category.searchRecycleLabel")} placeholder={t("storage.v2.category.searchRecyclePlaceholder")} />
          <SegmentedPicker
            size="sm"
            ariaLabel={t("storage.v2.category.safetyFilterAria")}
            value={gradeFilter}
            onChange={setGradeFilter}
            options={[{ value: "all", label: t("storage.common.all") }, { value: "safe", label: t("storage.v2.category.gradeSafe") }]}
          />
        </div>
        {mountOptions.length > 2 ? (
          <SegmentedPicker
            size="sm"
            ariaLabel={t("storage.common.filterByVolumeAria")}
            value={activeMount}
            onChange={setActiveMount}
            options={mountOptions.map((mount) => ({ value: mount, label: formatMountLabel(mount) }))}
          />
        ) : null}
      </InspectorSection>

      <InspectorSection title={t("storage.v2.category.sectionItems")}>
        <div className="sp-inspector-button-row">
          <ActionButton size="sm" variant="secondary" disabled={safeItems.length === 0} disabledReason={safeItems.length === 0 ? t("storage.v2.category.noSafeItems") : undefined} onClick={() => setSelectedIds(new Set(safeItems.map((item) => item.id)))}>
            {t("storage.v2.category.selectSafeBtn")}
          </ActionButton>
          <ActionButton size="sm" variant="ghost" disabled={selectedIds.size === 0} disabledReason={selectedIds.size === 0 ? t("storage.v2.category.noneSelected") : undefined} onClick={() => setSelectedIds(new Set())}>
            {t("storage.category.clearSelectionBtn")}
          </ActionButton>
        </div>
        <DataTable
          ariaLabel={t("storage.v2.category.recycleDetailsAria")}
          columns={recycleColumns}
          rows={visibleItems}
          getRowId={(item) => item.id}
          compact
          onActivate={(item) => toggleItem(item)}
          rowTone={(item) => item.grade === "skip" ? "off" : undefined}
          empty={<div className="sp-centered-empty"><EmptyState title={t("storage.v2.category.emptyRecycleTitle")} summary={t("storage.v2.category.emptyRecycleSummary")} icon="trash" /></div>}
          rowActions={(item) => item.path ? <IconButton icon="folder" label={t("storage.v2.common.openItemDir", { label: item.title })} onClick={() => openDirectory(item.path)} /> : null}
          contextMenu={(rows) => {
            const item = rows[0];
            if (!item) return [];
            const actionable = rows.filter((row) => row.grade !== "skip");
            const allSelected = actionable.length > 0 && actionable.every((row) => selectedIds.has(row.id));
            return [
              ...(item.path
                ? [
                    { label: t("storage.common.openDir"), icon: "folder" as const, action: () => openDirectory(item.path) },
                    { label: t("runtime.v2.locks.menuInspectPath"), icon: "lock" as const, action: () => setLockDialogPath(item.path) },
                    { label: t("storage.common.copyPath"), icon: "copy" as const, action: () => copyPath(item.path) },
                  ]
                : []),
              ...(actionable.length > 0
                ? [{
                    label: allSelected ? t("storage.v2.category.unselectCount", { count: actionable.length }) : t("storage.v2.category.selectCount", { count: actionable.length }),
                    icon: allSelected ? "close" as const : "check" as const,
                    dividerBefore: Boolean(item.path),
                    action: () => {
                      setSelectedIds((previous) => {
                        const next = new Set(previous);
                        for (const row of actionable) {
                          if (allSelected) next.delete(row.id);
                          else next.add(row.id);
                        }
                        return next;
                      });
                    },
                  }]
                : []),
            ];
          }}
        />
      </InspectorSection>

      {groupFilter !== "all" && groupFilter !== "safe" ? (
        <InspectorSection title={t("storage.v2.category.sectionCategoryNote")}>
          <KeyValueRow label={t("storage.v2.category.basisLabel")} value={getRecycleCategoryMeta(groupFilter).inspectorHint} />
        </InspectorSection>
      ) : null}

      <InspectorActions>
        <ActionButton
          variant="danger"
          icon="trash"
          busy={recycleBusy}
          disabled={selectedItems.length === 0 || recycleBusy}
          disabledReason={selectedItems.length === 0 ? t("storage.v2.category.selectToTrashReason") : recycleBusy ? t("storage.category.reasonBusy") : undefined}
          onClick={() => setConfirmOpen(true)}
        >
          {t("storage.category.confirmLabel")}{selectedItems.length > 0 ? ` · ${formatBytes(selectedBytes)}` : ""}
        </ActionButton>
      </InspectorActions>

      <ConfirmDialog
        open={confirmOpen}
        danger
        title={t("storage.category.confirmTitle", { count: selectedItems.length })}
        items={selectedItems.slice(0, 7).map((item) => item.title)}
        consequence={t("storage.v2.category.confirmConsequence", { size: formatBytes(selectedBytes) })}
        confirmLabel={t("storage.category.confirmLabel")}
        busy={recycleBusy}
        error={confirmError}
        onCancel={() => {
          if (recycleBusy) return;
          setConfirmOpen(false);
          setConfirmError(null);
        }}
        onConfirm={() => void executeSelectedRecycle()}
      />
      <FileLockDialog
        open={lockDialogPath !== null}
        initialPath={lockDialogPath ?? ""}
        onClose={() => setLockDialogPath(null)}
        onUnlocked={() => void refreshStorage(true)}
      />
    </InspectorBody>
  );
}
