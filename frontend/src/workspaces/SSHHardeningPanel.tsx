import { useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type { SSHHardeningResult, SSHHostProbe, SSHHostView } from "../api/types";
import { useI18n } from "../i18n";
import { useBerthStore } from "../state/BerthStore";
import { Checkbox, SettingRow, TextField } from "../ui/controls";
import { MorphIcon } from "../ui/MorphIcon";
import { ActionButton, FeedbackBanner, StatusBadge, TagPill } from "../ui/primitives";
import { describeHostSecurity, splitInlineCode } from "./sshFormatting";

export interface SSHHardeningPanelProps {
  host: SSHHostView;
  probe?: SSHHostProbe;
  compact?: boolean;
  onUpdated?: () => void;
}

export function SSHHardeningPanel({ host, probe, compact = false, onUpdated }: SSHHardeningPanelProps) {
  const { t } = useI18n();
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
      store.showToast(t("ssh.harden.sudoSavedToast"));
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
        setLocalError({ kind: "business", message: t("ssh.harden.errPortRange") });
        return;
      }
      targetPort = parsed;
    }
    if (!disablePassword && targetPort <= 0) {
      setLocalError({ kind: "business", message: t("ssh.harden.errNeedOption") });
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
              {expanded ? t("ssh.harden.collapseWizard") : t("ssh.harden.expandWizard")}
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
                <StatusBadge
                  tone="info"
                  label={t("ssh.harden.dualPortBadge", { oldPort: host.port, newPort: waitingPort })}
                />
                <span className="collection-note">
                  {splitInlineCode(t("ssh.harden.dualPortHint", { port: waitingPort, oldPort: host.port })).map(
                    (seg, idx) => (seg.code ? <code key={idx}>{seg.text}</code> : seg.text),
                  )}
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
                  {t("ssh.harden.finalizeBtn")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="secondary"
                  busy={busy === "revert"}
                  disabled={busy !== null}
                  onClick={() => void handleRevert()}
                >
                  {t("ssh.harden.revertRemoteBtn")}
                </ActionButton>
              </div>
            </div>
          ) : (
            <>
              <SettingRow
                title={t("ssh.harden.disablePwdTitle")}
                hint={
                  host.auth_mode === "password"
                    ? t("ssh.harden.disablePwdHintPwd")
                    : t("ssh.harden.disablePwdHintKey")
                }
              >
                <Checkbox
                  checked={disablePassword}
                  onChange={setDisablePassword}
                  label={t("ssh.harden.disablePwdLabel")}
                />
              </SettingRow>

              <SettingRow
                title={t("ssh.harden.changePortTitle")}
                hint={t("ssh.harden.changePortHint")}
              >
                <div className="toolbar-row">
                  <Checkbox
                    checked={changePort}
                    onChange={(next) => {
                      setChangePort(next);
                      if (next && !portInput) void suggestPort();
                    }}
                    label={t("ssh.harden.changePortLabel")}
                  />
                  {changePort ? (
                    <>
                      <TextField
                        type="number"
                        aria-label={t("ssh.harden.portAria")}
                        placeholder={t("ssh.harden.portPlaceholder")}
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
                        {t("ssh.harden.suggestPortBtn")}
                      </ActionButton>
                    </>
                  ) : null}
                </div>
              </SettingRow>

              {host.user !== "root" ? (
                <SettingRow
                  title={t("ssh.harden.sudoTitle", { user: host.user })}
                  hint={sudoSaved ? t("ssh.harden.sudoHintSaved") : t("ssh.harden.sudoHintDefault")}
                >
                  <div className="toolbar-row">
                    <TextField
                      type="password"
                      aria-label={t("ssh.harden.sudoAria")}
                      placeholder={t("ssh.harden.sudoPlaceholder")}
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
                        {t("ssh.harden.saveSudoBtn")}
                      </ActionButton>
                    ) : null}
                  </div>
                </SettingRow>
              ) : null}

              <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                <span className="collection-note">
                  {splitInlineCode(t("ssh.harden.backupNote")).map((seg, idx) =>
                    seg.code ? <code key={idx}>{seg.text}</code> : seg.text,
                  )}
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
                      {t("ssh.harden.revertBtn")}
                    </ActionButton>
                  ) : null}
                  <ActionButton
                    size="sm"
                    variant="primary"
                    busy={busy === "apply"}
                    disabled={busy !== null}
                    onClick={() => void handleApply()}
                  >
                    {t("ssh.harden.applyBtn")}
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
