import { useNav } from "../../state/nav";
import { ViewStage } from "../../ui/shell";
import { AgentTargetsView } from "./AgentTargetsView";
import { PathView } from "./PathView";
import { RulesView } from "./RulesView";
import { ToolchainsView } from "./ToolchainsView";

/** 一级菜单「维护 · 开发环境」：工具链 / 环境规则 / PATH 与变量 / Agent。 */
export function EnvWorkspace() {
  const navStore = useNav();
  return (
    <ViewStage activeKey={navStore.envTab} className="ev-stage">
      {navStore.envTab === "toolchains" ? <ToolchainsView /> : null}
      {navStore.envTab === "rules" ? <RulesView /> : null}
      {navStore.envTab === "path" ? <PathView /> : null}
      {navStore.envTab === "agent" ? <AgentTargetsView /> : null}
    </ViewStage>
  );
}
