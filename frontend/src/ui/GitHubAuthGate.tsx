import { berthApi, type StructuredUIError } from "../api/client";
import type { GitHubDeviceAuth as GitHubAuthState } from "../api/types";
import { CopyPill } from "./CopyPill";
import { GitHubDeviceAuth } from "./GitHubDeviceAuth";
import { ActionButton, FeedbackBanner, SurfacePanel } from "./primitives";

/** 工具栏右侧已登录的 gh 账号轻量指示胶囊，点击跳转到账号设置。 */
export function GitHubAccountPill({
  auth,
  onOpenSettings,
}: {
  auth: GitHubAuthState | null;
  onOpenSettings: () => void;
}) {
  if (!auth || auth.state !== "authorized" || !auth.username) return null;
  return (
    <button
      type="button"
      className="gh-account-pill ctrl-focus"
      title={`当前 GitHub CLI 账号 @${auth.username}，点击前往账号设置`}
      onClick={onOpenSettings}
    >
      <span className="status-dot" data-tone="ok" aria-hidden="true" />
      <span>@{auth.username}</span>
    </button>
  );
}

/**
 * 统一的 GitHub CLI (gh) 授权与连接状态门控组件：
 * 区分未安装 gh、未登录/授权过期、网络不可达三种状态，避免把未授权误显示为“暂无仓库”。
 */
export function GitHubAuthGate({
  auth,
  readError,
  hasCachedData,
  featureLabel,
  onRetry,
  onDismissError,
  onStartAuth,
  onCancelAuth,
  onAuthorized,
  onOpenSettings,
}: {
  auth: GitHubAuthState | null;
  readError: StructuredUIError | null;
  hasCachedData: boolean;
  featureLabel: string;
  onRetry: () => void;
  onDismissError: () => void;
  onStartAuth: () => Promise<unknown>;
  onCancelAuth: () => Promise<unknown>;
  onAuthorized: () => void;
  onOpenSettings: () => void;
}) {
  const errCode = readError?.code;
  const isMissing = errCode === "gh_missing" || auth?.state === "missing";
  const isUnauth =
    errCode === "gh_unauthenticated" ||
    auth?.state === "signed_out" ||
    auth?.state === "expired";

  const errorBanner = readError ? (
    <FeedbackBanner
      error={{
        ...readError,
        message: `读取失败（${readError.message}），${
          hasCachedData ? "下面是上次的结果" : "暂无上次的结果可显示"
        }`,
      }}
      onDismiss={onDismissError}
    />
  ) : null;

  if (isMissing) {
    return (
      <div className="workspace-stack">
        {errorBanner}
        <SurfacePanel title="需要安装 GitHub CLI (gh)">
          <div className="workspace-stack">
            <span className="collection-note">
              {featureLabel}通过本机 GitHub CLI (<code>gh</code>) 安全读取，无需在 Berth 中明文保存密码或令牌。请先安装 <code>gh</code> 后重新检测。
            </span>
            <div className="toolbar-row">
              <CopyPill label="winget install GitHub.cli" value="winget install --id GitHub.cli -e" />
              <ActionButton
                size="sm"
                variant="secondary"
                icon="external"
                onClick={() => void berthApi.openExternalURL("https://cli.github.com/")}
              >
                打开 gh 官网
              </ActionButton>
              <ActionButton size="sm" variant="primary" icon="refresh" onClick={onRetry}>
                重新检测
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      </div>
    );
  }

  if (isUnauth) {
    const expired = auth?.state === "expired";
    return (
      <div className="workspace-stack">
        {errorBanner}
        <GitHubDeviceAuth
          purpose="login"
          session={auth?.device_flow}
          idleText={
            expired
              ? `GitHub CLI (gh) 授权已过期，重新完成设备码登录后即可读取${featureLabel}`
              : `GitHub CLI (gh) 尚未登录，完成一次设备码授权即可读取${featureLabel}`
          }
          startLabel="获取授权码"
          onStart={onStartAuth}
          onCancel={onCancelAuth}
          onAuthorized={onAuthorized}
        />
        <div className="toolbar-row">
          <ActionButton size="sm" variant="ghost" onClick={onOpenSettings}>
            前往账号设置
          </ActionButton>
          <ActionButton size="sm" variant="ghost" icon="refresh" onClick={onRetry}>
            重试
          </ActionButton>
        </div>
      </div>
    );
  }

  if (readError) {
    return (
      <div className="workspace-stack">
        {errorBanner}
        <div className="toolbar-row">
          <ActionButton size="sm" variant="secondary" icon="refresh" onClick={onRetry}>
            重试读取
          </ActionButton>
          <ActionButton size="sm" variant="ghost" onClick={onOpenSettings}>
            检查账号授权
          </ActionButton>
        </div>
      </div>
    );
  }

  return null;
}

/** 判断当前是否因 gh 未安装或未登录而阻塞列表显示（无缓存数据时隐藏空态表格）。 */
export function isGitHubAuthBlocked(auth: GitHubAuthState | null, readError: StructuredUIError | null): boolean {
  const errCode = readError?.code;
  return (
    errCode === "gh_missing" ||
    errCode === "gh_unauthenticated" ||
    auth?.state === "missing" ||
    auth?.state === "signed_out" ||
    auth?.state === "expired"
  );
}
