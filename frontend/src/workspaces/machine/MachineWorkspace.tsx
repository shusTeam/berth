import { useEffect } from "react";
import { useMachine } from "../../state/machine";
import { useNav } from "../../state/nav";
import type { MachineSubTab } from "../../state/types";
import { ViewStage } from "../../ui/shell";
import { SkeletonPanel } from "../../ui/overlays";
import { ResourcesView } from "./resources/ResourcesView";
import { GateView } from "./gate/GateView";
import { PortsView } from "./ports/PortsView";
import { DockerView } from "./docker/DockerView";
import { useMachineProcessActions } from "./useMachineProcessActions";

/** 「设备 · 本机」工作区壳：四个子视图各自读取同一守护进程快照，右栏目标由列表页登记可见实体。 */
export function MachineWorkspace({ standaloneTab }: { standaloneTab?: MachineSubTab } = {}) {
  const navStore = useNav();
  const machineStore = useMachine();
  const processActions = useMachineProcessActions();
  const activeMachineTab = standaloneTab ?? navStore.machineTab;

  useEffect(() => {
    if (!standaloneTab) return;
    void machineStore.refreshMachine(true);
  }, [standaloneTab, machineStore]);

  if (!machineStore.runtime && !machineStore.monitor) {
    return <SkeletonPanel rows={4} error={machineStore.runtimeReadError} onRetry={() => void machineStore.refreshRuntime(true)} />;
  }

  return (
    <div className="mc-machine-root">
      <ViewStage activeKey={activeMachineTab} className="mc-machine-stage">
        {activeMachineTab === "resources" ? <ResourcesView /> : null}
        {activeMachineTab === "gate" ? <GateView actions={processActions} /> : null}
        {activeMachineTab === "ports" ? <PortsView actions={processActions} /> : null}
        {activeMachineTab === "docker" ? <DockerView actions={processActions} /> : null}
      </ViewStage>
      {processActions.dialogs}
    </div>
  );
}
