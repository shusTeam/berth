import { useMemo, useState } from "react";
import { berthApi, classifyError } from "../../api/client";
import type { ExtPluginView } from "../../api/types";
import { usePaneVisibleEntities } from "../../state/paneVisibleEntities";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useNav } from "../../state/nav";
import { usePlugins } from "../../state/plugins";
import { ActionButton, IconButton } from "../../ui/buttons";
import { DataTable, Toolbar, EdgeView, IconTile, ToolbarSpacer, type DataTableColumn, type DataTableGroup } from "../../ui/data";
import { DirectoryPicker, SearchField, Switch } from "../../ui/form";
import { StatusBadge } from "../../ui/readouts";
import { EmptyState, FeedbackBanner, OverlayDialog } from "../../ui/overlays";
import { getPluginCategoryLabel } from "./pluginUtils";
import { usePluginActions } from "./usePluginActions";
import { usePluginFocusHighlight } from "./pluginFocus";

type TranslateFn = ReturnType<typeof useI18n>["t"];

function statusOf(plugin: ExtPluginView, translate: TranslateFn) {
  if (!plugin.installed) return <StatusBadge tone="neutral" label={translate("settings.env.notInstalled")} />;
  if (!plugin.enabled) return <StatusBadge tone="neutral" label={translate("settings.v2.plugins.disabled")} />;
  if (!plugin.ready) return <StatusBadge tone="warn" label={translate("settings.v2.plugins.notReady")} tooltip={plugin.status_note} />;
  return <StatusBadge tone="ok" label={translate("settings.palette.badge.pluginEnabled")} />;
}

