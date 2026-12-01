import { FEEDBACK_MS } from "../ui/designTokens";
import { useEffect, useMemo, useRef, useState } from "react";
import { actionApi, berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../api/client";
import type { ActionRun, ApprovalRequest, LogLine } from "../api/actions";
import { useBerthStore } from "../state/BerthStore";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "../ui/AnchoredMenu";
import { CopyPill } from "../ui/CopyPill";
import { InfiniteSentinel } from "../ui/VirtualList";
import { SearchField, SettingRow, Switch } from "../ui/controls";
import {
  ActionButton,
  CompactWindowBar,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  FilterChipBar,
  SegmentedPicker,
  StageProgressBar,
  RelativeTime,
  StatusBadge,
  SurfacePanel,
  Tooltip,
  ViewStage,
} from "../ui/primitives";

const HISTORY_CATEGORIES = ["全部", "清理", "迁移", "同步", "远程", "配置", "回滚"] as const;
type HistoryCategory = (typeof HISTORY_CATEGORIES)[number];

function translateRunStatus(status: ActionRun["status"]): {
  label: string;
  tone: "ok" | "starting" | "warn" | "danger" | "neutral";
} {
  switch (status) {
    case "running":
      return { label: "运行中", tone: "starting" };
    case "succeeded":
      return { label: "完成", tone: "ok" };
    case "failed":
      return { label: "失败", tone: "danger" };
    case "canceled":
      return { label: "已取消", tone: "neutral" };
    default:
      return { label: "已中断", tone: "neutral" };
  }
}

function classifyJournalType(op: string): Exclude<HistoryCategory, "全部"> {
  if (/清理|回收/.test(op)) return "清理";
  if (/迁移/.test(op)) return "迁移";
  if (/同步|恢复/.test(op)) return "同步";
  if (/远程|SSH/.test(op)) return "远程";
  if (/回滚|撤销/.test(op)) return "回滚";
  return "配置";
}

function dayBucketLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "近期";
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "今天";
  const yesterday = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yesterday.toDateString()) return "昨天";
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * 主窗口内的「活动」工作区（运行中 / 历史与回滚 / Agent 活动）：
 * 按天分批加载 Journal 并支持就地逆序回滚，统一管理所有长任务与待确认请求。
 */
