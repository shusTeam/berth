import { classifyError, type StructuredUIError } from "../../api/client";
import type { PluginActionMenu } from "../../api/types";
import { usePlugins, type PluginsValue } from "../../state/plugins";
import { type IconName } from "../../ui/buttons";
import { ActionButton } from "../../ui/buttons";

type PluginMenuActionSource = Pick<PluginsValue, "activeMenuActions" | "invokePluginAction">;

/**
 * 全站统一的增强插件动作槽：
 * 传入 menu 挂点（project | git | worktree | git_commit | git_diff | github_repo 等）与上下文参数，
 * 自动渲染用户安装并启用的所有匹配插件动作，支持随时通过本地插件扩展能力而无需发版。
 */
export function PluginActionSlot({
  menu,
  args,
  excludeCategories,
  variant = "ghost",
  onError,
}: {
  menu: PluginActionMenu;
  args: Record<string, string>;
  excludeCategories?: string[];
  variant?: "ghost" | "secondary";
  onError?: (err: StructuredUIError) => void;
}) {
  const pluginsStore = usePlugins();
  const entries = pluginsStore
    .activeMenuActions(menu)
    .filter(({ plugin }) => !excludeCategories?.includes(plugin.category));

  if (entries.length === 0) return null;

  return (
    <>
      {entries.map(({ plugin, action }) => (
        <ActionButton
          key={`${plugin.id}:${action.id}`}
          size="sm"
          variant={variant}
          icon={(action.icon as IconName | undefined) ?? "puzzle"}
          title={`${plugin.name} · ${action.title}`}
          onClick={() =>
            void pluginsStore
              .invokePluginAction(plugin.id, action.id, args)
              .catch((e) => onError?.(classifyError(e as Error)))
          }
        >
          {action.title}
        </ActionButton>
      ))}
    </>
  );
}

/** 将指定 menu 挂点的所有已启用插件动作转换为 AnchoredMenu 菜单项，供右键菜单与「⋯」更多菜单复用。 */
export function buildPluginMenuItems(
  pluginsStore: PluginMenuActionSource,
  menu: PluginActionMenu,
  args: Record<string, string>,
  onError?: (err: StructuredUIError) => void,
  excludeCategories?: string[],
): { label: string; dividerBefore?: boolean; action: () => void }[] {
  const entries = pluginsStore
    .activeMenuActions(menu)
    .filter(({ plugin }) => !excludeCategories?.includes(plugin.category));
  return entries.map(({ plugin, action }, idx) => ({
    label: `${action.title} · ${plugin.name}`,
    dividerBefore: idx === 0,
    action: () =>
      void pluginsStore
        .invokePluginAction(plugin.id, action.id, args)
        .catch((e) => onError?.(classifyError(e as Error))),
  }));
}
