import { useCallback, type ComponentType, type ReactNode } from "react";
import { berthApi, classifyError } from "../../api/client";
import { useFeedback } from "../../state/feedback";
import { useHosts } from "../../state/hosts";
import { useNav } from "../../state/nav";
import type { RightPaneEntityType } from "../../state/types";
import {
  RightWorkbenchPane,
  type RightWorkbenchTarget,
  type useRightWorkbenchController,
} from "../../ui/shell";
import { ActivityRightPane } from "../../workspaces/activity/ActivityRightPane";
import { ProjectImportPane } from "../../workspaces/projects/import/ProjectImportPane";
import { RemoteRepoRightPane } from "../../workspaces/projects/remote/RemoteRepoRightPane";
import { PluginRightPane } from "../../workspaces/plugins/PluginRightPane";
import { ProjectWindowApp } from "../../workspaces/projects/window/ProjectWindowApp";
import type { ProjectWindowTab } from "../../workspaces/projects/window/windowUtils";
import { MachineRightPane } from "../../workspaces/machine";
import { SSHBackupRightPane } from "../../workspaces/hosts/backup/SSHBackupRightPane";
import { HostBatchRecipePane } from "../../workspaces/hosts/library/HostBatchRecipePane";
import { HostInspector } from "../../workspaces/hosts/inspector/HostInspector";
import { HostVaultPane } from "../../workspaces/hosts/vault/HostVaultPane";
import { SpaceRightPane } from "../../workspaces/space/SpaceRightPane";
import { EnvRuleRightPane } from "../../workspaces/env/EnvRuleRightPane";

export interface RightPaneRenderCtx {
  updateTarget: (patch: Partial<RightWorkbenchTarget>) => void;
  closePane: () => void;
}

type RightPaneRenderer = ComponentType<{ target: RightWorkbenchTarget; ctx: RightPaneRenderCtx }>;

function renderBackupPane(mode: "create" | "snaps" | "migrate"): RightPaneRenderer {
  return function BackupRightPane({ target: cur, ctx: _ctx }) {
    const { sshHosts } = useHosts();
    const { focusRightDock } = useNav();
    return (
      <div className="wb-pane-pad">
        <SSHBackupRightPane
          hosts={sshHosts ?? undefined}
          mode={mode}
          policyId={cur.kind === "ssh-backup-snaps" ? cur.entityId : undefined}
          onSelectPolicy={(id) =>
            focusRightDock({
              entityType: "ssh-backup-snaps",
              entityId: id,
              workspace: "hosts",
              forceOpen: true,
            })
          }
        />
      </div>
    );
  };
}

function renderSpacePane(mode: "placement" | "relocate" | "category"): RightPaneRenderer {
  return function SpacePane({ target: cur }) {
    return <SpaceRightPane mode={mode} targetId={cur.entityId} mountFilter={cur.extra?.mount} />;
  };
}

function renderMachinePane(mode: "unreg" | "port" | "container"): RightPaneRenderer {
  return function MachinePane({ target: cur }) {
    return (
      <MachineRightPane mode={mode} targetId={cur.entityId} />
    );
  };
}

function renderActivityPane(mode: "run" | "journal" | "approval"): RightPaneRenderer {
  return function ActivityPane({ target: cur }) {
    return (
      <div className="wb-pane-pad">
        <ActivityRightPane mode={mode} targetId={cur.entityId} />
      </div>
    );
  };
}

function ProjectImportRightPane({ target: cur }: { target: RightWorkbenchTarget; ctx: RightPaneRenderCtx }) {
  const rawMode = cur.extra?.mode;
  const initialMode = rawMode === "clone" || rawMode === "roots" ? rawMode : "scan";
  return (
    <div className="wb-pane-pad">
      <ProjectImportPane
        extra={{ mode: initialMode, ...(cur.extra?.cloneUrl ? { cloneUrl: cur.extra.cloneUrl } : {}) }}
      />
    </div>
  );
}

function HostVaultExtrasRightPane() {
  return (
    <div className="wb-pane-pad">
      <HostVaultPane />
    </div>
  );
}

/**
 * 右栏内容注册表：按 target.kind 分派到各工作区右栏组件。
 * 新增 kind 时在此登记渲染器即可，App 不再写 if 链。
 */
export const RIGHT_PANE_REGISTRY: Partial<Record<RightPaneEntityType, RightPaneRenderer>> = {
  project: ({ target: cur, ctx }) => (
    <div className="wb-pane-pad">
      <ProjectWindowApp
        projectId={cur.entityId}
        initialTab={cur.tab ?? "services"}
        initialTitle={cur.title}
        embedded
        onTabChange={(nextTab: ProjectWindowTab) => ctx.updateTarget({ tab: nextTab })}
      />
    </div>
  ),
  "project-import": ProjectImportRightPane,
  host: ({ target: cur, ctx }) => (
    <div className="wb-pane-pad">
      <HostInspector
        hostId={cur.entityId}
        initialSubTab={cur.tab}
        onTabChange={(tab) => ctx.updateTarget({ tab })}
      />
    </div>
  ),
  "host-vault-extras": HostVaultExtrasRightPane,
  "host-batch": () => (
    <div className="wb-pane-pad">
      <HostBatchRecipePane />
    </div>
  ),
  "ssh-backup-create": renderBackupPane("create"),
  "ssh-backup-snaps": renderBackupPane("snaps"),
  "ssh-migrate": renderBackupPane("migrate"),
  "space-placement": renderSpacePane("placement"),
  "space-relocate": renderSpacePane("relocate"),
  "space-category": renderSpacePane("category"),
  "remote-repo": ({ target: cur }) => (
    <div className="wb-pane-pad">
      <RemoteRepoRightPane fullName={cur.entityId} source={cur.extra?.source === "starred" ? "starred" : "remote"} />
    </div>
  ),
  "machine-unreg": renderMachinePane("unreg"),
  "machine-port": renderMachinePane("port"),
  "machine-container": renderMachinePane("container"),
  "activity-run": renderActivityPane("run"),
  "activity-journal": renderActivityPane("journal"),
  "activity-approval": renderActivityPane("approval"),
  "plugin-ext": ({ target: cur }) => (
    <div className="wb-pane-pad">
      <PluginRightPane kind="ext" pluginId={cur.entityId} />
    </div>
  ),
  "plugin-builtin": ({ target: cur }) => (
    <div className="wb-pane-pad">
      <PluginRightPane kind="builtin" pluginId={cur.entityId} />
    </div>
  ),
  "env-rule": ({ target: cur }) => (
    <div className="wb-pane-pad">
      <EnvRuleRightPane ruleKey={cur.entityId} />
    </div>
  ),
};