export function ActivityWorkspace({ detached = false }: { detached?: boolean } = {}) {
  const store = useBerthStore();
  const [historyFilter, setHistoryFilter] = useState<HistoryCategory>("全部");
  const [historySearch, setHistorySearch] = useState("");
  const [visibleDays, setVisibleDays] = useState(3);
  const [visibleRuns, setVisibleRuns] = useState(30);
  const [confirmUndoId, setConfirmUndoId] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<StructuredUIError | null>(null);
  const [runMenu, setRunMenu] = useState<{ run: ActionRun; anchor: MenuAnchorPoint } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const runningRuns = store.runs.filter((r) => r.status === "running");
  const journals = store.activityJournals;

  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const j of journals) {
      const cat = classifyJournalType(j.operation);
      map.set(cat, (map.get(cat) ?? 0) + 1);
    }
    return map;
  }, [journals]);

  const filteredJournals = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return journals.filter((j) => {
      const t = classifyJournalType(j.operation);
      if (historyFilter !== "全部" && t !== historyFilter) return false;
      if (q && !`${j.operation} ${j.operation_id}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [journals, historyFilter, historySearch]);

  const groupedByDay = useMemo(() => {
    const map = new Map<string, typeof filteredJournals>();
    for (const j of filteredJournals) {
      const day = dayBucketLabel(j.started_at);
      const list = map.get(day) ?? [];
      list.push(j);
      map.set(day, list);
    }
    return [...map.entries()];
  }, [filteredJournals]);

  const remainingCount = useMemo(
    () => groupedByDay.slice(visibleDays).reduce((acc, [, list]) => acc + list.length, 0),
    [groupedByDay, visibleDays],
  );

  const handleApproval = async (item: ApprovalRequest, approved: boolean, sessionMinutes = 0) => {
    setBusyKey(`ap:${item.id}`);
    setLocalError(null);
    try {
      await actionApi.resolveApproval(item.id, approved, sessionMinutes);
      await store.refreshActivityData();
      store.showToast(
        approved
          ? sessionMinutes > 0
            ? "已批准并开启 30 分钟会话免审"
            : "已批准执行"
          : "已拒绝该请求",
      );
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleCancelRun = async (runId: string) => {
    setBusyKey(`cancel:${runId}`);
    setLocalError(null);
    try {
      await actionApi.cancel(runId);
      await store.refreshActivityData();
      store.showToast("已请求取消任务");
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRollback = async (opID: string) => {
    setBusyKey(`undo:${opID}`);
    setLocalError(null);
    setUndoError(null);
    // 回滚本身失败时弹窗仍开着，错误留在弹窗内；回滚成功后弹窗关闭，刷新失败回到页面横幅。
    let rolledBack = false;
    try {
      await berthApi.rollbackJournal(opID);
      rolledBack = true;
      setConfirmUndoId(null);
      await Promise.all([store.refreshSync(true), store.refreshActivityData()]);
      store.showToast("已按预写式 Journal 逆序回滚");
    } catch (err) {
      const failure = classifyError(err as Error);
      if (rolledBack) setLocalError(failure);
      else setUndoError(failure);
    } finally {
      setBusyKey(null);
    }
  };

  const runningRunsCount = store.runs.filter((r) => r.status === "running").length;

  return (
    <div className="workspace-stack">
      <div className="desktop-toolbar">
        <div className="desktop-toolbar-lead">
          {detached ? (
            <SegmentedPicker
              size="sm"
              ariaLabel="活动视图"
              value={store.activityTab}
              onChange={store.setActivityTab}
              options={[
                { value: "running", label: runningRunsCount > 0 ? `运行中 (${runningRunsCount})` : "运行中" },
                { value: "history", label: "历史与回滚" },
                { value: "agent", label: "Agent 活动" },
              ]}
            />
          ) : null}
        </div>
        {!detached ? (
          <div className="desktop-toolbar-actions">
            <ActionButton
              size="sm"
              variant="ghost"
              icon="external"
              onClick={() =>
                void berthApi
                  .openToolWindow("activity", "/?view=activity", "Berth 活动", 681, 621, true)
                  .catch((e) => setLocalError(classifyError(e as Error)))
              }
            >
              独立活动窗口
            </ActionButton>
          </div>
        ) : null}
      </div>
      <ViewStage activeKey={store.activityTab} className="workspace-stack">
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {store.activityTab === "running" ? (
        <>
          {store.approvals.length > 0 ? (
            <SurfacePanel title={`等你确认 · ${store.approvals.length}`} flush>
              {store.approvals.map((ap) => (
                <SettingRow
                  key={ap.id}
                  title={`${ap.who} 请求在 ${ap.host_id} 执行`}
                  description={
                    <Tooltip label={ap.reason ? `${ap.command} · 原因：${ap.reason}` : ap.command}>
                      <span>{ap.command}</span>
                    </Tooltip>
                  }
                >
                  <ActionButton
                    variant="primary"
                    size="sm"
                    busy={busyKey === `ap:${ap.id}`}
                    onClick={() => void handleApproval(ap, true, 0)}
                  >
                    批准
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="secondary"
                    title={`在接下来 30 分钟内免审允许 ${ap.who} 在 ${ap.host_id} 执行同类受控命令`}
                    busy={busyKey === `ap:${ap.id}`}
                    onClick={() => void handleApproval(ap, true, 30)}
                  >
                    本会话批准 30 分钟
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    busy={busyKey === `ap:${ap.id}`}
                    onClick={() => void handleApproval(ap, false, 0)}
                  >
                    拒绝
                  </ActionButton>
                </SettingRow>
              ))}
            </SurfacePanel>
          ) : null}

          <SurfacePanel title="运行中任务">
            {runningRuns.length === 0 ? (
              <EmptyState summary="当前没有运行中的任务" />
            ) : (
              <div className="workspace-stack">
                {runningRuns.map((run) => (
                  <div key={run.run_id} className="sunken-groove">
                    <div className="groove-row">
                      <Tooltip
                        label={
                          run.steps && run.steps.length > 0
                            ? `${run.title} · 步骤：${run.steps.map((s) => s.title).join(" → ")}`
                            : run.stage
                              ? `${run.title} · 当前阶段：${run.stage}`
                              : run.title.length > 28
                                ? run.title
                                : undefined
                        }
                      >
                        <strong>{run.title}</strong>
                      </Tooltip>
                      <StatusBadge tone="starting" label={`${run.progress_pct ?? 15}%`} />
                      <span className="toolbar-spacer" />
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          void actionApi.show(run.run_id).catch((e) => setLocalError(classifyError(e as Error)))
                        }
                      >
                        查看输出
                      </ActionButton>
                      <ActionButton
                        size="sm"
                        variant="danger"
                        busy={busyKey === `cancel:${run.run_id}`}
                        onClick={() => void handleCancelRun(run.run_id)}
                      >
                        取消
                      </ActionButton>
                    </div>
                    <StageProgressBar total={100} done={run.progress_pct ?? 15} label={run.stage ?? "正在执行"} />
                  </div>
                ))}
              </div>
            )}
          </SurfacePanel>
        </>
      ) : null}

      {store.activityTab === "history" ? (
        <>
          <div className="desktop-toolbar">
            <div className="desktop-toolbar-lead">
              <FilterChipBar<HistoryCategory>
                ariaLabel="筛选历史类型"
                value={historyFilter}
                onChange={(v) => {
                  setHistoryFilter(v);
                  setVisibleDays(3);
                }}
                items={HISTORY_CATEGORIES.map((cat) => ({
                  value: cat,
                  label: cat,
                  count: cat === "全部" ? journals.length : categoryCounts.get(cat) ?? 0,
                }))}
              />
            </div>
            <div className="desktop-toolbar-actions">
              <SearchField label="搜索历史记录" value={historySearch} onChange={setHistorySearch} placeholder="搜索操作记录…" />
            </div>
          </div>

          {groupedByDay.slice(0, visibleDays).map(([day, list]) => (
            <SurfacePanel key={day} title={`${day} · ${list.length} 条`} flush>
              {list.map((j) => {
                const canUndo = j.status === "committed" && j.steps.length > 0;
                return (
                  <div key={j.operation_id}>
                    <SettingRow
                      title={
                        <Tooltip label={j.operation.length > 26 ? j.operation : undefined}>
                          <span>{j.operation}</span>
                        </Tooltip>
                      }
                      description={
                        <span className="toolbar-row">
                          <span><RelativeTime iso={j.started_at} />{` · ${j.steps.length} 步`}</span>
                          {j.trace_id ? (
                            <CopyPill
                              label={`trace:${j.trace_id.slice(0, 8)}`}
                              value={j.trace_id}
                              title={`点击复制完整 Trace ID：${j.trace_id}`}
                            />
                          ) : (
                            <CopyPill
                              label={j.operation_id.slice(0, 8)}
                              value={j.operation_id}
                              title={`点击复制完整 Journal ID：${j.operation_id}`}
                            />
                          )}
                        </span>
                      }
                    >
                      <span className="slot-role-pill">{classifyJournalType(j.operation)}</span>
                      {canUndo ? (
                        <span className="row-hover-actions">
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            title={`按预写式 Journal 逆序撤销全部 ${j.steps.length} 个步骤`}
                            onClick={() => {
                              setUndoError(null);
                              setConfirmUndoId(j.operation_id);
                            }}
                          >
                            撤销
                          </ActionButton>
                        </span>
                      ) : (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          disabled
                          disabledReason={
                            j.status === "rolled_back"
                              ? "该操作已按预写式 Journal 逆序回滚，无需重复撤销"
                              : j.steps.length === 0
                                ? "该操作未记录可逆系统变更步骤，不支持自动回滚"
                                : `当前 Journal 状态为 ${j.status}（非已提交状态），无法执行回滚`
                          }
                        >
                          {j.status === "rolled_back" ? "已回滚" : "不可撤销"}
                        </ActionButton>
                      )}
                    </SettingRow>
                  </div>
                );
              })}
            </SurfacePanel>
          ))}

          {remainingCount > 0 ? (
            <div className="toolbar-row" style={{ justifyContent: "center" }}>
              <ActionButton size="sm" variant="ghost" onClick={() => setVisibleDays((d) => d + 3)}>
                加载更早的 {remainingCount} 条
              </ActionButton>
            </div>
          ) : null}

          {groupedByDay.length === 0 ? <EmptyState summary="暂无匹配的历史与 Journal 记录" /> : null}
        </>
      ) : null}

      {store.activityTab === "agent" ? (
        <SurfacePanel title="近期项目动作与 Agent 调用记录" flush>
          {store.runs.length === 0 ? (
            <EmptyState summary="暂无项目动作与 Agent IPC 运行记录" />
          ) : (
            <>
              <table className="data-table">
              <thead>
                <tr>
                  <th>任务</th>
                  <th>来源</th>
                  <th>时间</th>
                  <th className="col-center">状态</th>
                  <th className="col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {store.runs.slice(0, visibleRuns).map((run) => {
                  const st = translateRunStatus(run.status);
                  return (
                    <tr
                      key={run.run_id}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setRunMenu({ run, anchor: menuAnchor(e) });
                      }}
                    >
                      <td>
                        <span className="table-cell-primary">
                          <Tooltip
                            label={
                              run.steps && run.steps.length > 0
                                ? `${run.title} · 步骤：${run.steps.map((s) => s.title).join(" → ")}`
                                : run.error
                                  ? `${run.title} · ${run.error}`
                                  : run.title.length > 24
                                    ? run.title
                                    : undefined
                            }
                          >
                            <strong>{run.title}</strong>
                          </Tooltip>
                          <CopyPill
                            label={run.run_id.slice(0, 8)}
                            value={run.run_id}
                            title={`点击复制完整任务 ID：${run.run_id}`}
                          />
                        </span>
                      </td>
                      <td>{run.source}</td>
                      <td>
                        <span className="collection-note tabular-nums">
                          <RelativeTime iso={run.started_at} />
                          {run.duration_ms ? ` · ${(run.duration_ms / 1000).toFixed(1)}s` : ""}
                        </span>
                      </td>
                      <td className="col-center">
                        <StatusBadge
                          tone={st.tone}
                          label={st.label}
                          tooltip={
                            run.error ||
                            (run.compact_error && run.compact_error[0]) ||
                            (run.stage ? `阶段：${run.stage}` : undefined)
                          }
                        />
                      </td>
                      <td className="col-actions">
                        <span className="table-row-actions row-hover-actions">
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              void actionApi.show(run.run_id).catch((e) => setLocalError(classifyError(e as Error)))
                            }
                          >
                            查看记录
                          </ActionButton>
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <InfiniteSentinel
              hasMore={store.runs.length > visibleRuns}
              onLoadMore={() => setVisibleRuns((n) => n + 30)}
              label={`加载更多运行记录（已显示 ${Math.min(visibleRuns, store.runs.length)} / ${store.runs.length}）`}
            />
            </>
          )}
        </SurfacePanel>
      ) : null}

      {runMenu ? (
        <AnchoredMenu
          anchor={runMenu.anchor}
          label={`任务 ${runMenu.run.title} 操作`}
          onClose={() => setRunMenu(null)}
          items={[
            {
              label: "查看输出",
              action: () =>
                void actionApi.show(runMenu.run.run_id).catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: "复制任务 ID",
              action: () => {
                void navigator.clipboard
                  .writeText(runMenu.run.run_id)
                  .then(() => store.showToast("已复制任务 ID"))
                  .catch(() => undefined);
              },
            },
            ...(runMenu.run.status === "running"
              ? [
                  {
                    label: "取消任务",
                    danger: true,
                    dividerBefore: true,
                    action: () => void handleCancelRun(runMenu.run.run_id),
                  },
                ]
              : []),
          ]}
        />
      ) : null}

      <ConfirmDialog
        open={Boolean(confirmUndoId)}
        danger
        title="按 Journal 回滚"
        items={confirmUndoId ? [confirmUndoId] : []}
        consequence="将按预写式 Journal 逆序撤销这次操作的每一步。"
        confirmLabel="逆序回滚"
        busy={Boolean(confirmUndoId) && busyKey === `undo:${confirmUndoId}`}
        error={undoError}
        onConfirm={() => {
          if (confirmUndoId) void handleRollback(confirmUndoId);
        }}
        onCancel={() => {
          setConfirmUndoId(null);
          setUndoError(null);
        }}
      />
      </ViewStage>
    </div>
  );
}

/**
 * 独立单窗口「活动」面板（ADR 0023）：
 * 左侧按「等你确认 / 运行中 / 最近」分栏，右侧展示审批、步骤进度、实时推送日志与发版精简报错续跑。
 */
export function AgentActivityWindow({ initialRun }: { initialRun: string }) {
  const [runs, setRuns] = useState<ActionRun[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [selectedId, setSelectedId] = useState(initialRun ? `run:${initialRun}` : "");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<StructuredUIError | null>(null);
  const isPopout = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("pop") === "1";

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const [rList, aList] = await Promise.all([
          initialRun && isPopout ? actionApi.run(initialRun).then((r) => [r]) : actionApi.runs(""),
          isPopout ? Promise.resolve([]) : actionApi.approvals().catch(() => []),
        ]);
        if (!active) return;
        setRuns((current) => {
          const byId = new Map(rList.map((run) => [run.run_id, run]));
          for (const run of current) {
            const loaded = byId.get(run.run_id);
            if (!loaded || loaded.status === "running") byId.set(run.run_id, run);
          }
          return [...byId.values()];
        });
        setApprovals(aList);
        const initialSelection = aList[0] ? `ag:${aList[0].id}` : rList[0] ? `run:${rList[0].run_id}` : "";
        setSelectedId((current) => current || initialSelection);
      } catch (err) {
        if (active) setError(classifyError(err as Error));
      }
    };
    void load();
    const offRun = onDesktopEvent<ActionRun>("job:changed", (next) => {
      if (isPopout && initialRun && next.run_id !== initialRun) return;
      setRuns((cur) => {
        const map = new Map(cur.map((x) => [x.run_id, x]));
        map.set(next.run_id, next);
        return [...map.values()].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
      });
    });
    return () => {
      active = false;
      offRun();
    };
  }, [initialRun, isPopout]);

  const resolveInWindow = async (approvalId: string, approved: boolean, sessionMinutes: number) => {
    setBusyId(`ag:${approvalId}`);
    setError(null);
    try {
      await actionApi.resolveApproval(approvalId, approved, sessionMinutes);
      setApprovals((cur) => cur.filter((x) => x.id !== approvalId));
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const activeRun =
    runs.find((r) => `run:${r.run_id}` === selectedId) ?? (!selectedId.startsWith("ag:") ? runs[0] : undefined);
  const activeApproval = approvals.find((a) => `ag:${a.id}` === selectedId);

  return (
    <main className="activity-window">
      <CompactWindowBar
        title={isPopout && activeRun ? activeRun.title : "活动"}
        tag={isPopout ? <span className="collection-note">独立窗口</span> : undefined}
        dockBackTarget={{
          workspace: "activity",
          entity_type: activeRun ? "run" : "",
          entity_id: activeRun?.run_id ?? "",
        }}
      />
      <div className="activity-window-body">
        <FeedbackBanner error={error} onDismiss={() => setError(null)} />
        {isPopout && activeRun ? (
          <RunDetailPane run={activeRun} isPopout onError={setError} />
        ) : (
          <div className="activity-split-shell">
          <aside className="activity-split-list" aria-label="活动列表">
            {approvals.length > 0 ? (
              <>
                <div className="activity-split-group">等你确认 {approvals.length}</div>
                {approvals.map((a) => (
                  <Tooltip
                    key={a.id}
                    label={`${a.who} @ ${a.host_id}：$ ${a.command}${a.reason ? `（${a.reason}）` : ""}`}
                  >
                    <button
                      type="button"
                      className="activity-split-item ctrl-focus"
                      data-active={selectedId === `ag:${a.id}` ? "true" : undefined}
                      onClick={() => setSelectedId(`ag:${a.id}`)}
                    >
                      <span className="status-dot" data-tone="danger" />
                      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {a.host_id} · {a.command}
                      </span>
                    </button>
                  </Tooltip>
                ))}
              </>
            ) : null}

            {runs.some((r) => r.status === "running") ? (
              <>
                <div className="activity-split-group">运行中 {runs.filter((r) => r.status === "running").length}</div>
                {runs
                  .filter((r) => r.status === "running")
                  .map((r) => (
                    <Tooltip
                      key={r.run_id}
                      label={
                        r.steps && r.steps.length > 0
                          ? `${r.title} · ${r.steps.map((s) => s.title).join(" → ")}`
                          : r.stage
                            ? `${r.title} · ${r.stage}`
                            : r.title
                      }
                    >
                      <button
                        type="button"
                        className="activity-split-item ctrl-focus"
                        data-active={selectedId === `run:${r.run_id}` ? "true" : undefined}
                        onClick={() => setSelectedId(`run:${r.run_id}`)}
                      >
                        <span className="status-dot" data-tone="starting" />
                        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {r.title}
                        </span>
                        <span className="collection-note tabular-nums">{r.progress_pct ?? 15}%</span>
                      </button>
                    </Tooltip>
                  ))}
              </>
            ) : null}

            <div className="activity-split-group">最近 {runs.filter((r) => r.status !== "running").length}</div>
            {runs
              .filter((r) => r.status !== "running")
              .map((r) => {
                const st = translateRunStatus(r.status);
                return (
                  <Tooltip
                    key={r.run_id}
                    label={
                      r.steps && r.steps.length > 0
                        ? `${r.title}（${st.label}）· ${r.steps.map((s) => s.title).join(" → ")}`
                        : r.error
                          ? `${r.title} · ${r.error}`
                          : r.title
                    }
                  >
                    <button
                      type="button"
                      className="activity-split-item ctrl-focus"
                      data-active={selectedId === `run:${r.run_id}` ? "true" : undefined}
                      onClick={() => setSelectedId(`run:${r.run_id}`)}
                    >
                      <span className="status-dot" data-tone={st.tone} />
                      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {r.title}
                      </span>
                    </button>
                  </Tooltip>
                );
              })}
          </aside>

          <section className="activity-split-detail">
            {activeApproval ? (
              <div className="workspace-stack">
                <div className="toolbar-row">
                  <strong>Agent 请求在生产主机执行命令</strong>
                  <StatusBadge
                    tone="danger"
                    label={
                      activeApproval.env_tag === "prod"
                        ? "生产"
                        : activeApproval.env_tag === "staging"
                          ? "测试"
                          : "开发"
                    }
                  />
                </div>
                <div className="collection-note">
                  来源：{activeApproval.who} · 目标：{activeApproval.host_id}
                  {activeApproval.reason ? ` · ${activeApproval.reason}` : ""}
                </div>
                <pre className="log-terminal">$ {activeApproval.command}</pre>
                <div className="toolbar-row">
                  <ActionButton
                    variant="primary"
                    busy={busyId === `ag:${activeApproval.id}`}
                    onClick={() => void resolveInWindow(activeApproval.id, true, 0)}
                  >
                    批准执行
                  </ActionButton>
                  <ActionButton
                    variant="secondary"
                    title={`在接下来 30 分钟内免审允许 ${activeApproval.who} 在 ${activeApproval.host_id} 执行同类受控命令`}
                    busy={busyId === `ag:${activeApproval.id}`}
                    onClick={() => void resolveInWindow(activeApproval.id, true, 30)}
                  >
                    本会话批准 30 分钟
                  </ActionButton>
                  <ActionButton
                    variant="ghost"
                    busy={busyId === `ag:${activeApproval.id}`}
                    onClick={() => void resolveInWindow(activeApproval.id, false, 0)}
                  >
                    拒绝
                  </ActionButton>
                </div>
              </div>
            ) : activeRun ? (
              <RunDetailPane key={activeRun.run_id} run={activeRun} isPopout={false} onError={setError} />
            ) : (
              <EmptyState summary="左侧选择任一任务或待确认请求查看详情" />
            )}
          </section>
        </div>
        )}
      </div>
    </main>
  );
}

function RunDetailPane({
  run,
  isPopout,
  onError,
}: {
  run: ActionRun;
  isPopout: boolean;
  onError: (err: StructuredUIError | null) => void;
}) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  const [copiedError, setCopiedError] = useState(false);
  const [undoConfirmOpen, setUndoConfirmOpen] = useState(false);
  const [undoError, setUndoError] = useState<StructuredUIError | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const outputRef = useRef<HTMLPreElement>(null);
  const st = translateRunStatus(run.status);

  useEffect(() => {
    let active = true;
    let cursor = 0;
    let reading = false;
    let pending = false;
    setLines([]);
    const read = async () => {
      pending = true;
      if (reading) return;
      reading = true;
      try {
        while (active && pending) {
          pending = false;
          const page = await actionApi.logs(run.run_id, cursor);
          if (!active || page.next_cursor <= cursor) continue;
          cursor = page.next_cursor;
          const rows = page.lines ?? [];
          pending ||= rows.length === 100;
          setLines((current) => [...current, ...rows].slice(-6000));
        }
      } catch {
        // A task can publish its first log after the window opens.
      } finally {
        reading = false;
      }
    };
    const off = onDesktopEvent<{ run_id: string }>("job:log", (event) => {
      if (event.run_id === run.run_id) void read();
    });
    void read();
    return () => {
      active = false;
      off();
    };
  }, [run.run_id]);

  useEffect(() => {
    if (follow && outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [lines, follow]);

  const filtered = query ? lines.filter((l) => l.text.toLowerCase().includes(query.toLowerCase())) : lines;

  return (
    <div className="workspace-stack">
      <div className="toolbar-row">
        <Tooltip label={run.title}>
          <strong className="truncate-row-title">{run.title}</strong>
        </Tooltip>
        <StatusBadge tone={st.tone} label={st.label} />
        <CopyPill
          label={run.run_id.slice(0, 8)}
          value={run.run_id}
          title={`点击复制完整任务 ID：${run.run_id}`}
        />
        <span className="toolbar-spacer" />
        {run.status === "running" ? (
          <ActionButton
            size="sm"
            variant="danger"
            busy={busyAction === "cancel"}
            onClick={() => {
              setBusyAction("cancel");
              onError(null);
              void actionApi
                .cancel(run.run_id)
                .catch((e) => onError(classifyError(e as Error)))
                .finally(() => setBusyAction(null));
            }}
          >
            取消任务
          </ActionButton>
        ) : null}
        {run.undoable && run.journal_id ? (
          <ActionButton
            size="sm"
            variant="ghost"
            title="按关联的预写式 Journal 逆序回滚本次任务"
            onClick={() => {
              setUndoError(null);
              setUndoConfirmOpen(true);
            }}
          >
            回滚
          </ActionButton>
        ) : run.journal_id ? (
          <ActionButton
            size="sm"
            variant="ghost"
            disabled
            disabledReason={
              run.status === "running"
                ? "任务仍在运行中，完成后方可按 Journal 回滚"
                : "关联的 Journal 记录已回滚或不包含可逆步骤"
            }
          >
            回滚
          </ActionButton>
        ) : null}
        {!isPopout ? (
          <ActionButton
            size="sm"
            variant="ghost"
            onClick={() => {
              onError(null);
              void actionApi.show(run.run_id).catch((e) => onError(classifyError(e as Error)));
            }}
          >
            弹出为独立窗口
          </ActionButton>
        ) : null}
      </div>

      <ConfirmDialog
        open={undoConfirmOpen && Boolean(run.undoable && run.journal_id)}
        danger
        title="回滚本次任务"
        items={run.journal_id ? [run.journal_id] : []}
        consequence="将按预写式 Journal 逆序撤销本次任务的每一步。"
        confirmLabel="逆序回滚"
        busy={busyAction === "rollback"}
        error={undoError}
        onConfirm={() => {
          const journalId = run.journal_id;
          if (!journalId) return;
          setBusyAction("rollback");
          setUndoError(null);
          onError(null);
          void berthApi
            .rollbackJournal(journalId)
            .then(() => setUndoConfirmOpen(false))
            .catch((e) => setUndoError(classifyError(e as Error)))
            .finally(() => setBusyAction(null));
        }}
        onCancel={() => {
          setUndoConfirmOpen(false);
          setUndoError(null);
        }}
      />

      {run.steps && run.steps.length > 0 ? (
        <div className="sunken-groove">
          {run.steps.map((step, i) => (
            <div key={step.id} className="groove-row">
              <Tooltip label={step.title.length > 32 ? `${i + 1}. ${step.title}` : undefined}>
                <span>
                  {step.status === "succeeded"
                    ? "✓"
                    : step.status === "running"
                      ? "◐"
                      : step.status === "failed"
                        ? "✗"
                        : step.status === "skipped"
                          ? "↷"
                          : "○"}{" "}
                  <strong>
                    {i + 1}. {step.title}
                  </strong>
                </span>
              </Tooltip>
              <span className="collection-note tabular-nums">
                {step.status === "skipped"
                  ? "沿用上次通过"
                  : step.duration_ms
                    ? `${(step.duration_ms / 1000).toFixed(1)}s`
                    : step.status}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {run.compact_error && run.compact_error.length > 0 ? (
        <div className="sunken-groove">
          <div className="groove-row">
            <strong>报错摘要</strong>
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() => {
                onError(null);
                void navigator.clipboard
                  .writeText((run.compact_error ?? []).join("\n"))
                  .then(() => {
                    setCopiedError(true);
                    window.setTimeout(() => setCopiedError(false), FEEDBACK_MS.copied);
                  })
                  .catch((e) => onError(classifyError(e as Error)));
              }}
            >
              {copiedError ? "已复制" : "复制精简报错"}
            </ActionButton>
          </div>
          <pre className="log-terminal">{run.compact_error.join("\n")}</pre>
        </div>
      ) : null}

      <div className="toolbar-row">
        <SearchField label="筛选输出" value={query} onChange={setQuery} placeholder="筛选日志关键词…" />
        <Switch label="自动跟随底部" checked={follow} onChange={setFollow} />
      </div>

      <pre ref={outputRef} className="log-terminal activity-output" tabIndex={0}>
        {filtered.length > 0
          ? filtered.map((l) => (l.stream === "stderr" ? `[stderr] ${l.text}` : l.text)).join("\n")
          : run.error || "等待实时日志推送…"}
      </pre>
    </div>
  );
}
