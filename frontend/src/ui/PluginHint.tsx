import { t, useI18n } from "../i18n";
import { useBerthStore, type PluginCapabilityState } from "../state/BerthStore";
import { AuthCard } from "./AuthCard";
import { ActionButton } from "./primitives";

export function pluginHintCopy(
  state: PluginCapabilityState,
  pluginName: string,
  feature: string,
): { summary: string; actionLabel?: string } | null {
  switch (state) {
    case "not_installed":
      return { summary: t("common.pluginHint.notInstalled", { feature, plugin: pluginName }), actionLabel: t("common.pluginHint.goInstall") };
    case "disabled":
      return { summary: t("common.pluginHint.disabled", { plugin: pluginName, feature }), actionLabel: t("common.pluginHint.goEnable") };
    case "unsupported":
      return { summary: t("common.pluginHint.unsupported", { feature, plugin: pluginName }) };
    default:
      return null;
  }
}

/** 功能入口缺插件时的统一引导：一行直白文案加“去安装 / 去启用”，跳到插件页并展开对应卡片。就绪时不渲染。 */
export function PluginHint({ pluginId, feature, className }: { pluginId: string; feature: string; className?: string }) {
  useI18n();
  const store = useBerthStore();
  const cap = store.pluginCapability(pluginId);
  const copy = pluginHintCopy(cap.state, cap.name ?? pluginId, feature);
  if (!copy) return null;
  const tab = cap.state === "not_installed" ? "discover" : "installed";
  return (
    <AuthCard
      className={className}
      state={cap.state === "unsupported" ? "unavailable" : "idle"}
      summary={copy.summary}
      primary={copy.actionLabel ? (
        <ActionButton
          size="sm"
          variant="secondary"
          onClick={() => store.navigate({ workspace: "plugins", pluginsTab: tab, pluginId })}
        >
          {copy.actionLabel}
        </ActionButton>
      ) : null}
    />
  );
}
