import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SSHExecResult, SSHHostView, SSHRemoteCronItem } from "../../api/types";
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
      store.showToast("已写入远端计划任务（自动备份 ~/.berth-cron.bak）");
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
      store.showToast(op === "delete" ? "已删除该计划任务" : item.enabled ? "已暂停该计划任务" : "已恢复启用计划任务");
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
        <strong>系统 Crontab 与宝塔计划任务识别</strong>
        <span className="toolbar-spacer" />
        <ActionButton size="sm" variant="ghost" busy={loading} onClick={() => void loadCron()}>
          刷新列表
        </ActionButton>
        <ActionButton size="sm" variant="primary" onClick={() => setAddOpen((v) => !v)}>
          {addOpen ? "收起" : "+ 新增计划任务"}
        </ActionButton>
      </div>

      <InlineCollapse open={addOpen}>
        <SurfacePanel title="新增 Crontab 定时任务">
          <div className="workspace-stack">
            <div className="host-form-grid">
              <div className="host-form-field">
                <span className="host-form-label">常用周期快捷选择</span>
                <Select
                  label="常用周期"
                  value={schedule}
                  onChange={setSchedule}
                  options={[
                    { value: "20 3 * * *", label: "每天凌晨 03:20 (20 3 * * *)" },
                    { value: "0 * * * *", label: "每整点执行 (0 * * * *)" },
                    { value: "*/5 * * * *", label: "每 5 分钟 (*/5 * * * *)" },
                    { value: "30 4 * * 0", label: "每周日 04:30 (30 4 * * 0)" },
                  ]}
                />
              </div>
              <label className="host-form-field">
                <span className="host-form-label">Cron 表达式（分 时 日 月 周）</span>
                <TextField
                  className="tabular-nums"
                  aria-label="Cron 表达式"
                  placeholder="20 3 * * *"
                  value={schedule}
                  onChange={(e) => setSchedule(e.target.value)}
                />
              </label>
              <label className="host-form-field host-form-span">
                <span className="host-form-label">执行命令</span>
                <TextField
                  className="tabular-nums"
                  aria-label="计划任务命令"
                  placeholder="/usr/local/bin/backup.sh >> /var/log/backup.log 2>&1"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                />
              </label>
            </div>
            <div className="host-form-footer">
              <ActionButton size="sm" variant="ghost" onClick={() => setAddOpen(false)}>
                取消
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "addCron"}
                disabled={!schedule.trim() || !command.trim()}
                onClick={() => void handleAdd()}
              >
                保存至远端 Crontab
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      </InlineCollapse>

      {loading && items.length === 0 ? (
        <SkeletonRows rows={3} />
      ) : items.length === 0 ? (
        <EmptyState
          summary="当前账号下暂无 Crontab 计划任务"
          actionLabel="+ 新增第一条计划任务"
          onAction={() => setAddOpen(true)}
        />
      ) : (
        <div className="surface-card">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>任务标识 / 来源</th>
                  <th>执行周期</th>
                  <th>命令</th>
                  <th className="col-center">状态</th>
                  <th className="col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it) => (
                  <tr key={`${it.index}:${it.schedule}:${it.command}`}>
                    <td>
                      <strong>{it.title || `任务 #${it.index}`}</strong>
                      {it.source === "bt-panel" ? (
                        <div className="collection-note">宝塔 default.db 映射任务</div>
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
                      <StatusBadge tone={it.enabled ? "ok" : "neutral"} label={it.enabled ? "启用中" : "已暂停"} />
                    </td>
                    <td className="col-actions">
                      <span className="table-row-actions">
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={busyKey === `runCron:${it.index}`}
                          onClick={() => void handleTestRun(it)}
                        >
                          立即试跑
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={busyKey === `cron:toggle:${it.index}`}
                          onClick={() => void handleMutate(it, "toggle")}
                        >
                          {it.enabled ? "暂停" : "恢复"}
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={busyKey === `cron:delete:${it.index}`}
                          onClick={() => void handleMutate(it, "delete")}
                        >
                          删除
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
            <strong>试跑结果</strong>
            <StatusBadge tone={testOutput.exit_code === 0 ? "ok" : "danger"} label={`退出码 ${testOutput.exit_code}`} />
            <span className="toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={() => setTestOutput(null)}>
              收起
            </ActionButton>
          </div>
          <pre className="log-terminal">{testOutput.output || "(无输出)"}</pre>
        </div>
      ) : null}
    </div>
  );
}
