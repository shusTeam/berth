import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SSHExecResult, SSHHostView, SSHRemoteCronItem } from "../../api/types";
import { useI18n } from "../../i18n";
import { useBerthStore } from "../../state/BerthStore";
import { CopyPill } from "../../ui/CopyPill";
import { InlineCollapse, Select, TextField } from "../../ui/controls";
import {
  ActionButton,
  EmptyState,
  FeedbackBanner,
  SkeletonRows,
  StatusBadge,
  SurfacePanel,
} from "../../ui/primitives";

export function HostCronTab({ host }: { host: SSHHostView }) {
  const { t } = useI18n();
  const store = useBerthStore();
  const [items, setItems] = useState<SSHRemoteCronItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [testOutput, setTestOutput] = useState<SSHExecResult | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [schedule, setSchedule] = useState("20 3 * * *");
  const [command, setCommand] = useState("");

  const loadCron = useCallback(async () => {
    setLoading(true);
    setLocalError(null);
    try {
      const list = await berthApi.listSSHRemoteCronJobs(host.id);
      setItems(list);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoading(false);
    }
  }, [host.id]);

  useEffect(() => {
    void loadCron();
  }, [loadCron]);

  const handleAdd = async () => {
    setBusyKey("addCron");
    setLocalError(null);
    try {
      const next = await berthApi.mutateSSHRemoteCronJob(host.id, "add", 0, schedule.trim(), command.trim(), true);
      setItems(next);
      setCommand("");
      setAddOpen(false);
      store.showToast(t("ssh.cron.addedToast"));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleMutate = async (item: SSHRemoteCronItem, op: "toggle" | "delete") => {
    setBusyKey(`cron:${op}:${item.index}`);
    setLocalError(null);
    try {
      const next = await berthApi.mutateSSHRemoteCronJob(
        host.id,
        op,
        item.index,
        item.schedule,
        item.command,
        true,
      );
      setItems(next);
      store.showToast(
        op === "delete"
          ? t("ssh.cron.deletedToast")
          : item.enabled
            ? t("ssh.cron.pausedToast")
            : t("ssh.cron.resumedToast"),
      );
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleTestRun = async (item: SSHRemoteCronItem) => {
    setBusyKey(`runCron:${item.index}`);
    setLocalError(null);
    try {
      const res = await berthApi.execSSHHost(host.id, item.command, true);
      setTestOutput(res);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <div className="toolbar-row">
        <strong>{t("ssh.cron.heading")}</strong>
        <span className="toolbar-spacer" />
        <ActionButton size="sm" variant="ghost" busy={loading} onClick={() => void loadCron()}>
          {t("ssh.cron.refreshList")}
        </ActionButton>
        <ActionButton size="sm" variant="primary" onClick={() => setAddOpen((v) => !v)}>
          {addOpen ? t("ssh.common.collapse") : t("ssh.cron.addBtn")}
        </ActionButton>
      </div>

      <InlineCollapse open={addOpen}>
        <SurfacePanel title={t("ssh.cron.panelTitle")}>
          <div className="workspace-stack">
            <div className="host-form-grid">
              <div className="host-form-field">
                <span className="host-form-label">{t("ssh.cron.presetLabel")}</span>
                <Select
                  label={t("ssh.cron.presetAria")}
                  value={schedule}
                  onChange={setSchedule}
                  options={[
                    { value: "20 3 * * *", label: t("ssh.cron.presetDaily320") },
                    { value: "0 * * * *", label: t("ssh.cron.presetHourly") },
                    { value: "*/5 * * * *", label: t("ssh.cron.preset5min") },
                    { value: "30 4 * * 0", label: t("ssh.cron.presetWeekly") },
                  ]}
                />
              </div>
              <label className="host-form-field">
                <span className="host-form-label">{t("ssh.cron.exprLabel")}</span>
                <TextField
                  className="tabular-nums"
                  aria-label={t("ssh.cron.exprAria")}
                  placeholder="20 3 * * *"
                  value={schedule}
                  onChange={(e) => setSchedule(e.target.value)}
                />
              </label>
              <label className="host-form-field host-form-span">
                <span className="host-form-label">{t("ssh.cron.cmdLabel")}</span>
                <TextField
                  className="tabular-nums"
                  aria-label={t("ssh.cron.cmdAria")}
                  placeholder="/usr/local/bin/backup.sh >> /var/log/backup.log 2>&1"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                />
              </label>
            </div>
            <div className="host-form-footer">
              <ActionButton size="sm" variant="ghost" onClick={() => setAddOpen(false)}>
                {t("ssh.common.cancel")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "addCron"}
                disabled={!schedule.trim() || !command.trim()}
                onClick={() => void handleAdd()}
              >
                {t("ssh.cron.saveToCrontab")}
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      </InlineCollapse>

      {loading && items.length === 0 ? (
        <SkeletonRows rows={3} />
      ) : items.length === 0 ? (
        <EmptyState
          summary={t("ssh.cron.empty")}
          actionLabel={t("ssh.cron.emptyAction")}
          onAction={() => setAddOpen(true)}
        />
      ) : (
        <div className="surface-card">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t("ssh.cron.colTitleSource")}</th>
                  <th>{t("ssh.cron.colSchedule")}</th>
                  <th>{t("ssh.cron.colCommand")}</th>
                  <th className="col-center">{t("ssh.common.colStatus")}</th>
                  <th className="col-actions">{t("ssh.common.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it) => (
                  <tr key={`${it.index}:${it.schedule}:${it.command}`}>
                    <td>
                      <strong>{it.title || t("ssh.cron.defaultTitle", { index: it.index })}</strong>
                      {it.source === "bt-panel" ? (
                        <div className="collection-note">{t("ssh.cron.btSourceNote")}</div>
                      ) : null}
                    </td>
                    <td className="tabular-nums">
                      <span className="slot-role-pill">{it.schedule}</span>
                    </td>
                    <td>
                      <CopyPill
                        label={it.command.length > 46 ? `${it.command.slice(0, 46)}…` : it.command}
                        value={it.command}
                      />
                    </td>
                    <td className="col-center">
                      <StatusBadge
                        tone={it.enabled ? "ok" : "neutral"}
                        label={it.enabled ? t("ssh.cron.enabled") : t("ssh.cron.paused")}
                      />
                    </td>
                    <td className="col-actions">
                      <span className="table-row-actions">
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={busyKey === `runCron:${it.index}`}
                          onClick={() => void handleTestRun(it)}
                        >
                          {t("ssh.cron.testRun")}
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={busyKey === `cron:toggle:${it.index}`}
                          onClick={() => void handleMutate(it, "toggle")}
                        >
                          {it.enabled ? t("ssh.cron.pause") : t("ssh.cron.resume")}
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={busyKey === `cron:delete:${it.index}`}
                          onClick={() => void handleMutate(it, "delete")}
                        >
                          {t("ssh.common.delete")}
                        </ActionButton>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {testOutput ? (
        <div className="sunken-groove" style={{ padding: "var(--space-3) var(--space-4)" }}>
          <div className="toolbar-row">
            <strong>{t("ssh.cron.testOutputTitle")}</strong>
            <StatusBadge
              tone={testOutput.exit_code === 0 ? "ok" : "danger"}
              label={t("ssh.common.exitCode", { code: testOutput.exit_code })}
            />
            <span className="toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={() => setTestOutput(null)}>
              {t("ssh.common.collapse")}
            </ActionButton>
          </div>
          <pre className="log-terminal">{testOutput.output || t("ssh.common.noOutput")}</pre>
        </div>
      ) : null}
    </div>
  );
}
