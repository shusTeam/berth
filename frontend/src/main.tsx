import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { t, useI18n } from "./i18n";
import { BerthStoreProvider } from "./state/BerthStore";
import { TrayPopoverApp } from "./TrayPopoverApp";
import { AgentActivityWindow } from "./workspaces/AgentActivity";
import { HostWindowApp } from "./workspaces/HostWindowApp";
import { ProjectGitPanel } from "./workspaces/ProjectGitPanel";
import { ProjectWindowApp } from "./workspaces/ProjectWindowApp";
import { MachineWorkspace } from "./workspaces/RuntimeWorkspace";
import { SSHBackupMigrationView } from "./workspaces/SSHBackupMigrationView";
import { SSHDualSftpView } from "./workspaces/SSHDualSftpView";
import { SSHMonitorView } from "./workspaces/SSHMonitorView";
import { SSHVaultKeychainPanel, SSHVaultTunnelsPanel } from "./workspaces/SSHVaultExtrasPanel";
import { SSHWorkbenchView } from "./workspaces/SSHWorkbenchView";
import { SpaceWorkspace } from "./workspaces/StorageWorkspace";
import { TaskManager } from "./workspaces/TaskManager";
import { UpdaterWindowApp } from "./workspaces/UpdaterWindowApp";
import { GitCommitViewer } from "./ui/GitCommitViewer";
import { PluginSandboxHost } from "./ui/PluginSandboxHost";
import { ProjectDatabasePanel } from "./ui/ProjectDatabasePanel";
import { ServiceLogInspector } from "./ui/ServiceLogInspector";
import { CompactWindowBar, FeedbackBanner } from "./ui/primitives";
import { WindowThemeSync } from "./ui/WindowThemeSync";
import "./styles/tokens.css";
import "./styles/app.css";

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
      return (
        <main className="workspace-main">
          <FeedbackBanner
            error={{ kind: "business", message: t("common.win.boundaryError", { message: this.state.message }) }}
            dismissLabel={t("common.win.reloadView")}
            onDismiss={() => this.setState({ message: "" })}
          />
        </main>
      );
    }
    return this.props.children;
  }
}

export function MainWindowRouter({ query }: { query: URLSearchParams }) {
  const { t: translate } = useI18n();
  const view = query.get("view");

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
              title={translate("common.win.taskManager")}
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
              title={translate("common.win.serviceLog", { name: query.get("name") ?? "" })}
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
              title={translate("common.win.sshWorkbench", { name: query.get("name") || query.get("host") || "" })}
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
              title={translate("common.win.sshSftp", { name: query.get("name") || query.get("host") || "" })}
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
              title={translate("common.win.sshMonitor")}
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
              title={translate("common.win.sshBackup")}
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
              title={translate("common.win.sshNetwork")}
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
              title={translate("common.win.space")}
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
              title={translate("common.win.ports")}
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
              title={translate("common.win.docker")}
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
              title={translate("common.win.gitDiff", { name: query.get("title") || (query.get("hash") ?? "").slice(0, 7) })}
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
              title={translate("common.win.gitWorkbench", { name: query.get("title") || query.get("id") || "" })}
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
              title={translate("common.win.projectDb", { name: query.get("title") || query.get("id") || "" })}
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
              title={query.get("title") || translate("common.win.plugin", { id: query.get("id") ?? "" })}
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

const query = new URLSearchParams(window.location.search);
const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <AppErrorBoundary>
        <MainWindowRouter query={query} />
      </AppErrorBoundary>
    </StrictMode>,
  );
}
