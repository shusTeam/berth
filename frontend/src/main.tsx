import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/components.css";
import "./styles/ws-overview-machine.css";
import "./styles/ws-projects.css";
import "./styles/ws-hosts.css";
import "./styles/ws-space.css";
import "./styles/ws-env-settings-plugins.css";
import "./styles/ws-activity.css";
import { Component, StrictMode, Suspense, lazy, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { BerthStoreProvider } from "./state/BerthStoreProvider";
import { TrayPopoverApp } from "./TrayPopoverApp";
import { AgentActivityWindow } from "./workspaces/activity/AgentActivityWindow";
import { HostWindowApp } from "./workspaces/hosts/HostWindowApp";
import { ProjectGitPanel } from "./workspaces/projects/git/ProjectGitPanel";
import { ProjectWindowApp } from "./workspaces/projects/window/ProjectWindowApp";
import { MachineWorkspace, TaskManager } from "./workspaces/machine";
import { SSHBackupMigrationView } from "./workspaces/hosts/backup/SSHBackupMigrationView";
import { SSHDualSftpView } from "./workspaces/hosts/sftp/SSHDualSftpView";
import { SSHMonitorView } from "./workspaces/hosts/monitor/SSHMonitorView";
import { SSHVaultKeychainPanel, SSHVaultTunnelsPanel } from "./workspaces/hosts/vault/SSHVaultExtrasPanel";
import { SSHWorkbenchView } from "./workspaces/hosts/workbench/SSHWorkbenchView";
import { SpaceWorkspace } from "./workspaces/space/SpaceWorkspace";
import { UpdaterWindowApp } from "./workspaces/settings/UpdaterWindowApp";
import { GitCommitViewer } from "./workspaces/projects/git/GitCommitViewer";
import { PluginSandboxHost } from "./features/plugins/PluginSandboxHost";
import { ProjectDatabasePanel } from "./workspaces/projects/database/ProjectDatabasePanel";
import { ServiceLogInspector } from "./features/logs/ServiceLogInspector";
import { CompactWindowBar, WindowThemeSync } from "./ui/shell";
import { FeedbackBanner } from "./ui/overlays";
import { useI18n } from "./i18n";

// 关闭 WebView 默认右键菜单（ADR 0048）：输入框、终端与显式放行区除外。
// React 在 #root 上先处理冒泡，组件自己的 onContextMenu（如行右键菜单）照常工作。
document.addEventListener("contextmenu", (event) => {
  const target = event.target;
  if (
    target instanceof Element &&
    target.closest('input, textarea, [contenteditable="true"], .xterm, .allow-native-menu')
  ) {
    return;
  }
  event.preventDefault();
});

function ErrorFallbackBanner({ message, onReload }: { message: string; onReload: () => void }) {
  const { t } = useI18n();
  return (
    <main className="workspace-main">
      <FeedbackBanner
        error={{ kind: "business", message: t("common.win.boundaryError", { message }) }}
        dismissLabel={t("common.win.reloadView")}
        onDismiss={onReload}
      />
    </main>
  );
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { message: string }> {
  state = { message: "" };

  static getDerivedStateFromError(error: Error) {
    return { message: error.message || String(error) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Berth UI ErrorBoundary:", error, info.componentStack);
  }

  render() {
    if (this.state.message) {
      return <ErrorFallbackBanner message={this.state.message} onReload={() => this.setState({ message: "" })} />;
    }
    return this.props.children;
  }
}

const GalleryLazy = import.meta.env.DEV
  ? lazy(() => import("./gallery/Gallery").then((mod) => ({ default: mod.Gallery })))
  : null;

const query = new URLSearchParams(window.location.search);
const view = query.get("view");
const galleryRequested = import.meta.env.DEV && query.has("gallery") && GalleryLazy !== null;

export function MainWindowRouter() {
  const { t } = useI18n();

  if (galleryRequested && GalleryLazy) {
    return (
      <Suspense fallback={<div className="gallery-loading">{t("common.v2.win.loadingGallery")}</div>}>
        <GalleryLazy />
      </Suspense>
    );
  }
  if (view === "updater") {
    return (
      <WindowThemeSync>
        <UpdaterWindowApp />
      </WindowThemeSync>
    );
  }
  if (view === "tray") {
    return (
      <WindowThemeSync>
        <TrayPopoverApp />
      </WindowThemeSync>
    );
  }
  if (view === "activity") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <AgentActivityWindow initialRun={query.get("run") ?? ""} />
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "task-manager") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window task-manager-window">
            <CompactWindowBar
              title={t("common.win.taskManager")}
              dockBackTarget={{ workspace: "machine", tab: "resources" }}
            />
            <div className="task-manager-window-body"><TaskManager /></div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "service-log") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.serviceLog", { name: query.get("name") ?? "" })}
              dockBackTarget={{
                workspace: "projects",
                entity_type: "project",
                entity_id: query.get("project") ?? "",
                tab: "services",
              }}
            />
            <div className="activity-window-body">
              <ServiceLogInspector
                services={[]}
                target={{
                  project_id: query.get("project") ?? "",
                  name: query.get("name") ?? "",
                  container_ref: query.get("container") || undefined,
                  since_start: query.get("since_start") === "true",
                }}
                visible
                detached
                onSelect={() => undefined}
                onClose={() => undefined}
              />
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "host") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <HostWindowApp
            hostId={query.get("id") ?? ""}
            initialTab={query.get("tab")}
            initialTitle={query.get("title")}
          />
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "ssh-terminal" || view === "ssh-workbench") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.sshWorkbench", { name: query.get("name") || query.get("host") || "" })}
              dockBackTarget={{
                workspace: "hosts",
                entity_type: query.get("host") ? "host" : "",
                entity_id: query.get("host") ?? "",
                tab: "workbench",
              }}
            />
            <div className="activity-window-body" data-layout="workbench">
              <SSHWorkbenchView
                initialHostId={query.get("host") ?? ""}
                initialSideTab={query.get("tab") ?? undefined}
                detached
              />
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "ssh-sftp") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.sshSftp", { name: query.get("name") || query.get("host") || "" })}
              dockBackTarget={{
                workspace: "hosts",
                entity_type: query.get("host") ? "host" : "",
                entity_id: query.get("host") ?? "",
                tab: "sftp",
              }}
            />
            <div className="activity-window-body" data-layout="workbench">
              <SSHDualSftpView initialHostId={query.get("host") ?? ""} detached />
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "ssh-monitor") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.sshMonitor")}
              dockBackTarget={{ workspace: "hosts", tab: "monitor" }}
            />
            <div className="activity-window-body">
              <SSHMonitorView detached />
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "ssh-backup") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.sshBackup")}
              dockBackTarget={{
                workspace: "hosts",
                entity_type: query.get("host") ? "host" : "",
                entity_id: query.get("host") ?? "",
                tab: "backup",
              }}
            />
            <div className="activity-window-body">
              <div className="project-window-tab-scroll">
                <SSHBackupMigrationView initialHostId={query.get("host") || undefined} detached />
              </div>
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "ssh-network") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.sshNetwork")}
              dockBackTarget={{
                workspace: "hosts",
                entity_type: query.get("host") ? "host" : "",
                entity_id: query.get("host") ?? "",
                tab: "vault",
              }}
            />
            <div className="activity-window-body">
              <div className="project-window-tab-scroll workspace-stack">
                <SSHVaultKeychainPanel />
                <SSHVaultTunnelsPanel initialHostId={query.get("host") || undefined} />
              </div>
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "space") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.space")}
              dockBackTarget={{
                workspace: "space",
                tab: query.get("tab") === "recycle" ? "recycle" : "volumes",
              }}
            />
            <div className="activity-window-body">
              <div className="project-window-tab-scroll">
                <SpaceWorkspace
                  detached
                  initialTab={query.get("tab") === "recycle" ? "recycle" : "volumes"}
                />
              </div>
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "ports") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.ports")}
              dockBackTarget={{ workspace: "machine", tab: "ports" }}
            />
            <div className="activity-window-body">
              <div className="project-window-tab-scroll">
                <MachineWorkspace standaloneTab="ports" />
              </div>
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "docker") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.docker")}
              dockBackTarget={{ workspace: "machine", tab: "docker" }}
            />
            <div className="activity-window-body">
              <div className="project-window-tab-scroll">
                <MachineWorkspace standaloneTab="docker" />
              </div>
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "git-diff") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.gitDiff", { name: query.get("title") || (query.get("hash") ?? "").slice(0, 7) })}
              dockBackTarget={{ workspace: "projects", tab: "git" }}
            />
            <div className="activity-window-body">
              <GitCommitViewer projectDir={query.get("dir") ?? ""} hash={query.get("hash") ?? ""} detached />
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "project") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <ProjectWindowApp
            projectId={query.get("id") ?? ""}
            initialTab={query.get("tab")}
            initialTitle={query.get("title")}
          />
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "git-workbench") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.gitWorkbench", { name: query.get("title") || query.get("id") || "" })}
              dockBackTarget={{
                workspace: "projects",
                entity_type: query.get("id") ? "project" : "",
                entity_id: query.get("id") ?? "",
                tab: "git",
              }}
            />
            <div className="activity-window-body" data-layout="workbench">
              <ProjectGitPanel
                projectId={query.get("id") || undefined}
                projectName={query.get("title") || undefined}
                path={query.get("dir") ?? ""}
                branch={query.get("branch") || undefined}
                flat
                detached
                onChanged={async () => undefined}
              />
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "project-db") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={t("common.win.projectDb", { name: query.get("title") || query.get("id") || "" })}
              dockBackTarget={{
                workspace: "projects",
                entity_type: query.get("id") ? "project" : "",
                entity_id: query.get("id") ?? "",
                tab: "dbview",
              }}
            />
            <div className="activity-window-body" data-layout="workbench">
              <ProjectDatabasePanel
                projectId={query.get("id") ?? ""}
                projectDir={query.get("dir") ?? ""}
                projectName={query.get("title") || undefined}
                detached
              />
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  if (view === "plugin-page") {
    return (
      <WindowThemeSync>
        <BerthStoreProvider>
          <main className="activity-window">
            <CompactWindowBar
              title={query.get("title") || t("common.win.plugin", { id: query.get("id") ?? "" })}
              dockBackTarget={{
                workspace: "plugins",
                entity_type: query.get("id") ? "tool" : "",
                entity_id: query.get("id") ? `plugin:${query.get("id")}` : "",
                tab: "installed",
                title: query.get("title") || undefined,
              }}
            />
            <div className="activity-window-body">
              <PluginSandboxHost pluginId={query.get("id") ?? ""} detached />
            </div>
          </main>
        </BerthStoreProvider>
      </WindowThemeSync>
    );
  }
  return (
    <WindowThemeSync isPrimary>
      <BerthStoreProvider>
        <App />
      </BerthStoreProvider>
    </WindowThemeSync>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <AppErrorBoundary>
        <MainWindowRouter />
      </AppErrorBoundary>
    </StrictMode>,
  );
}
