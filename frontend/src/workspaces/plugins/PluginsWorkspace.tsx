import { useNav } from "../../state/nav";
import { ViewStage } from "../../ui/shell";
import { DiscoverPluginsView } from "./DiscoverPluginsView";
import { InstalledPluginsView } from "./InstalledPluginsView";
import { OpenersView } from "./OpenersView";

/** 一级菜单「扩展 · 插件」：发现 / 已安装 / 打开方式。 */
export function PluginsWorkspace() {
  const navStore = useNav();
  return (
    <ViewStage activeKey={navStore.pluginsTab} className="plg-stage">
      {navStore.pluginsTab === "discover" ? <DiscoverPluginsView /> : null}
      {navStore.pluginsTab === "installed" ? <InstalledPluginsView /> : null}
      {navStore.pluginsTab === "openers" ? <OpenersView /> : null}
    </ViewStage>
  );
}
