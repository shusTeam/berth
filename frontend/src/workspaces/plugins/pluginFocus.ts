import { useEffect, useState } from "react";
import { FEEDBACK_MS } from "../../ui/tokens";
import { useNav } from "../../state/nav";

/** PluginHint 跳转后滚动到对应行并短暂高亮；ViewStage 会保活隐藏页签，因此只有当前目标页签消费定位请求。 */
export function usePluginFocusHighlight(expectedTab: "discover" | "installed", targetVisible: boolean) {
  const navStore = useNav();
  const [focusedPluginId, setFocusedPluginId] = useState<string | null>(null);
  useEffect(() => {
    const target = navStore.pluginFocusId;
    if (!target || navStore.pluginsTab !== expectedTab || !targetVisible) return undefined;
    const frame = window.requestAnimationFrame(() => {
      const row = document.getElementById(`plugin-card-${target}`);
      if (!row) return;
      row.scrollIntoView?.({ block: "center", behavior: "smooth" });
      setFocusedPluginId(target);
      navStore.clearPluginFocus();
    });
    const timer = window.setTimeout(() => setFocusedPluginId(null), FEEDBACK_MS.focus);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [expectedTab, targetVisible, navStore.pluginFocusId, navStore.pluginsTab, navStore.clearPluginFocus]);
  return focusedPluginId;
}
