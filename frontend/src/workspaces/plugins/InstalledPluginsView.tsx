import { useMemo } from "react";
import type { ExtPluginView, PluginState } from "../../api/types";
import { usePaneVisibleEntities } from "../../state/paneVisibleEntities";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useNav } from "../../state/nav";
import { usePlugins } from "../../state/plugins";
import { ActionButton } from "../../ui/buttons";
import { DataTable, Toolbar, EdgeView, IconTile, type DataTableColumn, type DataTableGroup } from "../../ui/data";
import { Switch } from "../../ui/form";
import { StatusBadge } from "../../ui/readouts";
import { EmptyState, FeedbackBanner } from "../../ui/overlays";
import { usePluginActions } from "./usePluginActions";
import { usePluginFocusHighlight } from "./pluginFocus";

type TranslateFn = ReturnType<typeof useI18n>["t"];

type InstalledRow =
  | { kind: "builtin"; id: string; plugin: PluginState }
  | { kind: "ext"; id: string; plugin: ExtPluginView };

function rowStatus(row: InstalledRow, translate: TranslateFn) {
  if (row.kind === "builtin") {
    const plugin = row.plugin;
    return (
      <StatusBadge
        tone={plugin.status === "active" ? "ok" : plugin.status === "failed" ? "danger" : "neutral"}
        label={plugin.status === "active" ? translate("settings.plugins.statusActive") : plugin.status === "failed" ? translate("settings.plugins.statusFailed") : translate("settings.plugins.statusOff")}
        tooltip={plugin.reason || plugin.description}
      />
    );
  }
  const plugin = row.plugin;
  return <StatusBadge tone={plugin.enabled ? "ok" : "neutral"} label={plugin.enabled ? translate("settings.plugins.badgeEnabled") : translate("settings.plugins.badgeInstalled")} tooltip={plugin.status_note || plugin.summary} />;
}

