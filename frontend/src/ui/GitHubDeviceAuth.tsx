import { useEffect, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type { DeviceFlowPurpose, DeviceFlowSession } from "../api/types";
import { AuthCard } from "./AuthCard";
import { ActionButton } from "./primitives";
import { VerifyCode } from "./VerifyCode";

export interface GitHubDeviceAuthProps {
  /** 授权用途：login 登录账号，delete_scope 追加删除远端仓库权限。 */
  purpose: DeviceFlowPurpose;
  /** 来自 store.githubAuth.device_flow，只处理 purpose 一致的会话。 */
  session?: DeviceFlowSession | null;
  /** 未开始时的一句结论。 */
  idleText: string;
  startLabel: string;
  /** 通常是 store.startGitHubDeviceAuth(purpose)，失败时抛出。 */
  onStart: () => Promise<unknown>;
  /** 通常是 store.cancelGitHubDeviceAuth。 */
  onCancel: () => Promise<unknown>;
  /** 会话从等待中变为已授权时回调一次。 */
  onAuthorized?: () => void;
}

function remainingText(expiresAt: string | undefined, now: number): string | null {
  if (!expiresAt) return null;
  const left = Date.parse(expiresAt) - now;
  if (Number.isNaN(left)) return null;
  if (left <= 0) return "验证码即将失效";
  return `验证码约剩 ${Math.ceil(left / 60000)} 分钟有效`;
}

/**
 * GitHub 设备码授权的唯一界面：未开始、等待中、失败或过期三种状态。
 * 验证码由公共件 VerifyCode 展示并在出现时自动复制（复制逻辑见 useCopy），复制失败在码块下方提示。
 * 成功提示统一由 BerthStore 的 auth:changed 订阅弹一次，本组件不重复提示。
 */
export function GitHubDeviceAuth({
  purpose,
  session,
  idleText,
  startLabel,
  onStart,
  onCancel,
  onAuthorized,
}: GitHubDeviceAuthProps) {
  const active = session && session.purpose === purpose ? session : null;
  const waiting = Boolean(active && active.active && active.status === "waiting");
  const code = waiting ? active?.user_code : undefined;
  const failed = active?.status === "failed" || active?.status === "expired";

  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const sawWaiting = useRef(false);

  // 等待期间每 15 秒刷新一次剩余有效期，结束后停止。
  useEffect(() => {
    if (!waiting) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, [waiting]);

  // 等待中 -> 已授权，只回调一次。
  useEffect(() => {
    if (waiting) {
      sawWaiting.current = true;
      return;
    }
    if (sawWaiting.current && active?.status === "authorized") {
      sawWaiting.current = false;
      onAuthorized?.();
    } else if (active && active.status !== "waiting") {
      sawWaiting.current = false;
    }
  }, [waiting, active, onAuthorized]);

  const start = () => {
    setLocalError(null);
    setBusy(true);
    void onStart()
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusy(false));
  };

  const cancel = () => {
    setLocalError(null);
    void onCancel().catch((e) => setLocalError(classifyError(e as Error)));
  };

  const dismiss = () => setLocalError(null);
  const cancelButton = <ActionButton size="sm" variant="ghost" onClick={cancel}>取消</ActionButton>;

  if (waiting) {
    const uri = active?.verification_uri;
    return (
      <AuthCard
        state="pending"
        summary={code ? "等待在浏览器完成授权" : "正在获取验证码"}
        detail={code ? remainingText(active?.expires_at, now) ?? undefined : undefined}
        error={localError}
        onDismissError={dismiss}
        secondary={cancelButton}
        primary={code && uri ? (
          <ActionButton
            size="sm"
            variant="secondary"
            icon="external"
            title={`在浏览器打开 ${uri}`}
            onClick={() => void berthApi.openExternalURL(uri).catch((e) => setLocalError(classifyError(e as Error)))}
          >
            {uri}
          </ActionButton>
        ) : null}
      >
        {code ? <><span>在浏览器中输入以下代码</span><VerifyCode value={code} size="display" label="验证码" autoCopy /></> : null}
      </AuthCard>
    );
  }

  if (failed && active) {
    const expired = active.status === "expired";
    return (
      <AuthCard
        state={expired ? "expired" : "failed"}
        summary={active.error || (expired ? "验证码已过期，请重新获取验证码" : "授权未完成，请重新获取验证码")}
        error={localError}
        onDismissError={dismiss}
        secondary={cancelButton}
        primary={<ActionButton size="sm" variant="primary" icon="refresh" busy={busy} onClick={start}>重新获取验证码</ActionButton>}
      />
    );
  }

  return (
    <AuthCard
      summary={idleText}
      error={localError}
      onDismissError={dismiss}
      primary={<ActionButton size="sm" variant="primary" busy={busy} onClick={start}>{startLabel}</ActionButton>}
    />
  );
}
