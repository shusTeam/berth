import { useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type { SSHHardeningResult, SSHHostProbe, SSHHostView } from "../api/types";
import { useBerthStore } from "../state/BerthStore";
import { Checkbox, SettingRow, TextField } from "../ui/controls";
import { MorphIcon } from "../ui/MorphIcon";
import { ActionButton, FeedbackBanner, StatusBadge, TagPill } from "../ui/primitives";
import { describeHostSecurity } from "./sshFormatting";

export interface SSHHardeningPanelProps {
  host: SSHHostView;
  probe?: SSHHostProbe;
  compact?: boolean;
  onUpdated?: () => void;
}

export function SSHHardeningPanel({ host, probe, compact = false, onUpdated }: SSHHardeningPanelProps) {
  const store = useBerthStore();
  const sec = describeHostSecurity(host, probe);

  const [expanded, setExpanded] = useState(!compact || sec.pendingPort > 0);
  const [disablePassword, setDisablePassword] = useState(true);
  const [changePort, setChangePort] = useState(sec.pendingPort > 0);
  const [portInput, setPortInput] = useState<string>(sec.pendingPort > 0 ? String(sec.pendingPort) : "");
  const [sudoPassword, setSudoPassword] = useState("");
  const [sudoSaved, setSudoSaved] = useState(false);
  const [busy, setBusy] = useState<"suggest" | "apply" | "finalize" | "revert" | "sudo" | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [result, setResult] = useState<SSHHardeningResult | null>(null);

  useEffect(() => {
    if (sec.pendingPort > 0) {
      setChangePort(true);
      setPortInput(String(sec.pendingPort));
      setExpanded(true);
    }
  }, [sec.pendingPort]);

  const suggestPort = async () => {
    setBusy("suggest");
    setLocalError(null);
    try {
      const p = await berthApi.suggestSSHHighPort(host.id);
      setChangePort(true);
      setPortInput(String(p));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusy(null);
    }
  };

  const handleSaveSudo = async () => {
    setBusy("sudo");
    setLocalError(null);
    try {
      await berthApi.saveSSHSudoPassword(host.id, sudoPassword, true);
      setSudoPassword("");
      setSudoSaved(true);
      store.showToast("已将 sudo 口令安全存入系统钥匙串");
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusy(null);
    }
  };

  const handleApply = async () => {
    setLocalError(null);
    let targetPort = 0;
    if (changePort) {
      const parsed = Number.parseInt(portInput.trim(), 10);
      if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) {
        setLocalError({ kind: "business", message: "请输入 1024–65535 之间的高位端口号，或点击「随机可用端口」" });
        return;
      }
      targetPort = parsed;
    }
    if (!disablePassword && targetPort <= 0) {
      setLocalError({ kind: "business", message: "请至少勾选「关闭密码登录」或「迁移至高位端口」中的一项" });
      return;
    }
    setBusy("apply");
    try {
      if (host.user !== "root" && sudoPassword.trim()) {
        await berthApi.saveSSHSudoPassword(host.id, sudoPassword.trim(), true);
        setSudoPassword("");
        setSudoSaved(true);
      }
      const res = await berthApi.applySSHHardening(
        {
          host_id: host.id,
          disable_password: disablePassword,
          new_port: targetPort > 0 ? targetPort : undefined,
        },
        true,
      );
      setResult(res);
      await store.refreshSSH();
      onUpdated?.();
      if (res.stage === "completed") {
        store.showToast(res.summary);
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusy(null);
    }
  };

  const handleFinalize = async () => {
    setBusy("finalize");
    setLocalError(null);
    try {
      const pending = result?.pending_port || sec.pendingPort || Number.parseInt(portInput.trim(), 10) || 0;
      const res = await berthApi.finalizeSSHHardening(host.id, pending, disablePassword, true);
      setResult(res);
      await store.refreshSSH();
      onUpdated?.();
      if (res.stage === "completed") {
        store.showToast(res.summary);
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusy(null);
    }
  };

  const handleRevert = async () => {
    setBusy("revert");
    setLocalError(null);
    try {
      const res = await berthApi.revertSSHHardening(host.id, true);
      setResult(res);
      await store.refreshSSH();
      onUpdated?.();
      store.showToast(res.summary, "info");
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusy(null);
    }
  };

  const waitingPort = result?.stage === "waiting_firewall" ? (result.pending_port ?? sec.pendingPort) : sec.pendingPort;
  const stageDone = result?.stage === "completed" || !sec.needsHardening;

  return (
    <div className="ssh-harden-card" data-stage={stageDone ? "completed" : undefined}>
      <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
        <div className="toolbar-row" style={{ minWidth: 0 }}>
          <MorphIcon name="shield" />
          <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {result?.summary || sec.headline}
          </strong>
          <TagPill tone={stageDone ? "teal" : "neutral"} label={sec.badgeLabel} />
        </div>
        <div className="toolbar-row">
          {compact ? (
            <ActionButton size="sm" variant="ghost" onClick={() => setExpanded((v) => !v)}>
              {expanded ? "收起向导" : "一键安全加固"}
            </ActionButton>
          ) : null}
        </div>
      </div>

      <span className="collection-note">{result?.firewall_hint || sec.detail}</span>

      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {expanded ? (
        <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
          {waitingPort > 0 ? (
            <div className="panel-inset" style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
              <div className="toolbar-row">
                <StatusBadge tone="info" label={`双端口并存中 · :${host.port} + :${waitingPort}`} />
                <span className="collection-note">
                  请在云厂商控制台（如腾讯云安全组 / 轻量应用服务器防火墙 / 阿里云安全组）添加放行规则：协议 <code>TCP</code>、端口 <code>{waitingPort}</code>。原端口 <code>{host.port}</code> 仍在线，不会失联。
                </span>
              </div>
              <div className="toolbar-row">
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busy === "finalize"}
                  disabled={busy !== null}
                  onClick={() => void handleFinalize()}
                >
                  已放行安全组 · 拨测并完成切换
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="secondary"
                  busy={busy === "revert"}
                  disabled={busy !== null}
                  onClick={() => void handleRevert()}
                >
                  一键还原远端配置
                </ActionButton>
              </div>
            </div>
          ) : (
            <>
              <SettingRow
                title="关闭密码登录（仅允许密钥认证）"
                hint={
                  host.auth_mode === "password"
                    ? "免改云安全组立即生效：自动生成并部署 Ed25519 托管密钥，独立新连接验通后再写入 00-berth-hardening.conf 禁用密码登录"
                    : "免改云安全组立即生效：先验通当前密钥，再覆盖 50-cloud-init.conf 关闭 PasswordAuthentication，彻底阻断字典暴破"
                }
              >
                <Checkbox
                  checked={disablePassword}
                  onChange={setDisablePassword}
                  label="关闭密码登录仅允许密钥认证"
                />
              </SettingRow>

              <SettingRow
                title="同时迁移 SSH 至高位端口（可选）"
                hint="云服务器需同步在控制台安全组放行新端口；Berth 采用双端口并存过渡，本机实连新端口通过后才关闭原 22 端口，兼容 Ubuntu ssh.socket"
              >
                <div className="toolbar-row">
                  <Checkbox
                    checked={changePort}
                    onChange={(next) => {
                      setChangePort(next);
                      if (next && !portInput) void suggestPort();
                    }}
                    label="迁移 SSH 至高位端口"
                  />
                  {changePort ? (
                    <>
                      <TextField
                        type="number"
                        aria-label="目标高位 SSH 端口"
                        placeholder="如 51822"
                        style={{ width: "var(--col-status)" }}
                        value={portInput}
                        onChange={(e) => setPortInput(e.target.value)}
                      />
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        busy={busy === "suggest"}
                        disabled={busy !== null}
                        onClick={() => void suggestPort()}
                      >
                        随机可用端口
                      </ActionButton>
                    </>
                  ) : null}
                </div>
              </SettingRow>

              {host.user !== "root" ? (
                <SettingRow
                  title={`非 root 账号 (${host.user}) sudo 口令`}
                  hint={sudoSaved ? "已存入系统钥匙串，修改 sshd 时经 stdin 免交互注入" : "如远端 sudo 需要口令，可存入系统钥匙串供加固与运维使用（留空表示免密 sudo）"}
                >
                  <div className="toolbar-row">
                    <TextField
                      type="password"
                      aria-label="远端 sudo 口令"
                      placeholder="可选 sudo 密码"
                      value={sudoPassword}
                      onChange={(e) => setSudoPassword(e.target.value)}
                    />
                    {sudoPassword ? (
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        busy={busy === "sudo"}
                        disabled={busy !== null}
                        onClick={() => void handleSaveSudo()}
                      >
                        存入钥匙串
                      </ActionButton>
                    ) : null}
                  </div>
                </SettingRow>
              ) : null}

              <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                <span className="collection-note">
                  执行前自动备份 <code>/etc/ssh/sshd_config.berth-bak</code> 并运行 <code>sshd -t</code> 语法校验，失败自动回滚。
                </span>
                <div className="toolbar-row">
                  {result?.stage === "completed" ? (
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      busy={busy === "revert"}
                      disabled={busy !== null}
                      onClick={() => void handleRevert()}
                    >
                      还原原配置
                    </ActionButton>
                  ) : null}
                  <ActionButton
                    size="sm"
                    variant="primary"
                    busy={busy === "apply"}
                    disabled={busy !== null}
                    onClick={() => void handleApply()}
                  >
                    开始防锁死加固
                  </ActionButton>
                </div>
              </div>
            </>
          )}

          {result?.steps && result.steps.length > 0 ? (
            <div className="panel-inset" style={{ fontSize: "var(--font-body)" }}>
              {result.steps.map((step, idx) => (
                <div key={idx} className="toolbar-row" style={{ color: "var(--color-muted)" }}>
                  <MorphIcon name="check" size={13} />
                  <span>{step}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
