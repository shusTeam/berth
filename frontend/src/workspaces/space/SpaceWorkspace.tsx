import { useEffect, useMemo, useState } from "react";
import type { PlacementItem } from "../../api/types";
import { ALL_VOLUMES_VALUE, buildUnifiedRecycleItems } from "../../api/viewModels";
import { useFeedback } from "../../state/feedback";
import { useNav } from "../../state/nav";
import { useSpace } from "../../state/space";
import { ActionButton } from "../../ui/buttons";
import { Toolbar, EdgeView } from "../../ui/data";
import { SkeletonPanel } from "../../ui/overlays";
import { ViewStage } from "../../ui/shell";
import { normalizeMountLabel } from "./model";
import { ReclaimView } from "./reclaim/ReclaimView";
import { SpaceRightPane } from "./SpaceRightPane";
import { VolumesView } from "./volumes/VolumesView";
import { useI18n } from "../../i18n";

type DetachedFocus = {
  mode: "placement" | "relocate" | "category";
  targetId: string;
  mountFilter?: string;
  title: string;
};

export function SpaceWorkspace({
  detached = false,
  initialTab,
}: {
  detached?: boolean;
  initialTab?: "volumes" | "recycle";
} = {}) {
  const { t, locale } = useI18n();
  const navStore = useNav();
  const spaceStore = useSpace();
  const feedbackStore = useFeedback();
  const { setSpaceTab } = navStore;
  const { refreshStorage } = spaceStore;
  const [mountFilter, setMountFilter] = useState<string>(ALL_VOLUMES_VALUE);
  const [detachedFocus, setDetachedFocus] = useState<DetachedFocus | null>(null);

  useEffect(() => {
    if (!detached) return;
    if (initialTab) setSpaceTab(initialTab);
    void refreshStorage(false);
  }, [detached, initialTab, setSpaceTab, refreshStorage]);

  const storage = spaceStore.storage;
  const disks = useMemo(
    () => (Array.isArray(spaceStore.volumes) ? spaceStore.volumes : Array.isArray(storage?.placement.disks) ? storage.placement.disks : []),
    [spaceStore.volumes, storage?.placement.disks],
  );
  const usage = useMemo(() => storage?.volume_usage ?? [], [storage?.volume_usage]);
  const allItems = useMemo(() => buildUnifiedRecycleItems(storage), [storage, locale]);
  const mountOptions = useMemo(
    () => [ALL_VOLUMES_VALUE, ...Array.from(new Set(disks.map((disk) => normalizeMountLabel(disk.mount))))],
    [disks],
  );

  const openPlacementPane = (item: PlacementItem) => {
    if (detached) {
      setDetachedFocus({ mode: "placement", targetId: item.id, title: item.label });
      return;
    }
    navStore.focusRightDock({
      entityType: "space-placement",
      entityId: item.id,
      title: item.label,
      workspace: "space",
      forceOpen: true,
    });
  };

  const openRelocatePane = () => {
    if (detached) {
      setDetachedFocus({ mode: "relocate", targetId: "custom", title: t("storage.relocate.dockTitle") });
      return;
    }
    navStore.focusRightDock({
      entityType: "space-relocate",
      entityId: "custom",
      title: t("storage.relocate.dockTitle"),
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
    navStore.focusRightDock({
      entityType: "space-category",
      entityId: categoryId,
      title,
      workspace: "space",
      extra: cleanMount ? { mount: cleanMount } : undefined,
      forceOpen: true,
    });
  };

  if (!storage && disks.length === 0) {
    return (
      <SkeletonPanel
        rows={4}
        variant="volumes"
        error={feedbackStore.readErrors.storage}
        onRetry={() => void spaceStore.refreshStorage(true)}
      />
    );
  }

  if (detached && detachedFocus) {
    return (
      <EdgeView
        toolbar={
          <Toolbar ariaLabel={t("storage.v2.workspace.detailToolbarAria")}>
            <ActionButton size="sm" variant="secondary" icon="arrow-left" onClick={() => setDetachedFocus(null)}>
              {t("storage.workspace.backToOverview")}
            </ActionButton>
            <strong className="sp-detached-title">{detachedFocus.title}</strong>
          </Toolbar>
        }
      >
        <div className="sp-detached-pane">
          <SpaceRightPane
            mode={detachedFocus.mode}
            targetId={detachedFocus.targetId}
            mountFilter={detachedFocus.mountFilter}
            onRetargetCategory={(targetId, title, mount) =>
              setDetachedFocus({ mode: "category", targetId, title, mountFilter: mount })
            }
          />
        </div>
      </EdgeView>
    );
  }

  return (
    <ViewStage activeKey={navStore.spaceTab} className="sp-workspace-stage">
      {navStore.spaceTab === "volumes" ? (
        <VolumesView
          storage={storage}
          disks={disks}
          usage={usage}
          onOpenPlacement={openPlacementPane}
          onOpenRelocate={openRelocatePane}
          onOpenCategory={openCategoryPane}
        />
      ) : (
        <ReclaimView
          allItems={allItems}
          mountOptions={mountOptions}
          mountFilter={mountFilter}
          detached={detached}
          onMountFilterChange={setMountFilter}
          onOpenCategory={openCategoryPane}
        />
      )}
    </ViewStage>
  );
}
