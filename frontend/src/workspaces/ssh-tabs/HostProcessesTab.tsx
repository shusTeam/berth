import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SSHHostView, SSHRemoteProcessItem } from "../../api/types";
import { useBerthStore } from "../../state/BerthStore";
import { SearchField } from "../../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  SegmentedPicker,
  SkeletonRows,
  StatusBadge,
} from "../../ui/primitives";

export function HostProcessesTab({ host }: { host: SSHHostView }) {
  const store = useBerthStore();
  const [sortBy, setSortBy] = useState<"cpu" | "mem">("cpu");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<SSHRemoteProcessItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [killTarget, setKillTarget] = useState<{ proc: SSHRemoteProcessItem; signal: "TERM" | "KILL" } | null>(null);

  const loadProcs = useCallback(async (nextSort = sortBy) => {
    setLoading(true);
    setLocalError(null);
    try {
      const list = await berthApi.listSSHRemoteProcesses(host.id, nextSort);
      setItems(list);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoading(false);
    }
  }, [host.id, sortBy]);

  useEffect(() => {
    void loadProcs(sortBy);
  }, [loadProcs, sortBy]);

  const filtered = query.trim()
    ? items.filter((p) => {
        const q = query.trim().toLowerCase();
        return (
          String(p.pid).includes(q) ||
          p.name.toLowerCase().includes(q) ||
          p.user.toLowerCase().includes(q) ||
          p.command.toLowerCase().includes(q)
        );
      })
    : items;

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <div className="toolbar-row">
        <strong>远端实时 Top 进程治理</strong>
        <SegmentedPicker
          size="sm"
          ariaLabel="进程排序依据"
          value={sortBy}
          onChange={(next) => setSortBy(next)}
          options={[
            { value: "cpu", label: "按 CPU% 排序" },
            { value: "mem", label: "按内存% 排序" },
          ]}
        />
        <span className="toolbar-spacer" />
        <SearchField
          value={query}
          onChange={setQuery}
          label="筛选远端进程"
          placeholder="搜索 PID、进程名或命令行…"
        />
        <ActionButton size="sm" variant="ghost" busy={loading} onClick={() => void loadProcs(sortBy)}>
          刷新进程
        </ActionButton>
      </div>

      {loading && items.length === 0 ? (
        <SkeletonRows rows={4} />
      ) : filtered.length === 0 ? (
        <EmptyState
          summary={query ? `未匹配「${query}」` : "未采集到远端进程"}
          actionLabel="重新采样"
          onAction={() => void loadProcs(sortBy)}
        />
      ) : (
        <div className="surface-card">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="col-num">PID</th>
                  <th>进程 / 命令行</th>
                  <th>用户</th>
                  <th className="col-num">CPU%</th>
                  <th className="col-num">内存 (RSS)</th>
                  <th>运行时长</th>
                  <th className="col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((proc) => (
                  <tr key={proc.pid}>
                    <td className="col-num tabular-nums">{proc.pid}</td>
                    <td>
                      <div className="toolbar-row">
                        <strong>{proc.name}</strong>
                        {proc.protected ? <StatusBadge tone="info" label="系统关键保护" /> : null}
                      </div>
                      <div className="collection-note" title={proc.command}>
                        {proc.command.length > 68 ? `${proc.command.slice(0, 68)}…` : proc.command}
                      </div>
                    </td>
                    <td>{proc.user}</td>
                    <td className="col-num tabular-nums">{proc.cpu_pct.toFixed(1)}%</td>
                    <td className="col-num tabular-nums">
                      {proc.mem_pct.toFixed(1)}% · {proc.rss_mb} MB
                    </td>
                    <td className="tabular-nums">
                      <span className="collection-note">{proc.elapsed}</span>
                    </td>
                    <td className="col-actions">
                      {proc.protected ? (
                        <span className="collection-note">禁止结束</span>
                      ) : (
                        <span className="table-row-actions">
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => setKillTarget({ proc, signal: "TERM" })}
                          >
                            优雅结束
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => setKillTarget({ proc, signal: "KILL" })}
                          >
                            强制结束
                          </ActionButton>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(killTarget)}
        danger
        title={killTarget?.signal === "KILL" ? "强制杀死远端进程 (SIGKILL)" : "优雅结束远端进程 (SIGTERM)"}
        items={
          killTarget
            ? [`PID ${killTarget.proc.pid} · ${killTarget.proc.name} (${killTarget.proc.command})`]
            : []
        }
        consequence="核心守护进程（PID ≤ 2、systemd、sshd）已受硬门禁拦截；结束业务进程可能导致未保存状态中断。"
        confirmLabel={killTarget?.signal === "KILL" ? "发送 SIGKILL" : "发送 SIGTERM"}
        busy={Boolean(killTarget) && busyKey === `kill:${killTarget?.proc.pid}`}
        onCancel={() => setKillTarget(null)}
        onConfirm={() => {
          const target = killTarget;
          if (!target) return;
          setBusyKey(`kill:${target.proc.pid}`);
          void berthApi
            .killSSHRemoteProcess(host.id, target.proc.pid, target.signal, true)
            .then(() => {
              setKillTarget(null);
              store.showToast(`已向 PID ${target.proc.pid} 发送 SIG${target.signal}`);
              return loadProcs(sortBy);
            })
            .catch((err) => setLocalError(classifyError(err as Error)))
            .finally(() => setBusyKey(null));
        }}
      />
    </div>
  );
}
