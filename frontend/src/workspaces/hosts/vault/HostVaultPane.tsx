import { SSHVaultKeychainPanel, SSHVaultTunnelsPanel } from "./SSHVaultExtrasPanel";

/** 密钥链与常驻隧道合并后的唯一右栏面板入口，避免旧 SSHWorkspace 二次包装造成的重复实现。 */
export function HostVaultPane() {
  return (
    <div className="workspace-stack">
      <SSHVaultKeychainPanel />
      <SSHVaultTunnelsPanel />
    </div>
  );
}
