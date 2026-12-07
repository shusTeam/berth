import { useMemo, useState } from "react";
import { berthApi, classifyError } from "../../../api/client";
import type { DockerContainerView } from "../../../api/types";
import { useNav } from "../../../state/nav";
import { useMachine } from "../../../state/machine";
import { usePlugins } from "../../../state/plugins";
import { useFeedback } from "../../../state/feedback";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn } from "../../../ui/data";
import { SearchField, SegmentedPicker } from "../../../ui/form";
import { CopyPill, StatusLeds } from "../../../ui/readouts";
import { EmptyState, FeedbackBanner, Tooltip } from "../../../ui/overlays";
import { PluginHint } from "../../../features/plugins/PluginHint";
import type { MachineProcessActions } from "../useMachineProcessActions";
import { useNarrowWorkspace } from "../useNarrowWorkspace";
import { useI18n } from "../../../i18n";

type DockerScope = "all" | "running" | "stopped";

export function DockerView({ actions }: { actions: MachineProcessActions }) {
  const { t } = useI18n();
  const navStore = useNav();
  const machineStore = useMachine();
  const pluginsStore = usePlugins();
  const feedbackStore = useFeedback();
  const [scope, setScope] = useState<DockerScope>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const narrow = useNarrowWorkspace();

  const inventory = machineStore.docker;
  const containers = useMemo(() => inventory?.containers ?? [], [inventory?.containers]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return containers.filter((container) => {
      if (scope === "running" && !container.running) return false;
      if (scope === "stopped" && container.running) return false;
      if (!q) return true;
      return `${container.name} ${container.image_name} ${container.project ?? ""}`.toLowerCase().includes(q);
    });
  }, [containers, query, scope]);
  usePaneVisibleEntities("machine:docker", filtered.map((container) => container.id));

  const focusContainer = (container: DockerContainerView) => {
    navStore.focusRightDock({
      entityType: "machine-container",
      entityId: container.id,
      title: container.name,
      workspace: "machine",
      forceOpen: true,
      extra: { subtitle: container.image_name },
    });
  };

  const controlContainer = (container: DockerContainerView, action: "start" | "stop" | "restart") => {
    setBusyId(container.id);
    actions.setLocalError(null);
    const toastMessage =
      action === "stop"
        ? t("runtime.docker.toastStopped", { name: container.name })
        : action === "restart"
          ? t("runtime.docker.toastRestarted", { name: container.name })
          : t("runtime.docker.toastStarted", { name: container.name });
    void berthApi
      .controlDockerContainer(container.id, action)
      .then(() => machineStore.refreshMachine(true))
      .then(() => feedbackStore.showToast(toastMessage))
      .catch((err) => actions.setLocalError(classifyError(err as Error)))
      .finally(() => setBusyId(null));
  };

  const copyText = (text: string, toast: string) => {
    void navigator.clipboard.writeText(text).then(() => feedbackStore.showToast(toast)).catch(() => undefined);
  };

  const columns: DataTableColumn<DockerContainerView>[] = [
    {
      key: "name",
      header: t("runtime.v2.docker.colContainer"),
      width: "minmax(181px,1.35fr)",
      sortValue: (container) => container.name,
      render: (container) => (
        <span className="mc-docker-name">
          <Tooltip label={container.name} details={[`ID ${container.id}`, container.status]}>
            <span className="mc-cell-main">{container.name}</span>
          </Tooltip>
          <CopyPill label={container.id.slice(0, 12)} value={container.id} />
        </span>
      ),
    },
    {
      key: "image",
      header: t("runtime.docker.colImage"),
      width: "minmax(171px,1.15fr)",
      sortValue: (container) => container.image_name,
      render: (container) => <span className="mc-cell-sub">{container.image_name}</span>,
    },
    {
      key: "project",
      header: t("runtime.common.project"),
      width: "minmax(101px,0.8fr)",
      render: (container) => container.project || "—",
    },
    {
      key: "status",
      header: t("runtime.common.status"),
      width: "111px",
      render: (container) => (
        <span className="mc-inline-status">
          <StatusLeds
            size="sm"
            leds={[{ tone: container.running ? "ok" : "off", label: container.running ? t("runtime.common.running") : t("runtime.common.stopped") }]}
          />
          <span>{container.running ? t("runtime.common.running") : t("runtime.common.stopped")}</span>
        </span>
      ),
    },
    { key: "actions", header: "", width: "111px", render: () => null },
  ];

  const tableColumns = narrow
    ? columns
        .filter((column) => ["name", "status", "actions"].includes(column.key))
        .map((column) => ({
          ...column,
          width: column.key === "name" ? "minmax(151px,1fr)" : column.key === "status" ? "91px" : "91px",
        }))
    : columns;

  const contextMenu = (rows: DockerContainerView[]) => {
    const container = rows[0];
    if (!container) return [];
    return [
      { label: t("runtime.v2.common.viewDetails"), action: () => focusContainer(container) },
      {
        label: t("runtime.v2.docker.menuLogWindow"),
        action: () =>
          void berthApi
            .openServiceLogWindow(container.project || "docker", container.name, container.id, true)
            .catch((err) => actions.setLocalError(classifyError(err as Error))),
      },
      { label: t("runtime.docker.menuRestart"), action: () => controlContainer(container, "restart") },
      {
        label: container.running ? t("runtime.docker.menuStop") : t("runtime.docker.menuStart"),
        danger: container.running,
        action: () => controlContainer(container, container.running ? "stop" : "start"),
      },
      { label: t("runtime.ports.menuCopyContainerId"), dividerBefore: true, action: () => copyText(container.id, t("runtime.ports.toastCopiedContainerId")) },
      { label: t("runtime.docker.menuCopyImage"), action: () => copyText(container.image_name, t("runtime.docker.toastCopiedImage")) },
    ];
  };

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("runtime.v2.docker.toolbarAria")}>
          <SegmentedPicker
            ariaLabel={t("runtime.docker.scopeAria")}
            size="sm"
            value={scope}
            onChange={setScope}
            options={[
              { value: "all", label: t("runtime.common.all"), count: containers.length },
              { value: "running", label: t("runtime.common.running"), count: containers.filter((item) => item.running).length },
              { value: "stopped", label: t("runtime.common.stopped"), count: containers.filter((item) => !item.running).length },
            ]}
          />
          <SearchField label={t("runtime.docker.searchLabel")} value={query} onChange={setQuery} placeholder={t("runtime.v2.docker.searchPlaceholder")} />
          <ToolbarSpacer />
          <ActionButton size="sm" variant="ghost" onClick={() => navStore.navigate({ workspace: "space", spaceTab: "recycle" })}>
            {t("runtime.docker.cleanUnused")}
          </ActionButton>
          <IconButton
            icon="external"
            label={t("runtime.ports.openDockerWindow")}
            onClick={() =>
              void berthApi.openDockerWindow().catch((err) => actions.setLocalError(classifyError(err as Error)))
            }
          />
        </Toolbar>
      }
    >
      <FeedbackBanner error={actions.localError ?? machineStore.runtimeReadError} onDismiss={() => actions.setLocalError(null)} />
      {pluginsStore.activeMenuActions("container").length === 0 ? (
        <PluginHint pluginId="lazydocker" feature={t("runtime.docker.pluginFeature")} className="mc-plugin-hint" />
      ) : null}
      {!inventory?.available ? (
        <EmptyState summary={inventory?.unavailable_reason || t("runtime.docker.emptyEngine")} />
      ) : (
        <DataTable
          columns={tableColumns}
          rows={filtered}
          getRowId={(container) => container.id}
          selectedIds={selectedId ? [selectedId] : []}
          onSelectionChange={(ids) => setSelectedId(ids[ids.length - 1] ?? null)}
          onActivate={focusContainer}
          rowActions={(container) => (
            <>
              <IconButton
                icon="refresh"
                label={t("runtime.v2.docker.restartNamed", { name: container.name })}
                busy={busyId === container.id}
                onClick={() => controlContainer(container, "restart")}
              />
              <IconButton
                icon={container.running ? "stop" : "play"}
                label={container.running ? t("runtime.v2.docker.stopNamed", { name: container.name }) : t("runtime.v2.docker.startNamed", { name: container.name })}
                busy={busyId === container.id}
                onClick={() => controlContainer(container, container.running ? "stop" : "start")}
              />
            </>
          )}
          contextMenu={contextMenu}
          selectionMode="single"
          compact
          empty={<EmptyState summary={containers.length === 0 ? t("runtime.docker.emptyContainers") : t("runtime.docker.emptyFiltered")} />}
          ariaLabel={t("runtime.v2.docker.tableAria")}
        />
      )}
    </EdgeView>
  );
}
