import { useNav } from "../../state/nav";
import { ViewStage } from "../../ui/shell";
import { AgentActivityView } from "./AgentActivityView";
import { HistoryActivityView } from "./HistoryActivityView";
import { RunningActivityView } from "./RunningActivityView";

export function ActivityWorkspace({ detached = false }: { detached?: boolean } = {}) {
  const navStore = useNav();
  return (
    <ViewStage activeKey={navStore.activityTab} className="act-stage">
      {navStore.activityTab === "running" ? <RunningActivityView detached={detached} /> : null}
      {navStore.activityTab === "history" ? <HistoryActivityView detached={detached} /> : null}
      {navStore.activityTab === "agent" ? <AgentActivityView detached={detached} /> : null}
    </ViewStage>
  );
}
