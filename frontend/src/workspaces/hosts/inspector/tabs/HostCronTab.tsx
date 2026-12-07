import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../../api/client";
import type { SSHExecResult, SSHHostView, SSHRemoteCronItem } from "../../../../api/types";
import { useFeedback } from "../../../../state/feedback";
import { CopyPill, StatusBadge } from "../../../../ui/readouts";
import { Select, TextField } from "../../../../ui/form";
import { DataTable, InlineCollapse, SurfacePanel, Toolbar, ToolbarSpacer, type DataTableColumn } from "../../../../ui/data";
import { ActionButton, IconButton } from "../../../../ui/buttons";
import { EmptyState, FeedbackBanner, SkeletonRows } from "../../../../ui/overlays";
import type { AnchoredMenuItem } from "../../../../ui/overlays";
import { useI18n } from "../../../../i18n";

export function HostCronTab({ host }: { host: SSHHostView }) {
  const { t } = useI18n();
  const feedbackStore = useFeedback();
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
      setItems(await berthApi.listSSHRemoteCronJobs(host.id));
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
      setItems(await berthApi.mutateSSHRemoteCronJob(host.id, "add", 0, schedule.trim(), command.trim(), true));
      setCommand("");
      setAddOpen(false);
      feedbackStore.showToast(t("ssh.cron.addedToast"));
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
      setItems(await berthApi.mutateSSHRemoteCronJob(host.id, op, item.index, item.schedule, item.command, true));
      feedbackStore.showToast(op === "delete" ? t("ssh.cron.deletedToast") : item.enabled ? t("ssh.cron.pausedToast") : t("ssh.cron.resumedToast"));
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
      setTestOutput(await berthApi.execSSHHost(host.id, item.command, true));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const cronColumns: DataTableColumn<SSHRemoteCronItem>[] = [
    {
      key: "title",
      header: t("ssh.v2.cron.colTask"),
      width: "minmax(131px,1fr)",
      sortValue: (it) => it.title || `#${it.index}`,
      render: (it) => (
        <span className="hs-cell-cluster">
          <strong className="hs-ellipsis">{it.title || t("ssh.cron.defaultTitle", { index: it.index })}</strong>
          {it.source === "bt-panel" ? <span className="slot-role-pill">{t("ssh.v2.cron.btMapped")}</span> : null}
        </span>
      ),
    },
    { key: "schedule", header: t("ssh.cron.colSchedule"), width: "111px", mono: true, sortValue: (it) => it.schedule, render: (it) => <span className="slot-role-pill">{it.schedule}</span> },
    { key: "command", header: t("ssh.cron.colCommand"), width: "minmax(151px,1.4fr)", render: (it) => <CopyPill label={it.command.length > 46 ? `${it.command.slice(0, 46)}…` : it.command} value={it.command} /> },
    { key: "state", header: t("ssh.common.colStatus"), width: "71px", render: (it) => <StatusBadge tone="neutral" label={it.enabled ? t("ssh.cron.enabled") : t("ssh.cron.paused")} /> },
  ];

  const cronMenuItems = (rows: SSHRemoteCronItem[]): AnchoredMenuItem[] => {
    const it = rows[0];
    if (!it) return [];
    return [
      { label: t("ssh.cron.testRun"), icon: "play" as const, shortcut: "Enter", action: () => void handleTestRun(it) },
      { label: it.enabled ? t("ssh.cron.pause") : t("ssh.v2.cron.resumeLong"), icon: it.enabled ? ("pause" as const) : ("play" as const), action: () => void handleMutate(it, "toggle") },
      { label: t("ssh.v2.cron.deleteAction"), icon: "trash" as const, danger: true, dividerBefore: true, action: () => void handleMutate(it, "delete") },
    ];
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <Toolbar ariaLabel={t("ssh.v2.cron.toolbarAria", { name: host.name })}>
        <ToolbarSpacer />
        <ActionButton size="sm" variant="ghost" icon="refresh" busy={loading} onClick={() => void loadCron()}>{t("ssh.cron.refreshList")}</ActionButton>
        <ActionButton size="sm" variant="primary" icon={addOpen ? undefined : "plus"} onClick={() => setAddOpen((v) => !v)}>{addOpen ? t("ssh.common.collapse") : t("ssh.v2.cron.addShort")}</ActionButton>
      </Toolbar>

      <InlineCollapse open={addOpen}>
        <SurfacePanel title={t("ssh.cron.panelTitle")}>
          <div className="workspace-stack">
            <div className="hs-form-grid">
              <div className="hs-form-field">
                <span className="hs-form-label">{t("ssh.cron.presetLabel")}</span>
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
              <label className="hs-form-field">
                <span className="hs-form-label">{t("ssh.cron.exprLabel")}</span>
                <TextField className="tabular-nums" aria-label={t("ssh.cron.exprAria")} placeholder="20 3 * * *" value={schedule} onChange={(e) => setSchedule(e.target.value)} />
              </label>
              <label className="hs-form-field hs-form-span">
                <span className="hs-form-label">{t("ssh.cron.cmdLabel")}</span>
                <TextField className="tabular-nums" aria-label={t("ssh.cron.cmdAria")} placeholder="/usr/local/bin/backup.sh >> /var/log/backup.log 2>&1" value={command} onChange={(e) => setCommand(e.target.value)} />
              </label>
            </div>
            <div className="hs-form-footer">
              <ActionButton size="sm" variant="ghost" onClick={() => setAddOpen(false)}>{t("ssh.common.cancel")}</ActionButton>
              <ActionButton size="sm" variant="primary" busy={busyKey === "addCron"} disabled={!schedule.trim() || !command.trim()} onClick={() => void handleAdd()}>{t("ssh.cron.saveToCrontab")}</ActionButton>
            </div>
          </div>
        </SurfacePanel>
      </InlineCollapse>

      {loading && items.length === 0 ? (
        <SkeletonRows rows={3} />
      ) : items.length === 0 ? (
        <EmptyState summary={t("ssh.cron.empty")} actionLabel={t("ssh.v2.cron.addFirstShort")} onAction={() => setAddOpen(true)} />
      ) : (
        <DataTable
          ariaLabel={t("ssh.v2.cron.tableAria", { name: host.name })}
          columns={cronColumns}
          rows={items}
          getRowId={(it) => `${it.index}:${it.schedule}:${it.command}`}
          onActivate={(it) => void handleTestRun(it)}
          rowActions={(it) => {
            const itemTitle = it.title || t("ssh.cron.defaultTitle", { index: it.index });
            return (
              <>
                <IconButton icon="play" label={t("ssh.v2.cron.testRunItemAria", { name: itemTitle })} busy={busyKey === `runCron:${it.index}`} onClick={() => void handleTestRun(it)} />
                <IconButton icon={it.enabled ? "pause" : "play"} label={it.enabled ? t("ssh.v2.cron.pauseAria") : t("ssh.v2.cron.resumeAria")} busy={busyKey === `cron:toggle:${it.index}`} onClick={() => void handleMutate(it, "toggle")} />
                <IconButton icon="trash" label={t("ssh.v2.cron.deleteItemAria", { name: itemTitle })} busy={busyKey === `cron:delete:${it.index}`} onClick={() => void handleMutate(it, "delete")} />
              </>
            );
          }}
          contextMenu={cronMenuItems}
          rowTone={(it) => (it.enabled ? undefined : "off")}
        />
      )}

      {testOutput ? (
        <div className="sunken-groove hs-panel-pad">
          <div className="toolbar-row">
            <strong>{t("ssh.cron.testOutputTitle")}</strong>
            <StatusBadge tone={testOutput.exit_code === 0 ? "ok" : "danger"} label={t("ssh.common.exitCode", { code: testOutput.exit_code })} />
            <span className="toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={() => setTestOutput(null)}>{t("ssh.common.collapse")}</ActionButton>
          </div>
          <pre className="log-terminal">{testOutput.output || t("ssh.common.noOutput")}</pre>
        </div>
      ) : null}
    </div>
  );
}