export function DiscoverPluginsView() {
  const { t } = useI18n();
  const navStore = useNav();
  const pluginsStore = usePlugins();
  const feedbackStore = useFeedback();
  const actions = usePluginActions();
  const [query, setQuery] = useState("");
  const [localLoadOpen, setLocalLoadOpen] = useState(false);
  const [customSource, setCustomSource] = useState("");
  const extList = pluginsStore.extPlugins?.plugins ?? [];
  const useMirror = pluginsStore.extPlugins?.use_mirror ?? true;
  const extReadError = feedbackStore.readErrors.extPlugins ?? null;

  const filteredDiscover = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return extList;
    return extList.filter((p) => `${p.name} ${p.summary} ${p.category} ${p.publisher}`.toLowerCase().includes(q));
  }, [extList, query]);
  usePaneVisibleEntities("plugins:discover", filteredDiscover.map((plugin) => plugin.id));
  const focusedPluginId = usePluginFocusHighlight("discover", Boolean(navStore.pluginFocusId && filteredDiscover.some((plugin) => plugin.id === navStore.pluginFocusId)));

  const selectedPluginId = navStore.rightDockFocus?.entityType === "plugin-ext" ? navStore.rightDockFocus.entityId : null;
  const openInspector = (plugin: ExtPluginView) =>
    navStore.focusRightDock({
      entityType: "plugin-ext",
      entityId: plugin.id,
      title: plugin.name,
      workspace: "plugins",
      extra: { subtitle: plugin.summary },
      forceOpen: true,
    });

  const groups = useMemo<DataTableGroup[]>(() => {
    const map = new Map<string, string[]>();
    for (const plugin of filteredDiscover) {
      const label = getPluginCategoryLabel(plugin.category, t);
      map.set(label, [...(map.get(label) ?? []), plugin.id]);
    }
    return [...map.entries()].map(([label, rowIds]) => ({ key: label, label, rowIds }));
  }, [filteredDiscover, t]);

  const columns = useMemo<DataTableColumn<ExtPluginView>[]>(
    () => [
      {
        key: "plugin",
        header: t("settings.v2.plugins.colPlugin"),
        width: "minmax(201px,1.4fr)",
        render: (plugin) => {
          const official = plugin.publisher.includes("官方") || plugin.official_seed; /* i18n-ignore */
          return (
            <span className="plg-name-cell" id={`plugin-card-${plugin.id}`} data-focus={focusedPluginId === plugin.id ? "true" : undefined}>
              <IconTile icon="puzzle" tone={official ? "accent" : "neutral"} />
              <span className="plg-name-text">
                <strong>{plugin.name}</strong>
                <small>{official ? t("settings.plugins.officialPublisher") : plugin.publisher || t("settings.plugins.communityPublisher")}</small>
              </span>
            </span>
          );
        },
        sortValue: (plugin) => plugin.name,
      },
      {
        key: "version",
        header: t("settings.v2.plugins.colVersion"),
        width: "81px",
        mono: true,
        render: (plugin) => <span className="plg-muted">{plugin.version ? `v${plugin.version}` : t("common.unknown")}</span>,
      },
      {
        key: "summary",
        header: t("settings.v2.plugins.colSummary"),
        width: "minmax(171px,1fr)",
        render: (plugin) => <span className="plg-ellipsis">{plugin.summary || t("common.unknown")}</span>,
      },
      {
        key: "status",
        header: t("settings.plugins.colStatus"),
        width: "91px",
        align: "right",
        render: (plugin) => statusOf(plugin, t),
      },
    ],
    [focusedPluginId, t],
  );

  const installFolder = async (): Promise<boolean> => {
    const src = customSource.trim();
    if (!src) return false;
    actions.setLocalErr(null);
    try {
      await berthApi.setExtPlugin(src, true, "", false);
      setCustomSource("");
      await pluginsStore.refreshExtPlugins();
      feedbackStore.showToast(t("settings.plugins.toastPackageLoaded"));
      return true;
    } catch (err) {
      actions.setLocalErr(classifyError(err as Error));
      return false;
    }
  };

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("settings.v2.plugins.discoverToolbarAria")}>
          <SearchField label={t("settings.plugins.searchLabel")} value={query} onChange={setQuery} placeholder={t("settings.v2.plugins.searchShortPlaceholder")} />
          <ToolbarSpacer />
          <span className="plg-toolbar-label">{t("settings.v2.plugins.mirrorShort")}</span>
          <Switch
            label={t("settings.plugins.mirrorLabel")}
            checked={useMirror}
            disabled={actions.busyId === "__market__"}
            onChange={(next) => void actions.refreshMarket(next, next ? t("settings.plugins.toastMirrorOn") : t("settings.plugins.toastMirrorOff"))}
          />
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("settings.v2.plugins.loadLocalShort")}>
            <ActionButton size="sm" variant="ghost" icon="plus" onClick={() => setLocalLoadOpen(true)}>{t("settings.v2.plugins.loadLocalShort")}</ActionButton>
          </span>
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("settings.plugins.refreshCatalog")}>
            <IconButton icon="refresh" label={t("settings.v2.plugins.refreshMarketAria")} busy={actions.busyId === "__market__"} onClick={() => void actions.refreshMarket(useMirror, t("settings.plugins.toastMarketRefreshed"))} />
          </span>
        </Toolbar>
      }
    >
      <FeedbackBanner error={actions.localErr} onDismiss={() => actions.setLocalErr(null)} />
      <DataTable
        ariaLabel={t("settings.v2.plugins.discoverTableAria")}
        columns={columns}
        rows={filteredDiscover}
        groups={groups}
        getRowId={(plugin) => plugin.id}
        selectedIds={selectedPluginId ? [selectedPluginId] : []}
        selectionMode="single"
        onSelectionChange={(ids) => {
          const plugin = filteredDiscover.find((item) => item.id === ids[0]);
          if (plugin) openInspector(plugin);
        }}
        onActivate={openInspector}
        empty={
          extList.length === 0 && extReadError ? (
            <EmptyState summary={t("settings.plugins.catalogReadErr", { message: extReadError.message })} actionLabel={t("settings.common.retry")} onAction={() => void pluginsStore.refreshExtPlugins()} />
          ) : (
            <EmptyState
              summary={extList.length === 0 ? t("settings.plugins.catalogEmpty") : t("settings.plugins.catalogNoMatch")}
              actionLabel={extList.length === 0 ? t("settings.plugins.refreshNow") : t("settings.common.clearSearch")}
              onAction={extList.length === 0 ? () => void actions.refreshMarket(useMirror, t("settings.plugins.toastMarketRefreshed")) : () => setQuery("")}
            />
          )
        }
        rowActions={(plugin) =>
          plugin.installed ? (
            <Switch label={t("settings.plugins.enableNamed", { name: plugin.name })} checked={plugin.enabled} disabled={actions.busyId === plugin.id} onChange={(next) => void actions.toggleExt(plugin, next)} />
          ) : (
            <ActionButton size="sm" variant="secondary" busy={actions.busyId === plugin.id} onClick={() => void actions.toggleExt(plugin, true, plugin.portable_available)}>
              {plugin.portable_available ? t("settings.common.install") : t("settings.common.enable")}
            </ActionButton>
          )
        }
        contextMenu={(rows) => {
          const plugin = rows[0];
          if (!plugin) return [];
          return [
            { label: t("settings.v2.env.openInspector"), icon: "sidebar-open", action: () => openInspector(plugin) },
            {
              label: plugin.installed ? (plugin.enabled ? t("settings.v2.plugins.disable") : t("settings.common.enable")) : plugin.portable_available ? t("settings.v2.plugins.installAndEnable") : t("settings.common.enable"),
              icon: "check",
              action: () => void actions.toggleExt(plugin, !plugin.enabled, !plugin.installed && plugin.portable_available),
            },
            {
              label: t("settings.v2.plugins.copyPluginId"),
              icon: "copy",
              dividerBefore: true,
              action: () => void navigator.clipboard.writeText(plugin.id).catch(() => undefined),
            },
          ];
        }}
      />
      <OverlayDialog open={localLoadOpen} label={t("settings.plugins.loadLocalPanel")} onCancel={() => setLocalLoadOpen(false)}>
        <div className="plg-dialog-body">
          <DirectoryPicker value={customSource} onChange={setCustomSource} placeholder={t("settings.plugins.localDirPlaceholder")} title={t("settings.plugins.localDirTitle")} />
          <div className="plg-dialog-actions">
            <ActionButton size="sm" variant="ghost" onClick={() => setLocalLoadOpen(false)}>{t("settings.common.cancel")}</ActionButton>
            <ActionButton
              variant="primary"
              size="sm"
              disabled={!customSource.trim()}
              disabledReason={!customSource.trim() ? t("settings.plugins.localDirRequired") : undefined}
              onClick={() => void installFolder().then((ok) => { if (ok) setLocalLoadOpen(false); })}
            >
              {t("settings.plugins.loadPlugin")}
            </ActionButton>
          </div>
        </div>
      </OverlayDialog>
    </EdgeView>
  );
}
