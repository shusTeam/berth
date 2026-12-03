import { berthApi, type StructuredUIError } from "../api/client";
import type { GitHubDeviceAuth as GitHubAuthState } from "../api/types";
import { useI18n } from "../i18n";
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
  const { t } = useI18n();
  if (!auth || auth.state !== "authorized" || !auth.username) return null;
  return (
    <button
      type="button"
      className="gh-account-pill ctrl-focus"
      title={t("common.ghGate.accountTitle", { username: auth.username })}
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
  const { t } = useI18n();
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
        message: hasCachedData
          ? t("common.ghGate.readFailedCached", { message: readError.message })
          : t("common.ghGate.readFailedEmpty", { message: readError.message }),
      }}
      onDismiss={onDismissError}
    />
  ) : null;

  if (isMissing) {
    return (
      <div className="workspace-stack">
        {errorBanner}
        <SurfacePanel title={t("common.ghGate.installTitle")}>
          <div className="workspace-stack">
            <span className="collection-note">
              {t("common.ghGate.installPrefix", { feature: featureLabel })}
              <code>gh</code>
              {t("common.ghGate.installMid")}
              <code>gh</code>
              {t("common.ghGate.installSuffix")}
            </span>
            <div className="toolbar-row">
              <CopyPill label="winget install GitHub.cli" value="winget install --id GitHub.cli -e" />
              <ActionButton
                size="sm"
                variant="secondary"
                icon="external"
                onClick={() => void berthApi.openExternalURL("https://cli.github.com/")}
              >
                {t("common.ghGate.openWebsite")}
              </ActionButton>
              <ActionButton size="sm" variant="primary" icon="refresh" onClick={onRetry}>
                {t("common.ghGate.recheck")}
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
              ? t("common.ghGate.expiredIdle", { feature: featureLabel })
              : t("common.ghGate.signedOutIdle", { feature: featureLabel })
          }
          startLabel={t("common.ghGate.getCode")}
          onStart={onStartAuth}
          onCancel={onCancelAuth}
          onAuthorized={onAuthorized}
        />
        <div className="toolbar-row">
          <ActionButton size="sm" variant="ghost" onClick={onOpenSettings}>
            {t("common.ghGate.openSettings")}
          </ActionButton>
          <ActionButton size="sm" variant="ghost" icon="refresh" onClick={onRetry}>
            {t("common.retry")}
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
            {t("common.ghGate.retryRead")}
          </ActionButton>
          <ActionButton size="sm" variant="ghost" onClick={onOpenSettings}>
            {t("common.ghGate.checkAuth")}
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
