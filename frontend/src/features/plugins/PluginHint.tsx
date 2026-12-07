import { t as tr, useI18n } from "../../i18n";
import { type PluginCapabilityState } from "../../state/types";
import { useNav } from "../../state/nav";
import { usePlugins } from "../../state/plugins";
import { ActionButton } from "../../ui/buttons";

export function pluginHintCopy(
  state: PluginCapabilityState,
  pluginName: string,
  feature: string,
): { summary: string; actionLabel?: string } | null {
  switch (state) {
    case "not_installed":
      return { summary: tr("common.pluginHint.notInstalled", { feature, plugin: pluginName }), actionLabel: tr("common.pluginHint.goInstall") };
    case "disabled":
      return { summary: tr("common.pluginHint.disabled", { feature, plugin: pluginName }), actionLabel: tr("common.pluginHint.goEnable") };
    case "unsupported":
      return { summary: tr("common.pluginHint.unsupported", { feature, plugin: pluginName }) };
    default:
      return null;
  }
}

/** 功能入口缺插件时的统一引导：一行直白文案加“去安装 / 去启用”，跳到插件页并展开对应卡片。就绪时不渲染。 */
export function PluginHint({ pluginId, feature, className }: { pluginId: string; feature: string; className?: string }) {
  useI18n();
  const navStore = useNav();
  const pluginsStore = usePlugins();
  const cap = pluginsStore.pluginCapability(pluginId);
  const copy = pluginHintCopy(cap.state, cap.name ?? pluginId, feature);
  if (!copy) return null;
  const tab = cap.state === "not_installed" ? "discover" : "installed";
  return (
    <div className={["ui-plugin-hint", className].filter(Boolean).join(" ")} data-state={cap.state} role="status">
      <span className="ui-plugin-hint-text">{copy.summary}</span>
      {copy.actionLabel ? (
        <ActionButton
          size="sm"
          variant="secondary"
          onClick={() => navStore.navigate({ workspace: "plugins", pluginsTab: tab, pluginId })}
        >
          {copy.actionLabel}
        </ActionButton>
      ) : null}
    </div>
  );
}
