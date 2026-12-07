import { useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { usePlugins } from "../../state/plugins";
import { ActionButton } from "../../ui/buttons";
import { Switch } from "../../ui/form";
import { InspectorActions, InspectorBody, InspectorSection, KeyValueRow } from "../../ui/inspector";
import { StatusBadge, TagPill } from "../../ui/readouts";
import { EmptyState, FeedbackBanner } from "../../ui/overlays";

export function PluginRightPane({ kind, pluginId }: { kind: "ext" | "builtin"; pluginId: string }) {
  const { t } = useI18n();
  const pluginsStore = usePlugins();
  const feedbackStore = useFeedback();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [localErr, setLocalErr] = useState<StructuredUIError | null>(null);

  if (kind === "builtin") {
    const plugin = (pluginsStore.builtinPlugins ?? []).find((item) => item.id === pluginId);
    if (!plugin) return <EmptyState summary={t("settings.v2.plugins.builtinNotFound", { id: pluginId })} />;
    return (
      <InspectorBody>
        <FeedbackBanner error={localErr} onDismiss={() => setLocalErr(null)} />
        <InspectorActions>
          <Switch
            label={t("settings.plugins.enableNamed", { name: plugin.name })}
            checked={plugin.enabled}
            disabled={busyId === plugin.id}
            onChange={(next) => {
              setBusyId(plugin.id);
              setLocalErr(null);
              void berthApi
                .setPlugin(plugin.id, next, null)
                .then((updated) => {
                  pluginsStore.setBuiltinPlugins(updated);
                  feedbackStore.showToast(next ? t("settings.plugins.toastEnabled", { name: plugin.name }) : t("settings.plugins.toastTurnedOff", { name: plugin.name }));
                })
                .catch((err) => setLocalErr(classifyError(err as Error)))
                .finally(() => setBusyId(null));
            }}
          />
        </InspectorActions>
        <InspectorSection title={t("settings.nav.plugins")}>
          <KeyValueRow label={t("settings.v2.plugins.pluginIdLabel")} value={plugin.id} mono copyValue={plugin.id} />
          <KeyValueRow label={t("runtime.ports.colSource")} value={t("settings.v2.plugins.builtinCoreComponent")} />
          <KeyValueRow
            label={t("settings.v2.plugins.runtimeStatusLabel")}
            value={plugin.status === "active" ? t("settings.plugins.statusActive") : plugin.status === "failed" ? t("settings.plugins.statusFailed") : t("settings.plugins.statusOff")}
            tone={plugin.status === "active" ? "ok" : plugin.status === "failed" ? "danger" : "muted"}
          />
          <KeyValueRow label={t("settings.v2.plugins.featureDescLabel")} value={plugin.reason || plugin.description || t("common.unknown")} />
        </InspectorSection>
      </InspectorBody>
    );
  }

  const plugin = (pluginsStore.extPlugins?.plugins ?? []).find((item) => item.id === pluginId);
  if (!plugin) return <EmptyState summary={t("settings.v2.plugins.extNotFound", { id: pluginId })} />;

  const toggleExt = (nextEnabled: boolean, download = false) => {
    setBusyId(plugin.id);
    setLocalErr(null);
    void berthApi
      .setExtPlugin(plugin.id, nextEnabled, "", download)
      .then(() => pluginsStore.refreshExtPlugins())
      .then(() => feedbackStore.showToast(nextEnabled ? t("settings.plugins.toastEnabled", { name: plugin.name }) : t("settings.plugins.toastDisabled", { name: plugin.name })))
      .catch((err) => setLocalErr(classifyError(err as Error)))
      .finally(() => setBusyId(null));
  };
  const openPageWindow = () => {
    const title = plugin.page?.title || plugin.name;
    void berthApi
      .openToolWindow(`plugin-${plugin.id}`, `/?view=plugin-page&id=${encodeURIComponent(plugin.id)}&title=${encodeURIComponent(title)}`, title, 885, 625, true)
      .catch((err) => setLocalErr(classifyError(err as Error)));
  };

  return (
    <InspectorBody>
      <FeedbackBanner error={localErr} onDismiss={() => setLocalErr(null)} />
      <InspectorActions
        trailing={plugin.installed ? <Switch label={t("settings.plugins.enableNamed", { name: plugin.name })} checked={plugin.enabled} disabled={busyId === plugin.id} onChange={(next) => toggleExt(next)} /> : undefined}
      >
        {!plugin.installed ? (
          <ActionButton size="sm" variant="primary" busy={busyId === plugin.id} onClick={() => toggleExt(true, plugin.portable_available)}>
            {plugin.portable_available ? t("settings.v2.plugins.installAndEnable") : t("settings.common.enable")}
          </ActionButton>
        ) : plugin.enabled && plugin.page ? (
          <ActionButton size="sm" variant="primary" icon="external" onClick={openPageWindow}>{t("settings.v2.plugins.openStandaloneWindow")}</ActionButton>
        ) : null}
        {plugin.ui === "external" ? (
          <ActionButton
            size="sm"
            variant="ghost"
            busy={busyId === `locate:${plugin.id}`}
            onClick={() => {
              setBusyId(`locate:${plugin.id}`);
              setLocalErr(null);
              void berthApi
                .pickExecutable(t("settings.plugins.pickExecTitle", { name: plugin.name }))
                .then((picked) => (picked ? berthApi.setExtPlugin(plugin.id, true, picked, false) : undefined))
                .then((res) => (res !== undefined ? pluginsStore.refreshExtPlugins() : undefined))
                .catch((err) => setLocalErr(classifyError(err as Error)))
                .finally(() => setBusyId(null));
            }}
          >
            {t("settings.v2.plugins.locateExecShort")}
          </ActionButton>
        ) : null}
        {plugin.installed && !plugin.official_seed ? (
          <ActionButton
            size="sm"
            variant="danger"
            busy={busyId === `rm:${plugin.id}`}
            onClick={() => {
              setBusyId(`rm:${plugin.id}`);
              setLocalErr(null);
              void berthApi
                .removeExtPlugin(plugin.id)
                .then(() => pluginsStore.refreshExtPlugins())
                .then(() => feedbackStore.showToast(t("settings.plugins.toastUninstalled", { name: plugin.name })))
                .catch((err) => setLocalErr(classifyError(err as Error)))
                .finally(() => setBusyId(null));
            }}
          >
            {t("settings.plugins.uninstall")}
          </ActionButton>
        ) : null}
      </InspectorActions>
      <InspectorSection title={t("settings.nav.plugins")}>
        <KeyValueRow label={t("settings.v2.plugins.pluginIdLabel")} value={plugin.id} mono copyValue={plugin.id} />
        <KeyValueRow label={t("settings.v2.plugins.publisherLabel")} value={plugin.publisher || t("settings.plugins.communityPublisher")} />
        <KeyValueRow label={t("settings.v2.plugins.typeVersionLabel")} value={`${plugin.ui === "embedded" ? t("settings.plugins.uiEmbeddedLong") : t("settings.plugins.uiExternalLong")} · ${plugin.version ? `v${plugin.version}` : t("common.unknown")}`} />
        <KeyValueRow
          label={t("settings.plugins.colStatus")}
          value={plugin.installed ? plugin.enabled ? t("settings.plugins.badgeEnabled") : t("settings.plugins.badgeInstalled") : t("settings.env.notInstalled")}
          end={<StatusBadge tone={plugin.enabled ? "ok" : "neutral"} label={plugin.ready ? t("settings.plugins.statusReady") : t("settings.v2.plugins.notReady")} />}
        />
        <KeyValueRow label={t("settings.v2.plugins.colSummary")} value={plugin.status_note || plugin.summary || t("common.unknown")} />
      </InspectorSection>
      <InspectorSection title={t("settings.v2.plugins.permissionsSection")} meta={plugin.permissions?.length ?? 0}>
        {(plugin.permissions ?? []).length === 0 ? (
          <KeyValueRow label={t("ssh.common.perms")} value={t("settings.v2.plugins.noExtraPerms")} />
        ) : (
          plugin.permissions.map((permission) => <KeyValueRow key={permission} label={t("ssh.common.perms")} value={permission} mono end={<TagPill tone="muted" label={t("settings.v2.plugins.declaredTag")} />} />)
        )}
      </InspectorSection>
    </InspectorBody>
  );
}
