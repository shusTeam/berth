import { useNav } from "../../state/nav";
import { SSHBackupMigrationView } from "./backup/SSHBackupMigrationView";
import { HostBatchRecipePane } from "./library/HostBatchRecipePane";
import { HostLibraryView } from "./library/HostLibraryView";
import { SSHMonitorView } from "./monitor/SSHMonitorView";
import { HostVaultPane } from "./vault/HostVaultPane";
import { SSHWorkbenchView } from "./workbench/SSHWorkbenchView";

/** 远程主机工作区：顶栏 3 主页签（主机库 / 实时 / 会话）+「更多 ▾」（备份迁移 / 凭据指纹 / 批量配方）。 */
export function HostsWorkspace({ workbenchKeepAlive = false }: { workbenchKeepAlive?: boolean } = {}) {
  const navStore = useNav();
  if (navStore.hostsTab === "sessions") return workbenchKeepAlive ? null : <SSHWorkbenchView />;
  if (navStore.hostsTab === "live") return <SSHMonitorView />;
  if (navStore.hostsTab === "backup") return <SSHBackupMigrationView />;
  if (navStore.hostsTab === "vault") {
    return (
      <div className="hs-view-fill inner-scroll">
        <HostVaultPane />
      </div>
    );
  }
  if (navStore.hostsTab === "batch") {
    return (
      <div className="hs-view-fill inner-scroll">
        <HostBatchRecipePane />
      </div>
    );
  }
  return <HostLibraryView />;
}
