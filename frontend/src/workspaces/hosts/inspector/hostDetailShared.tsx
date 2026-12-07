import { useCallback, useEffect, useState, type ReactNode } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { ActionRun } from "../../../api/actions";
import type { SSHExecResult, SSHHostOpsSnapshot, SSHHostView } from "../../../api/types";
import { useActivity } from "../../../state/activity";
import { useHosts } from "../../../state/hosts";
import { useFeedback } from "../../../state/feedback";
import { ActionButton } from "../../../ui/buttons";
import { SettingRow } from "../../../ui/form";
import { StatusBadge } from "../../../ui/readouts";
import { ConfirmDialog } from "../../../ui/overlays";
import { useI18n } from "../../../i18n";

export type HostUnitKind = "systemd" | "docker";
export type HostUnitAction = "start" | "stop" | "restart" | "reload" | "enable" | "disable";

type PendingHostAction = {
  title: string;
  command: string;
  run: () => Promise<void> | void;
};

/** 生产主机二次确认在各页签内部持有；确认框只包裹当前页签发起的动作。 */
export function useHostActionGuard(host: SSHHostView, onError: (error: StructuredUIError | null) => void) {
  const { t } = useI18n();
  const hostsStore = useHosts();
  const pool = hostsStore.sshPoolStats;
  const [pending, setPending] = useState<PendingHostAction | null>(null);
  const isProdHost = host.env_tag === "prod" || host.require_confirm;
  const isSessionApproved = Boolean(pool?.prod_approved) || (pool?.approved_hosts?.[host.id] ?? 0) > 0;

  const runGuarded = useCallback((title: string, command: string, run: () => Promise<void> | void) => {
    if (isProdHost && !isSessionApproved) {
      setPending({ title, command, run });
      return;
    }
    void run();
  }, [isProdHost, isSessionApproved]);

  const executePending = useCallback((action: PendingHostAction | null) => {
    if (!action) return;
    setPending(null);
    void action.run();
  }, []);

  const confirmDialog = (
    <ConfirmDialog
      open={Boolean(pending)}
      danger
      title={t("ssh.detail.prodExecTitle")}
      items={pending ? [pending.command] : []}
      consequence={pending ? t("ssh.detail.prodExecConsequence", { name: host.name, title: pending.title }) : null}
      confirmLabel={t("ssh.detail.confirmOnceBtn")}
      secondary={(
        <ActionButton
          onClick={() => {
            const action = pending;
            if (!action) return;
            setPending(null);
            void berthApi
              .grantSSHSessionApproval(30, `host:${host.id}`)
              .then(async () => {
                await hostsStore.refreshSSH();
                await action.run();
              })
              .catch((e) => onError(classifyError(e as Error)));
          }}
        >
          {t("ssh.detail.grantHostBtn")}
        </ActionButton>
      )}
      onConfirm={() => executePending(pending)}
      onCancel={() => setPending(null)}
    />
  );

  return { isProdHost, isSessionApproved, runGuarded, confirmDialog };
}

/** 页签内自行采集服务/容器/端口快照，切换主机时重新拉取。 */
export function useHostOps(host: SSHHostView) {
  const [opsSnapshot, setOpsSnapshot] = useState<SSHHostOpsSnapshot | undefined>(undefined);
  const [opsLoading, setOpsLoading] = useState(false);
  const [error, setError] = useState<StructuredUIError | null>(null);

  const refreshOps = useCallback(async () => {
    setOpsLoading(true);
    setError(null);
    try {
      setOpsSnapshot(await berthApi.inspectSSHHostOps(host.id));
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setOpsLoading(false);
    }
  }, [host.id]);

  useEffect(() => {
    setOpsSnapshot(undefined);
    void refreshOps();
  }, [refreshOps]);

  return { opsSnapshot, opsLoading, refreshOps, error, setError };
}

