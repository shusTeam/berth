import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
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
            error={{ kind: "business", message: `界面渲染异常：${this.state.message}` }}
            dismissLabel="重新加载视图"
            onDismiss={() => this.setState({ message: "" })}
          />
        </main>
      );
    }
    return this.props.children;
  }
}

const query = new URLSearchParams(window.location.search);
const view = query.get("view");

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <AppErrorBoundary>
        {view === "tray" ? (
          <WindowThemeSync>
            <TrayPopoverApp />
          </WindowThemeSync>
        ) : view === "activity" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <AgentActivityWindow initialRun={query.get("run") ?? ""} />
            </BerthStoreProvider>
          </WindowThemeSync>
        ) : view === "task-manager" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window task-manager-window">
                <CompactWindowBar
                  title="迷你任务管理器"
                  dockBackTarget={{ workspace: "machine", tab: "resources" }}
                />
                <div className="task-manager-window-body"><TaskManager /></div>
              </main>
            </BerthStoreProvider>
          </WindowThemeSync>
        ) : view === "service-log" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title={`实时日志 · ${query.get("name") ?? ""}`}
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
        ) : view === "host" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <HostWindowApp
                hostId={query.get("id") ?? ""}
                initialTab={query.get("tab")}
                initialTitle={query.get("title")}
              />
            </BerthStoreProvider>
          </WindowThemeSync>
        ) : view === "ssh-terminal" || view === "ssh-workbench" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title={`SSH 工作台 · ${query.get("name") || query.get("host") || ""}`}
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
        ) : view === "ssh-sftp" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title={`双栏 SFTP · ${query.get("name") || query.get("host") || ""}`}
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
        ) : view === "ssh-monitor" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title="远程主机监控墙"
                  dockBackTarget={{ workspace: "hosts", tab: "monitor" }}
                />
                <div className="activity-window-body">
                  <SSHMonitorView detached />
                </div>
              </main>
            </BerthStoreProvider>
          </WindowThemeSync>
        ) : view === "ssh-backup" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title="备份与零停机迁移"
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
        ) : view === "ssh-network" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title="SSH 密钥与端口隧道"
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
        ) : view === "space" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title="空间与安全回收探索"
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
        ) : view === "ports" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title="本机监听端口"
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
        ) : view === "docker" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title="本机 Docker 引擎"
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
        ) : view === "git-diff" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title={`提交对比 · ${query.get("title") || (query.get("hash") ?? "").slice(0, 7)}`}
                  dockBackTarget={{ workspace: "projects", tab: "git" }}
                />
                <div className="activity-window-body">
                  <GitCommitViewer projectDir={query.get("dir") ?? ""} hash={query.get("hash") ?? ""} detached />
                </div>
              </main>
            </BerthStoreProvider>
          </WindowThemeSync>
        ) : view === "project" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <ProjectWindowApp
                projectId={query.get("id") ?? ""}
                initialTab={query.get("tab")}
                initialTitle={query.get("title")}
              />
            </BerthStoreProvider>
          </WindowThemeSync>
        ) : view === "git-workbench" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title={`Git 工作台 · ${query.get("title") || query.get("id") || ""}`}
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
        ) : view === "project-db" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title={`数据库 · ${query.get("title") || query.get("id") || ""}`}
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
        ) : view === "plugin-page" ? (
          <WindowThemeSync>
            <BerthStoreProvider>
              <main className="activity-window">
                <CompactWindowBar
                  title={query.get("title") || `插件 · ${query.get("id") ?? ""}`}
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
        ) : (
          <WindowThemeSync isPrimary>
            <BerthStoreProvider>
              <App />
            </BerthStoreProvider>
          </WindowThemeSync>
        )}
      </AppErrorBoundary>
    </StrictMode>,
  );
}