export function InstalledPluginsView() {
  const { t } = useI18n();
  const navStore = useNav();
  const pluginsStore = usePlugins();
  const feedbackStore = useFeedback();
  const actions = usePluginActions();
  const builtins = pluginsStore.builtinPlugins ?? [];
  const extList = pluginsStore.extPlugins?.plugins ?? [];
  const extReadError = feedbackStore.readErrors.extPlugins ?? null;
  const builtinReadError = feedbackStore.readErrors.builtinPlugins ?? null;

  const rows = useMemo<InstalledRow[]>(
    () => [
      ...builtins.map((plugin) => ({ kind: "builtin" as const, id: plugin.id, plugin })),
      ...extList.filter((plugin) => plugin.installed).map((plugin) => ({ kind: "ext" as const, id: plugin.id, plugin })),
    ],
    [builtins, extList],
  );
  usePaneVisibleEntities("plugins:installed", rows.map((row) => row.id));
  const focusedPluginId = usePluginFocusHighlight("installed", Boolean(navStore.pluginFocusId && rows.some((row) => row.id === navStore.pluginFocusId)));

  const selectedPluginId =
    navStore.rightDockFocus?.entityType === "plugin-ext" || navStore.rightDockFocus?.entityType === "plugin-builtin"
      ? navStore.rightDockFocus.entityId
      : null;
  const openInspector = (row: InstalledRow) => {
    const title = row.kind === "builtin" ? row.plugin.name : row.plugin.name;
    const subtitle = row.kind === "builtin" ? row.plugin.description : row.plugin.summary;
    navStore.focusRightDock({
      entityType: row.kind === "builtin" ? "plugin-builtin" : "plugin-ext",
      entityId: row.id,
      title,
      workspace: "plugins",
      extra: { subtitle },
      forceOpen: true,
    });
  };

  const columns = useMemo<DataTableColumn<InstalledRow>[]>(
    () => [
      {
        key: "plugin",
        header: t("settings.v2.plugins.colPlugin"),
        width: "minmax(201px,1.3fr)",
        render: (row) => {
          const enabled = row.kind === "builtin" ? row.plugin.enabled : row.plugin.enabled;
          const name = row.kind === "builtin" ? row.plugin.name : row.plugin.name;
          return (
            <span className="plg-name-cell" id={`plugin-card-${row.id}`} data-focus={focusedPluginId === row.id ? "true" : undefined}>
              <IconTile icon="puzzle" tone={enabled ? "accent" : "neutral"} />
              <span className="plg-name-text">
                <strong>{name}</strong>
                <small>{row.kind === "builtin" ? t("settings.v2.plugins.builtinCoreComponent") : row.plugin.ui === "embedded" ? t("settings.plugins.uiEmbeddedSlot") : t("settings.plugins.uiExternalShort")}</small>
              </span>
            </span>
          );
        },
        sortValue: (row) => (row.kind === "builtin" ? row.plugin.name : row.plugin.name),
      },
      {
        key: "version",
        header: t("settings.v2.plugins.colVersion"),
        width: "81px",
        mono: true,
        render: (row) => <span className="plg-muted">{row.kind === "ext" && row.plugin.version ? `v${row.plugin.version}` : t("common.unknown")}</span>,
      },
      {
        key: "summary",
        header: t("settings.v2.plugins.colSummary"),
        width: "minmax(171px,1fr)",
        render: (row) => <span className="plg-ellipsis">{row.kind === "builtin" ? row.plugin.reason || row.plugin.description : row.plugin.status_note || row.plugin.summary}</span>,
      },
      {
        key: "status",
        header: t("settings.plugins.colStatus"),
        width: "91px",
        align: "right",
        render: (row) => rowStatus(row, t),
      },
    ],
    [focusedPluginId, t],
  );

  const groups = useMemo<DataTableGroup[]>(
    () => [
      { key: "builtin", label: t("settings.v2.plugins.groupBuiltin"), rowIds: rows.filter((row) => row.kind === "builtin").map((row) => row.id) },
      { key: "ext", label: t("settings.plugins.cat.other"), rowIds: rows.filter((row) => row.kind === "ext").map((row) => row.id) },
    ].filter((group) => group.rowIds.length > 0),
    [rows, t],
  );

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("settings.v2.plugins.installedToolbarAria")}>
          <StatusBadge tone="neutral" label={t("settings.v2.plugins.installedCountBadge", { builtin: builtins.length, ext: extList.filter((p) => p.installed).length })} />
        </Toolbar>
      }
    >
      <FeedbackBanner error={actions.localErr} onDismiss={() => actions.setLocalErr(null)} />
      <DataTable
        ariaLabel={t("settings.v2.plugins.installedTableAria")}
        columns={columns}
        rows={rows}
        groups={groups}
        getRowId={(row) => row.id}
        selectedIds={selectedPluginId ? [selectedPluginId] : []}
        selectionMode="single"
        onSelectionChange={(ids) => {
          const row = rows.find((item) => item.id === ids[0]);
          if (row) openInspector(row);
        }}
        onActivate={openInspector}
        empty={
          builtinReadError || extReadError ? (
            <EmptyState summary={t("settings.plugins.installedReadErr", { message: (builtinReadError ?? extReadError)!.message })} actionLabel={t("settings.common.retry")} onAction={() => void Promise.all([pluginsStore.refreshExtPlugins(), pluginsStore.refreshBuiltinPlugins()])} />
          ) : (
            <EmptyState summary={t("settings.plugins.installedEmpty")} actionLabel={t("settings.plugins.browseDiscover")} onAction={() => navStore.setPluginsTab("discover")} />
          )
        }
        rowActions={(row) => (
          <>
            {row.kind === "ext" && row.plugin.installed && row.plugin.enabled && row.plugin.page ? (
              <ActionButton size="sm" variant="ghost" icon="external" onClick={() => actions.openPluginPageWindow(row.plugin as ExtPluginView)}>{t("settings.plugins.openWindow")}</ActionButton>
            ) : null}
            <Switch
              label={t("settings.plugins.enableNamed", { name: row.kind === "builtin" ? row.plugin.name : row.plugin.name })}
              checked={row.kind === "builtin" ? row.plugin.enabled : row.plugin.enabled}
              disabled={actions.busyId === row.id}
              onChange={(next) => {
                if (row.kind === "builtin") void actions.toggleBuiltin(row.plugin, next);
                else void actions.toggleExt(row.plugin, next);
              }}
            />
          </>
        )}
        contextMenu={(selectedRows) => {
          const row = selectedRows[0];
          if (!row) return [];
          return [
            { label: t("settings.v2.env.openInspector"), icon: "sidebar-open", action: () => openInspector(row) },
            {
              label: t("settings.v2.plugins.copyPluginId"),
              icon: "copy",
              action: () => void navigator.clipboard.writeText(row.id).catch(() => undefined),
            },
          ];
        }}
      />
    </EdgeView>
  );
}
