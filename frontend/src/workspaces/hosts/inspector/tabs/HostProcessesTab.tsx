import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../../api/client";
import type { SSHHostView, SSHRemoteProcessItem } from "../../../../api/types";
import { useFeedback } from "../../../../state/feedback";
import { SearchField, SegmentedPicker } from "../../../../ui/form";
import { ActionButton, IconButton } from "../../../../ui/buttons";
import { DataTable, Toolbar, ToolbarSpacer, type DataTableColumn } from "../../../../ui/data";
import type { AnchoredMenuItem } from "../../../../ui/overlays";
import { ConfirmDialog, EmptyState, FeedbackBanner, SkeletonRows, Tooltip } from "../../../../ui/overlays";
import { useI18n } from "../../../../i18n";

export function HostProcessesTab({ host }: { host: SSHHostView }) {
  const { t } = useI18n();
  const feedbackStore = useFeedback();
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

  const procColumns: DataTableColumn<SSHRemoteProcessItem>[] = [
    {
      key: "pid",
      header: "PID",
      width: "61px",
      align: "right",
      mono: true,
      sortValue: (proc) => proc.pid,
      render: (proc) => String(proc.pid),
    },
    {
      key: "name",
      header: t("ssh.processes.colCommand"),
      width: "minmax(171px,1.5fr)",
      sortValue: (proc) => proc.name,
      render: (proc) => (
        <span className="hs-cell-stack">
          <span className="hs-cell-cluster">
            <strong className="hs-ellipsis">{proc.name}</strong>
            {proc.protected ? <Tooltip label={t("ssh.v2.processes.protectedTooltip")}><span className="slot-role-pill">{t("ssh.v2.processes.protectedShort")}</span></Tooltip> : null}
          </span>
          <span className="hs-ellipsis hs-muted-line" title={proc.command}>
            {proc.command.length > 68 ? `${proc.command.slice(0, 68)}…` : proc.command}
          </span>
        </span>
      ),
    },
    {
      key: "user",
      header: t("ssh.processes.colUser"),
      width: "81px",
      sortValue: (proc) => proc.user,
      render: (proc) => <span className="hs-ellipsis">{proc.user}</span>,
    },
    {
      key: "cpu",
      header: "CPU%",
      width: "61px",
      align: "right",
      mono: true,
      sortValue: (proc) => proc.cpu_pct,
      render: (proc) => <span data-tone={proc.cpu_pct >= 90 ? "danger" : proc.cpu_pct >= 70 ? "warn" : undefined} className="hs-num">{proc.cpu_pct.toFixed(1)}%</span>,
    },
    {
      key: "mem",
      header: t("ssh.processes.colMemRss"),
      width: "111px",
      align: "right",
      mono: true,
      sortValue: (proc) => proc.rss_mb,
      render: (proc) => <span data-tone={proc.mem_pct >= 90 ? "danger" : proc.mem_pct >= 70 ? "warn" : undefined} className="hs-num">{proc.mem_pct.toFixed(1)}% · {proc.rss_mb} MB</span>,
    },
    {
      key: "elapsed",
      header: t("ssh.processes.colElapsed"),
      width: "81px",
      align: "right",
      mono: true,
      render: (proc) => <span className="hs-muted-line">{proc.elapsed}</span>,
    },
  ];

  const procMenuItems = (rows: SSHRemoteProcessItem[]): AnchoredMenuItem[] => {
    const proc = rows[0];
    if (!proc) return [];
    if (proc.protected) {
      return [{ label: t("ssh.v2.processes.killProtectedMenu"), disabled: true, action: () => undefined }];
    }
    return [
      { label: t("ssh.v2.processes.sigtermMenu"), action: () => setKillTarget({ proc, signal: "TERM" }) },
      { label: t("ssh.v2.processes.sigkillMenu"), icon: "close" as const, danger: true, dividerBefore: true, action: () => setKillTarget({ proc, signal: "KILL" }) },
    ];
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <Toolbar ariaLabel={t("ssh.v2.processes.toolbarAria", { name: host.name })}>
        <SearchField
          value={query}
          onChange={setQuery}
          label={t("ssh.processes.searchAria")}
          placeholder={t("ssh.processes.searchPlaceholder")}
        />
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.v2.processes.sortLabel")} className="hs-toolbar-item">
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.processes.sortAria")}
            value={sortBy}
            onChange={(next) => setSortBy(next)}
            options={[
              { value: "cpu", label: t("ssh.v2.processes.sortCpuShort") },
              { value: "mem", label: t("ssh.v2.processes.sortMemShort") },
            ]}
          />
        </span>
        <ToolbarSpacer />
        <ActionButton size="sm" variant="ghost" icon="refresh" busy={loading} onClick={() => void loadProcs(sortBy)}>
          {t("ssh.processes.refreshBtn")}
        </ActionButton>
      </Toolbar>

      {loading && items.length === 0 ? (
        <SkeletonRows rows={4} />
      ) : filtered.length === 0 ? (
        <EmptyState
          summary={query ? t("ssh.processes.noMatch", { query }) : t("ssh.processes.empty")}
          actionLabel={t("ssh.processes.resampleBtn")}
          onAction={() => void loadProcs(sortBy)}
        />
      ) : (
        <DataTable
          ariaLabel={t("ssh.v2.processes.tableAria", { name: host.name })}
          columns={procColumns}
          rows={filtered}
          getRowId={(proc) => String(proc.pid)}
          rowActions={(proc) =>
            proc.protected ? null : (
              <IconButton icon="close" label={t("ssh.v2.processes.killIconAria", { name: proc.name, pid: proc.pid })} onClick={() => setKillTarget({ proc, signal: "TERM" })} />
            )
          }
          contextMenu={procMenuItems}
        />
      )}

      <ConfirmDialog
        open={Boolean(killTarget)}
        danger
        title={killTarget?.signal === "KILL" ? t("ssh.processes.killTitleSigkill") : t("ssh.processes.killTitleSigterm")}
        items={killTarget ? [`PID ${killTarget.proc.pid} · ${killTarget.proc.name} (${killTarget.proc.command})`] : []}
        consequence={t("ssh.processes.killConsequence")}
        confirmLabel={killTarget?.signal === "KILL" ? t("ssh.processes.sendSigkill") : t("ssh.processes.sendSigterm")}
        busy={Boolean(killTarget) && busyKey === `kill:${killTarget?.proc.pid}`}
        onCancel={() => setKillTarget(null)}
        onConfirm={() => {
          const target = killTarget;
          if (!target) return;
          setBusyKey(`kill:${target.proc.pid}`);
          void berthApi
            .killSSHRemoteProcess(host.id, target.proc.pid, target.signal, target.proc.start_id ?? "", target.proc.name ?? "", true)
            .then(() => {
              setKillTarget(null);
              feedbackStore.showToast(t("ssh.processes.toastSentSignal", { pid: target.proc.pid, signal: target.signal }));
              return loadProcs(sortBy);
            })
            .catch((err) => setLocalError(classifyError(err as Error)))
            .finally(() => setBusyKey(null));
        }}
      />
    </div>
  );
}
