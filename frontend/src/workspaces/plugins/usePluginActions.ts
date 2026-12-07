import { useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { ExtPluginView, PluginState } from "../../api/types";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { usePlugins } from "../../state/plugins";

export function usePluginActions() {
  const { t } = useI18n();
  const pluginsStore = usePlugins();
  const feedbackStore = useFeedback();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [localErr, setLocalErr] = useState<StructuredUIError | null>(null);

  const refreshMarket = async (nextMirror: boolean, toastText: string) => {
    setBusyId("__market__");
    setLocalErr(null);
    try {
      await berthApi.refreshExtPluginMarket("", nextMirror);
      await pluginsStore.refreshExtPlugins();
      feedbackStore.showToast(toastText);
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const toggleExt = async (plugin: ExtPluginView, nextEnabled: boolean, download = false) => {
    setBusyId(plugin.id);
    setLocalErr(null);
    try {
      await berthApi.setExtPlugin(plugin.id, nextEnabled, "", download);
      await pluginsStore.refreshExtPlugins();
      feedbackStore.showToast(nextEnabled ? t("settings.plugins.toastEnabled", { name: plugin.name }) : t("settings.plugins.toastDisabled", { name: plugin.name }));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const toggleBuiltin = async (plugin: PluginState, next: boolean) => {
    setBusyId(plugin.id);
    setLocalErr(null);
    try {
      const updated = await berthApi.setPlugin(plugin.id, next, null);
      pluginsStore.setBuiltinPlugins(updated);
      feedbackStore.showToast(next ? t("settings.plugins.toastEnabled", { name: plugin.name }) : t("settings.plugins.toastTurnedOff", { name: plugin.name }));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const openPluginPageWindow = (plugin: ExtPluginView) => {
    const title = plugin.page?.title || plugin.name;
    void berthApi
      .openToolWindow(
        `plugin-${plugin.id}`,
        `/?view=plugin-page&id=${encodeURIComponent(plugin.id)}&title=${encodeURIComponent(title)}`,
        title,
        885,
        625,
        true,
      )
      .catch((err) => setLocalErr(classifyError(err as Error)));
  };

  return { busyId, localErr, setLocalErr, refreshMarket, toggleExt, toggleBuiltin, openPluginPageWindow };
}