export function canPopoutTarget(target: RightWorkbenchTarget | null): boolean {
  if (!target) return false;
  return (
    target.kind === "project" ||
    target.kind === "host" ||
    target.kind === "host-vault-extras" ||
    target.kind === "ssh-backup-create" ||
    target.kind === "ssh-backup-snaps" ||
    target.kind === "ssh-migrate" ||
    target.kind === "space-placement" ||
    target.kind === "space-relocate" ||
    target.kind === "space-category"
  );
}

/**
 * 右栏装配组件：只负责「按 target.kind 查注册表渲染内容 + 弹出独立窗」，
 * 面板开合、宽度、拖拽、全屏与窗口手风琴机制全部在 App / RightWorkbenchPane 内保持原样。
 * displayTarget 是 App 做过可见列表校正后的展示目标，不影响面板开合状态。
 */
export function WorkspaceRightWorkbench({
  workbench,
  displayTarget,
  defaultTarget,
  paneWidthPx,
  minPaneWidthPx,
  maxPaneWidthPx,
  syncPhase,
  accordionClosed,
  onResizePaneWidth,
  onResizePaneStart,
  onResizePaneEnd,
  onResetPaneWidth,
  onClosePane,
}: {
  workbench: ReturnType<typeof useRightWorkbenchController>;
  displayTarget: RightWorkbenchTarget | null;
  defaultTarget: RightWorkbenchTarget | null;
  paneWidthPx: number;
  minPaneWidthPx: number;
  maxPaneWidthPx: number;
  syncPhase: "idle" | "opening" | "closing";
  accordionClosed: boolean;
  onResizePaneWidth: (width: number) => void;
  onResizePaneStart: () => void;
  onResizePaneEnd: () => void;
  onResetPaneWidth: () => void;
  onClosePane: () => void;
}) {
  const { setError } = useFeedback();
  const { activeSSHHostId, spaceTab } = useNav();
  const onErr = useCallback((err: unknown) => setError(classifyError(err as Error)), [setError]);
  const target = displayTarget;

  const handlePopout = useCallback(
    (cur: RightWorkbenchTarget) => {
      const done = () => {
        onClosePane();
      };
      if (cur.kind === "project" && cur.entityId) {
        void berthApi.openProjectWindow(cur.entityId, cur.title, cur.tab ?? "services").then(done).catch(onErr);
        return;
      }
      if (cur.kind === "host" && cur.entityId) {
        const subTab = cur.tab && cur.tab !== "edit" ? cur.tab : "overview";
        void berthApi.openSSHHostWindow(cur.entityId, cur.title, subTab).then(done).catch(onErr);
        return;
      }
      if (cur.kind === "host-vault-extras") {
        void berthApi.openSSHNetworkWindow(activeSSHHostId ?? "").then(done).catch(onErr);
        return;
      }
      if (
        cur.kind === "ssh-backup-create" ||
        cur.kind === "ssh-backup-snaps" ||
        cur.kind === "ssh-migrate"
      ) {
        void berthApi.openSSHBackupWindow(activeSSHHostId ?? "").then(done).catch(onErr);
        return;
      }
      if (
        cur.kind === "space-placement" ||
        cur.kind === "space-relocate" ||
        cur.kind === "space-category"
      ) {
        void berthApi.openSpaceWindow(spaceTab).then(done).catch(onErr);
      }
    },
    [onClosePane, onErr, activeSSHHostId, spaceTab],
  );

  const renderContent = (cur: RightWorkbenchTarget): ReactNode => {
    const Renderer = RIGHT_PANE_REGISTRY[cur.kind];
    if (!Renderer) return null;
    return (
      <Renderer
        target={cur}
        ctx={{
          updateTarget: workbench.updateTarget,
          closePane: onClosePane,
        }}
      />
    );
  };

  return (
    <RightWorkbenchPane
      mode={workbench.mode}
      target={target}
      fullscreen={workbench.fullscreen}
      widthPx={paneWidthPx}
      minWidthPx={minPaneWidthPx}
      maxWidthPx={maxPaneWidthPx}
      syncPhase={syncPhase}
      accordionClosed={accordionClosed}
      onPopout={canPopoutTarget(target) ? handlePopout : undefined}
      onToggleFullscreen={() => workbench.toggleFullscreen(defaultTarget)}
      onClosePane={onClosePane}
      onResizeWidth={onResizePaneWidth}
      onResizeStart={onResizePaneStart}
      onResizeEnd={onResizePaneEnd}
      onResetWidth={onResetPaneWidth}
    >
      {target ? renderContent(target) : null}
    </RightWorkbenchPane>
  );
}
