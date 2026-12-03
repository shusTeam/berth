import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SSHHostView, SSHRemoteProcessItem } from "../../api/types";
import { useI18n } from "../../i18n";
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
  const { t } = useI18n();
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
        <strong>{t("ssh.processes.heading")}</strong>
        <SegmentedPicker
          size="sm"
          ariaLabel={t("ssh.processes.sortAria")}
          value={sortBy}
          onChange={(next) => setSortBy(next)}
          options={[
            { value: "cpu", label: t("ssh.processes.sortCpu") },
            { value: "mem", label: t("ssh.processes.sortMem") },
          ]}
        />
        <span className="toolbar-spacer" />
        <SearchField
          value={query}
          onChange={setQuery}
          label={t("ssh.processes.searchAria")}
          placeholder={t("ssh.processes.searchPlaceholder")}
        />
        <ActionButton size="sm" variant="ghost" busy={loading} onClick={() => void loadProcs(sortBy)}>
          {t("ssh.processes.refreshBtn")}
        </ActionButton>
      </div>

      {loading && items.length === 0 ? (
        <SkeletonRows rows={4} />
      ) : filtered.length === 0 ? (
        <EmptyState
          summary={query ? t("ssh.processes.noMatch", { query }) : t("ssh.processes.empty")}
          actionLabel={t("ssh.processes.resampleBtn")}
          onAction={() => void loadProcs(sortBy)}
        />
      ) : (
        <div className="surface-card">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="col-num">PID</th>
                  <th>{t("ssh.processes.colCommand")}</th>
                  <th>{t("ssh.processes.colUser")}</th>
                  <th className="col-num">CPU%</th>
                  <th className="col-num">{t("ssh.processes.colMemRss")}</th>
                  <th>{t("ssh.processes.colElapsed")}</th>
                  <th className="col-actions">{t("ssh.common.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((proc) => (
                  <tr key={proc.pid}>
                    <td className="col-num tabular-nums">{proc.pid}</td>
                    <td>
                      <div className="toolbar-row">
                        <strong>{proc.name}</strong>
                        {proc.protected ? <StatusBadge tone="info" label={t("ssh.processes.protectedBadge")} /> : null}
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
                        <span className="collection-note">{t("ssh.processes.killForbidden")}</span>
                      ) : (
                        <span className="table-row-actions">
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => setKillTarget({ proc, signal: "TERM" })}
                          >
                            {t("ssh.processes.sigtermBtn")}
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => setKillTarget({ proc, signal: "KILL" })}
                          >
                            {t("ssh.processes.sigkillBtn")}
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
        title={killTarget?.signal === "KILL" ? t("ssh.processes.killTitleSigkill") : t("ssh.processes.killTitleSigterm")}
        items={
          killTarget
            ? [`PID ${killTarget.proc.pid} · ${killTarget.proc.name} (${killTarget.proc.command})`]
            : []
        }
        consequence={t("ssh.processes.killConsequence")}
        confirmLabel={killTarget?.signal === "KILL" ? t("ssh.processes.sendSigkill") : t("ssh.processes.sendSigterm")}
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
              store.showToast(t("ssh.processes.toastSentSignal", { pid: target.proc.pid, signal: target.signal }));
              return loadProcs(sortBy);
            })
            .catch((err) => setLocalError(classifyError(err as Error)))
            .finally(() => setBusyKey(null));
        }}
      />
    </div>
  );
}
