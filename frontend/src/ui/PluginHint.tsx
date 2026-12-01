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
      return { summary: `${feature}需要先安装「${pluginName}」插件`, actionLabel: "去安装" };
    case "disabled":
      return { summary: `「${pluginName}」插件已安装但未启用或未就绪，${feature}暂不可用`, actionLabel: "去启用" };
    case "unsupported":
      return { summary: `当前版本的插件目录里没有提供${feature}所需的「${pluginName}」插件` };
    default:
      return null;
  }
}

/** 功能入口缺插件时的统一引导：一行直白文案加“去安装 / 去启用”，跳到插件页并展开对应卡片。就绪时不渲染。 */
export function PluginHint({ pluginId, feature, className }: { pluginId: string; feature: string; className?: string }) {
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
