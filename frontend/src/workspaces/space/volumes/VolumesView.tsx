import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { DiskGauge, MacPermissionsSnapshot, PlacementItem, StorageWorkspaceRaw, VolumeUsage } from "../../../api/types";
import { useI18n } from "../../../i18n";
import { buildUnifiedRecycleItems, formatBytes, formatRelativeTime } from "../../../api/viewModels";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { VolumeOverview } from "./VolumeOverview";
import { useFeedback } from "../../../state/feedback";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn } from "../../../ui/data";
import { ToolbarToggle } from "../../../ui/form";
import { PathChip, StatusBadge } from "../../../ui/readouts";
import { AnchoredMenu, EmptyState, FeedbackBanner, InlineActivity, menuAnchor, type MenuAnchorPoint } from "../../../ui/overlays";
import {
  buildPlacementTooltip,
  estimatePlacementBytes,
  extractMount,
  placementPrimaryAction,
} from "../model";

export function VolumesView({
  storage,
  disks,
  usage,
  onOpenPlacement,
  onOpenRelocate,
  onOpenCategory,
}: {
  storage: StorageWorkspaceRaw | null;
  disks: DiskGauge[];
  usage: VolumeUsage[];
  onOpenPlacement: (item: PlacementItem) => void;
  onOpenRelocate: () => void;
  onOpenCategory: (categoryId: string, title: string, mount?: string) => void;
}) {
  const feedbackStore = useFeedback();
  const { t, locale } = useI18n();
  const [showHealthy, setShowHealthy] = useState(false);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [scanningMount, setScanningMount] = useState<string | null>(null);
  const [volumeMenu, setVolumeMenu] = useState<{ disk: DiskGauge; anchor: MenuAnchorPoint } | null>(null);
  const [macPerms, setMacPerms] = useState<MacPermissionsSnapshot | null>(null);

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

  const allItems = useMemo(() => buildUnifiedRecycleItems(storage), [storage, locale]);
  const safeBytes = allItems.filter((item) => item.grade === "safe").reduce((sum, item) => sum + item.bytes, 0);
  const allPlacementItems = storage?.placement.items ?? [];
  const problemItems = useMemo(
    () => allPlacementItems.filter((item) => item.problem && item.decision !== "declined"),
    [allPlacementItems],
  );
  const healthyItems = useMemo(
    () => allPlacementItems.filter((item) => !item.problem || item.decision === "declined"),
    [allPlacementItems],
  );
  const visiblePlacementItems = useMemo(
    () => [...problemItems, ...(showHealthy ? healthyItems : [])],
    [problemItems, healthyItems, showHealthy],
  );
  usePaneVisibleEntities("space:volumes", visiblePlacementItems.map((item) => item.id));

  const startDeepScan = (mount: string) => {
    setLocalError(null);
    setScanningMount(mount);
    void berthApi
      .startDeepVolumeScan(mount)
      .then((run) => actionApi.show(run.run_id))
      .catch((err) => setLocalError(classifyError(err as Error)))
      .finally(() => setScanningMount(null));
  };

  const copyPath = (path: string) => {
    void navigator.clipboard
      .writeText(path)
      .then(() => feedbackStore.showToast(t("storage.common.toastCopiedDirPath")))
      .catch(() => undefined);
  };

  const openDirectory = (path: string) => {
    void berthApi.openDirectory(path).catch((err) => setLocalError(classifyError(err as Error)));
  };

  const openVolumeMenu = (disk: DiskGauge, event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    setVolumeMenu({ disk, anchor: menuAnchor(event) });
  };

  const placementColumns = useMemo<DataTableColumn<PlacementItem>[]>(() => [
    {
      key: "label",
      header: t("storage.v2.common.colFolder"),
      width: "minmax(111px,0.9fr)",
      render: (item) => (
        <span className="sp-cell-main" title={item.label}>{item.label}</span>
      ),
      sortValue: (item) => item.label,
    },
    {
      key: "path",
      header: t("storage.placement.rowCurrentPath"),
      width: "minmax(141px,1.25fr)",
      render: (item) => {
        const path = item.real_path || item.current_path || "";
        return path ? <PathChip path={path} maxChars={28} /> : <span className="sp-muted">{t("storage.common.unknown")}</span>;
      },
    },
    {
      key: "media",
      header: t("storage.v2.volumes.colVolumeMedia"),
      width: "75px",
      mono: true,
      render: (item) => {
        const path = item.real_path || item.current_path || "";
        return `${extractMount(path)} ${item.media ? item.media.toUpperCase() : t("storage.common.unknown")}`;
      },
      sortValue: (item) => item.media,
    },
    {
      key: "bytes",
      header: t("storage.v2.common.colUsage"),
      width: "75px",
      align: "right",
      mono: true,
      render: (item) => {
        const bytes = storage ? estimatePlacementBytes(item, storage) : null;
        return bytes == null ? <span className="sp-muted">{t("storage.common.unknown")}</span> : formatBytes(bytes);
      },
      sortValue: (item) => (storage ? estimatePlacementBytes(item, storage) ?? 0 : 0),
    },
    {
      key: "state",
      header: t("storage.v2.common.colStatus"),
      width: "81px",
      align: "right",
      render: (item) => {
        const primary = placementPrimaryAction(item);
        return (
          <StatusBadge
            tone={primary ? "warn" : item.pending_restart ? "info" : "neutral"}
            label={primary ? t("storage.v2.placement.badgeNeedsFix") : item.pending_restart ? t("storage.workspace.badgePending") : item.decision === "declined" ? t("storage.workspace.badgeKept") : t("storage.placement.badgeInPlace")}
            tooltip={buildPlacementTooltip(item)}
          />
        );
      },
    },
  ], [storage, locale, t]);

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("storage.v2.volumes.toolbarAria")}>
          {storage?.category_scanning ? (
            <InlineActivity label={t("storage.workspace.scanningMeta")} />
          ) : (
            <span className="sp-toolbar-summary tabular-nums">
              {storage?.scanned_at ? t("storage.workspace.updatedAtMeta", { time: formatRelativeTime(storage.scanned_at) }) : t("storage.v2.volumes.volumeCount", { count: disks.length })}
            </span>
          )}
          <ToolbarSpacer />
          {healthyItems.length > 0 ? (
            <span data-toolbar-overflow="secondary" data-toolbar-label={t("storage.v2.volumes.showHealthyLabel")}>
              <ToolbarToggle
                pressed={showHealthy}
                onPressedChange={setShowHealthy}
                icon="check"
                label={t("storage.placement.badgeInPlace")}
                count={healthyItems.length}
                tone="accent"
              />
            </span>
          ) : null}
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("storage.relocate.dockTitle")}>
            <ActionButton size="sm" variant="secondary" icon="transfer" onClick={onOpenRelocate}>
              {t("storage.relocate.dockTitle")}
            </ActionButton>
          </span>
          {safeBytes > 0 ? (
            <ActionButton size="sm" variant="primary" icon="trash" onClick={() => onOpenCategory("safe", t("storage.category.titleSafe"))}>
              {t("storage.v2.volumes.cleanSafeBtn", { size: formatBytes(safeBytes) })}
            </ActionButton>
          ) : null}
        </Toolbar>
      }
    >
      <FeedbackBanner error={localError ?? feedbackStore.readErrors.storage ?? null} onDismiss={() => setLocalError(null)} />

      {macPerms?.supported && !macPerms.full_disk_access && usage.some((u) => u.status === "permission") ? (
        <section className="sp-fda-banner">
          <div className="sp-fda-copy">
            <span className="sp-fda-title">{t("storage.macFda.rowTitle")}</span>
            <span className="sp-fda-detail">{t("storage.macFda.rowDetail")}</span>
          </div>
          <ActionButton
            size="sm"
            icon="external"
            onClick={() => {
              setLocalError(null);
              void berthApi.openMacSystemSettings("all_files").catch((err) => setLocalError(classifyError(err as Error)));
            }}
          >
            {t("storage.macFda.openBtn")}
          </ActionButton>
        </section>
      ) : null}

      <VolumeOverview
        disks={disks}
        usage={usage}
        onDetails={(category, mount) => {
          const title = category === "all" ? t("storage.workspace.volumeAllTitle", { mount }) : t("storage.v2.volumes.volumeDetailsTitle", { mount });
          onOpenCategory(category, title, mount);
        }}
        renderActions={(disk) => (
          <>
            <IconButton
              icon="refresh"
              label={t("storage.workspace.deepScanMount", { mount: disk.mount })}
              busy={scanningMount === disk.mount}
              onClick={() => startDeepScan(disk.mount)}
            />
            <IconButton icon="transfer" label={t("storage.relocate.dockTitle")} onClick={onOpenRelocate} />
          </>
        )}
        onContextMenu={openVolumeMenu}
      />

      <section className="sp-section" aria-label={t("storage.placement.panelTitle")}>
        <div className="sp-section-head">
          <h2>{t("storage.v2.volumes.placementHeading")}</h2>
          <span className="sp-section-meta tabular-nums">
            {problemItems.length > 0 ? t("storage.v2.volumes.problemsCount", { count: problemItems.length }) : t("storage.v2.volumes.noProblems")}
          </span>
        </div>
        <DataTable
          ariaLabel={t("storage.v2.volumes.placementTableAria")}
          columns={placementColumns}
          rows={visiblePlacementItems}
          getRowId={(item) => item.id}
          selectionMode="single"
          compact
          onActivate={onOpenPlacement}
          rowActions={(item) => {
            const path = item.real_path || item.current_path || "";
            return (
              <>
                {path ? <IconButton icon="folder" label={t("storage.v2.common.openItemDir", { label: item.label })} onClick={() => openDirectory(path)} /> : null}
                <IconButton icon="chevron-right" label={t("storage.v2.volumes.openItemPlacement", { label: item.label })} onClick={() => onOpenPlacement(item)} />
              </>
            );
          }}
          contextMenu={(rows) => {
            const item = rows[0];
            if (!item) return [];
            const path = item.real_path || item.current_path || "";
            return [
              ...(path
                ? [
                    { label: t("storage.common.openDir"), icon: "folder" as const, action: () => openDirectory(path) },
                    { label: t("storage.common.copyPath"), icon: "copy" as const, action: () => copyPath(path) },
                  ]
                : []),
              {
                label: placementPrimaryAction(item) ? t("storage.v2.volumes.menuOpenPlacement") : t("storage.workspace.menuViewDetails"),
                icon: "chevron-right" as const,
                dividerBefore: Boolean(path),
                action: () => onOpenPlacement(item),
              },
            ];
          }}
          empty={
            <div className="sp-centered-empty">
              <EmptyState
                title={t("storage.v2.placement.emptyTitle")}
                summary={showHealthy ? t("storage.v2.volumes.emptyFiltered") : t("storage.v2.volumes.emptyAllHealthy")}
                icon="storage"
              />
            </div>
          }
        />
      </section>

      {volumeMenu ? (
        <AnchoredMenu
          anchor={volumeMenu.anchor}
          onClose={() => setVolumeMenu(null)}
          label={t("storage.v2.volumes.volumeMenuLabel", { mount: volumeMenu.disk.mount })}
          items={[
            {
              label: t("storage.workspace.deepScanMount", { mount: volumeMenu.disk.mount }),
              icon: "refresh",
              action: () => startDeepScan(volumeMenu.disk.mount),
            },
            {
              label: t("storage.relocate.dockTitle"),
              icon: "transfer",
              action: onOpenRelocate,
            },
          ]}
        />
      ) : null}
    </EdgeView>
  );
}