export function useUnitControls(host: SSHHostView, refreshOps: () => Promise<void>, onError: (error: StructuredUIError | null) => void) {
  const { t } = useI18n();
  const feedbackStore = useFeedback();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [unitLog, setUnitLog] = useState<{ title: string; result: SSHExecResult } | undefined>(undefined);

  const executeUnitAction = useCallback(async (kind: HostUnitKind, action: HostUnitAction, target: string) => {
    setBusyKey(`unit:${host.id}:${kind}:${target}:${action}`);
    onError(null);
    try {
      const result = await berthApi.controlSSHHostUnit(host.id, kind, action, target, true);
      setUnitLog({ title: t("ssh.detail.unitActionTitle", { kind: kind === "systemd" ? t("ssh.detail.kindService") : t("ssh.detail.kindContainer"), action, target }), result });
      feedbackStore.showToast(t("ssh.detail.unitActionDoneToast", { target, action, code: result.exit_code }));
      await refreshOps();
    } catch (err) {
      onError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  }, [feedbackStore, host.id, onError, refreshOps, t]);

  const viewUnitLog = useCallback(async (kind: HostUnitKind, target: string) => {
    const command = kind === "systemd" ? `journalctl -u ${target} -n 60 --no-pager` : `docker logs --tail 60 ${target}`;
    setBusyKey(`unitlog:${host.id}:${target}`);
    onError(null);
    try {
      const result = await berthApi.execSSHHost(host.id, command, true);
      setUnitLog({ title: `${kind === "systemd" ? t("ssh.detail.serviceLog") : t("ssh.detail.containerLog")} · ${target}`, result });
    } catch (err) {
      onError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  }, [host.id, onError, t]);

  const unitLogOutput = unitLog ? (
    <div className="panel-inset">
      <div className="workspace-stack">
        <div className="toolbar-row">
          <strong>{unitLog.title}</strong>
          <StatusBadge tone={unitLog.result.exit_code === 0 ? "ok" : "danger"} label={t("ssh.common.exitCode", { code: unitLog.result.exit_code })} />
          <span className="collection-note tabular-nums">{unitLog.result.duration_ms} ms</span>
          <span className="toolbar-spacer" />
          <ActionButton size="sm" variant="ghost" onClick={() => setUnitLog(undefined)}>{t("ssh.common.collapse")}</ActionButton>
        </div>
        <pre className="log-terminal">{unitLog.result.output || t("ssh.common.noOutput")}</pre>
      </div>
    </div>
  ) : null;

  return { busyKey, executeUnitAction, viewUnitLog, unitLogOutput };
}

export function LastRunSummary({ run }: { run: ActionRun | undefined }) {
  const { t } = useI18n();
  const activityStore = useActivity();
  if (!run) return null;
  const liveRun = activityStore.runs.find((r) => r.run_id === run.run_id) ?? run;
  const tone = liveRun.status === "succeeded" ? "ok" : liveRun.status === "failed" || liveRun.status === "interrupted" ? "danger" : liveRun.status === "running" ? "info" : "neutral";
  return (
    <div className="panel-inset">
      <SettingRow
        title={t("ssh.detail.lastTaskTitle", { title: liveRun.title })}
        description={liveRun.error ? liveRun.error : liveRun.stage ? t("ssh.detail.lastTaskStage", { stage: liveRun.stage, ms: liveRun.duration_ms ? ` · ${liveRun.duration_ms} ms` : "" }) : t("ssh.detail.lastTaskId", { id: liveRun.run_id })}
      >
        <StatusBadge tone={tone} label={liveRun.status} />
        <ActionButton size="sm" variant="secondary" onClick={() => void actionApi.show(liveRun.run_id)}>{t("ssh.detail.viewLiveStream")}</ActionButton>
      </SettingRow>
    </div>
  );
}

export function hostTabErrorSetter(setter: (error: StructuredUIError | null) => void) {
  return (error: StructuredUIError | null) => setter(error);
}

export type { ReactNode };
