import { useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, currentToolSession, onDesktopEvent, type StructuredUIError } from "../../../api/client";
import type { TaskManagerSnapshot, TaskProcess } from "../../../api/actions";
import { formatBytes, formatShortRate } from "../../../api/viewModels";
import { useNav } from "../../../state/nav";
import { useMachine } from "../../../state/machine";
import { useSettingsStore } from "../../../state/settings";
import { useFeedback } from "../../../state/feedback";
import { AppIcon, CopyPill, HeatCell, TagPill } from "../../../ui/readouts";
import { DataTable, InfiniteSentinel, ToolbarSpacer, type DataTableColumn, type DataTableSort } from "../../../ui/data";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { SegmentedPicker } from "../../../ui/form";
import { EmptyState, FeedbackBanner, SkeletonRows, Tooltip } from "../../../ui/overlays";
import { PROCESS_TABLE_WIDTHS } from "../processUtils";
import { useNarrowWorkspace } from "../useNarrowWorkspace";
import {
  buildProcessTree,
  buildTaskRows,
  countRowsByScope,
  formatPct,
  sortTaskRows,
  type GroupMode,
  type ProcessScope,
  type SortColumn,
  type TaskTableRow,
} from "./taskManagerModel";
import { TaskManagerModals } from "./TaskManagerModals";
import { useI18n } from "../../../i18n";

function ownerLabel(row: TaskTableRow, t: ReturnType<typeof useI18n>["t"]): string {
  if (row.projectId) return row.proc.project || row.projectId;
  switch (row.category) {
    case "unregistered":
      return t("runtime.common.unregistered");
    case "docker":
      return "Docker";
    case "devtool":
      return t("runtime.tasks.catDevtool");
    case "system":
      return t("runtime.tasks.catSystem");
    default:
      return t("runtime.tasks.scopeApp");
  }
}

export function TaskManager({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useI18n();
  const navStore = useNav();
  const machineStore = useMachine();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const isMiniWindow = useMemo(
    () => !embedded && new URLSearchParams(window.location.search).get("view") === "task-manager",
    [embedded],
  );

  const [snapshot, setSnapshot] = useState<TaskManagerSnapshot>();
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [scope, setScope] = useState<ProcessScope>("dev");
  const [groupMode, setGroupMode] = useState<GroupMode>(isMiniWindow ? "process" : "project");
  const [sort, setSort] = useState<{ column: SortColumn; descending: boolean }>({ column: "cpu", descending: true });
  const [tableSort, setTableSort] = useState<DataTableSort>({ key: "cpu", dir: "desc" });
  const [resortTick, setResortTick] = useState(0);
  const [showAllRows, setShowAllRows] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(40);
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [collapsedTreeIds, setCollapsedTreeIds] = useState<Set<string>>(() => new Set());
  const [attributionTarget, setAttributionTarget] = useState("");
  const [confirmKill, setConfirmKill] = useState<TaskProcess | null>(null);
  const [killError, setKillError] = useState<StructuredUIError | null>(null);
  const [busyKillPid, setBusyKillPid] = useState<number | null>(null);
  const [lockProbeOpen, setLockProbeOpen] = useState(false);
  const [lockProbePath, setLockProbePath] = useState("");
  const narrowWorkspace = useNarrowWorkspace();

  const pausedRef = useRef(machineStore.processPaused);
  pausedRef.current = machineStore.processPaused;
  const demand = useRef(Promise.resolve());

  useEffect(() => {
    const session = currentToolSession();
    const owner = session ? `tool/${session}` : "main";
    let active = true;
    let receivedSnapshot = false;
    const setVisible = (visible: boolean) => {
      demand.current = demand.current
        .then(() => berthApi.setTaskManagerVisible(owner, visible))
        .catch((reason) => {
          if (active && visible) setError(classifyError(reason));
        });
    };
    const updateVisibility = () => setVisible(!document.hidden);
    const onSnapshot = (next: TaskManagerSnapshot) => {
      receivedSnapshot = true;
      if (pausedRef.current) return;
      setSnapshot(next);
      setError(null);
    };
    const stopSnapshots = onDesktopEvent<TaskManagerSnapshot>("tasks:changed", onSnapshot);
    document.addEventListener("visibilitychange", updateVisibility);
    updateVisibility();
    void berthApi
      .taskManager()
      .then((next) => {
        if (active && !receivedSnapshot) setSnapshot(next);
      })
      .catch((reason) => {
        if (active && !receivedSnapshot) setError(classifyError(reason));
      });
    return () => {
      active = false;
      stopSnapshots();
      document.removeEventListener("visibilitychange", updateVisibility);
      setVisible(false);
    };
  }, []);

  const unregisteredPids = useMemo(() => {
    const set = new Set<number>();
    for (const u of machineStore.runtime?.unregistered ?? []) set.add(u.identity.pid);
    return set;
  }, [machineStore.runtime?.unregistered]);

  const unregisteredPortMap = useMemo(() => {
    const map = new Map<number, number[]>();
    for (const u of machineStore.runtime?.unregistered ?? []) {
      if (u.ports.length > 0) map.set(u.identity.pid, u.ports);
    }
    return map;
  }, [machineStore.runtime?.unregistered]);

  const query = navStore.searchQuery.trim().toLowerCase();
  const processes = useMemo(() => snapshot?.processes ?? [], [snapshot?.processes]);
  const scopeCounts = useMemo(
    () => countRowsByScope(processes, query, unregisteredPids, unregisteredPortMap),
    [processes, query, unregisteredPids, unregisteredPortMap],
  );
  const rawRows = useMemo(
    () => buildTaskRows(processes, scope, query, unregisteredPids, unregisteredPortMap),
    [processes, scope, query, unregisteredPids, unregisteredPortMap],
  );

  const pinnedOrderRef = useRef<{ signature: string; keys: string[] }>({ signature: "", keys: [] });
  const orderSignature = `${scope}|${groupMode}|${sort.column}|${sort.descending ? "d" : "a"}|${query}|${resortTick}`;
  const orderedRows = useMemo(() => {
    if (machineStore.sortMode === "realtime") return rawRows;
    const byId = new Map(rawRows.map((row) => [row.id, row]));
    const prev = pinnedOrderRef.current;
    if (prev.signature !== orderSignature || prev.keys.length === 0) {
      const sorted = sortTaskRows(rawRows, sort);
      pinnedOrderRef.current = { signature: orderSignature, keys: sorted.map((row) => row.id) };
      return sorted;
    }
    const kept: TaskTableRow[] = [];
    const seen = new Set<string>();
    for (const key of prev.keys) {
      const hit = byId.get(key);
      if (hit) {
        kept.push(hit);
        seen.add(key);
      }
    }
    const added = sortTaskRows(rawRows.filter((row) => !seen.has(row.id)), sort);
    const merged = [...kept, ...added];
    pinnedOrderRef.current = { signature: orderSignature, keys: merged.map((row) => row.id) };
    return merged;
  }, [rawRows, sort, machineStore.sortMode, orderSignature]);

  const stableIndex = useMemo(() => new Map(orderedRows.map((row, index) => [row.id, index])), [orderedRows]);
  const treeBaseRows = useMemo(
    () => (groupMode === "tree" && machineStore.sortMode === "realtime" ? sortTaskRows(orderedRows, sort) : orderedRows),
    [groupMode, machineStore.sortMode, orderedRows, sort],
  );
  const treeView = useMemo(
    () => (groupMode === "tree" ? buildProcessTree(treeBaseRows, collapsedTreeIds) : null),
    [groupMode, treeBaseRows, collapsedTreeIds],
  );
  const effectiveRows = treeView ? treeView.rows : orderedRows;
  const treeIndex = useMemo(
    () => (treeView ? new Map(treeView.rows.map((row, index) => [row.id, index])) : null),
    [treeView],
  );
  const visibleRows = showAllRows ? effectiveRows.slice(0, visibleLimit) : effectiveRows.slice(0, 24);
  const groups = useMemo(() => {
    if (groupMode !== "project") return undefined;
    const keys: string[] = [];
    const labels = new Map<string, string>();
    const members = new Map<string, TaskTableRow[]>();
    for (const row of visibleRows) {
      if (!members.has(row.groupKey)) {
        keys.push(row.groupKey);
        labels.set(row.groupKey, row.groupLabel);
        members.set(row.groupKey, []);
      }
      members.get(row.groupKey)?.push(row);
    }
    return keys.map((key) => {
      const rows = members.get(key) ?? [];
      const cpu = rows.reduce((sum, row) => sum + (row.proc.cpu ?? 0), 0);
      const mem = rows.reduce((sum, row) => sum + (row.proc.memory ?? 0), 0);
      return {
        key,
        label: labels.get(key) ?? key,
        meta: `${formatPct(cpu)} · ${formatBytes(mem)}`,
        rowIds: rows.map((row) => row.id),
      };
    });
  }, [groupMode, visibleRows]);

  const onTableSortChange = (next: DataTableSort) => {
    setTableSort(next);
    const column = next.key === "memory" ? "memory" : next.key === "name" ? "name" : "cpu";
    setSort({ column, descending: next.dir === "desc" });
  };

  const killProcess = async (proc: TaskProcess) => {
    setBusyKillPid(proc.pid);
    setError(null);
    setKillError(null);
    try {
      const snap = await berthApi.stopUnregistered({
        pid: proc.pid,
        create_time: proc.created,
        exe: "",
        name: proc.name,
      });
      setConfirmKill(null);
      await machineStore.refreshRuntime(false, snap);
      await berthApi.refreshTaskManager().catch(() => undefined);
      feedbackStore.showToast(t("runtime.tasks.toastKilled", { name: proc.name, pid: proc.pid }));
    } catch (err) {
      setKillError(classifyError(err as Error));
    } finally {
      setBusyKillPid(null);
    }
  };

  const ignoreProcessName = async (name: string) => {
    setError(null);
    try {
      const next = Array.from(new Set([...settingsStore.ignoredPatterns, name]));
      await berthApi.setIgnoredPatterns(next);
      await machineStore.refreshRuntime(true);
      await settingsStore.refreshSync(false);
      feedbackStore.showToast(t("runtime.common.toastIgnoredRule", { label: name }));
    } catch (err) {
      setError(classifyError(err as Error));
    }
  };

  const openAttribution = (row: TaskTableRow) => {
    const next = `${row.proc.name} · PID ${row.proc.pid}`;
    setAttributionTarget((cur) => (cur === next ? "" : next));
  };

  const stableSortValue = (row: TaskTableRow) => {
    const index = stableIndex.get(row.id) ?? orderedRows.length;
    return tableSort.dir === "asc" ? index : -index;
  };
  const toggleTreeRow = (row: TaskTableRow) => {
    setCollapsedTreeIds((prev) => {
      const next = new Set(prev);
      if (next.has(row.id)) next.delete(row.id);
      else next.add(row.id);
      return next;
    });
  };

  const metricSortValue = (row: TaskTableRow, column: SortColumn) => {
    if (treeIndex) {
      const idx = treeIndex.get(row.id) ?? effectiveRows.length;
      return tableSort.dir === "asc" ? idx : -idx;
    }
    if (machineStore.sortMode === "stable") return stableSortValue(row);
    if (column === "name") return row.proc.name;
    if (column === "cpu") return row.proc.cpu ?? -1;
    return row.proc.memory ?? -1;
  };

  const columns: DataTableColumn<TaskTableRow>[] = [
    {
      key: "pid",
      header: "PID",
      width: PROCESS_TABLE_WIDTHS.pid,
      align: "right",
      mono: true,
      render: (row) => String(row.proc.pid),
    },
    {
      key: "name",
      header: t("runtime.tasks.colName"),
      width: PROCESS_TABLE_WIDTHS.name,
      sortValue: (row) => metricSortValue(row, "name"),
      render: (row) => (
        <Tooltip
          label={row.proc.name}
          details={[
            t("runtime.v2.tasks.tipOwner", { pid: row.proc.pid, owner: ownerLabel(row, t) }),
            t("runtime.v2.tasks.tipCpuMem", { cpu: formatPct(row.proc.cpu), mem: formatBytes(row.proc.memory) }),
            row.ports.length > 0 ? t("runtime.v2.tasks.tipPorts", { ports: row.ports.map((p) => `:${p}`).join(" ") }) : "",
            row.proc.cwd ? t("runtime.common.dirTooltip", { dir: row.proc.cwd }) : "",
            row.proc.cmd_hint ? t("runtime.common.cmdTooltip", { cmd: row.proc.cmd_hint }) : "",
          ].filter(Boolean)}
        >
          <span className="mc-proc-name">
            <AppIcon path={row.proc.exe_path} fallback={row.category === "docker" ? "layers" : "runtime"} size="sm" />
            <span className="mc-cell-main">{row.proc.name}</span>
          </span>
        </Tooltip>
      ),
    },
    {
      key: "cpu",
      header: "CPU",
      width: PROCESS_TABLE_WIDTHS.cpu,
      align: "right",
      mono: true,
      sortValue: (row) => metricSortValue(row, "cpu"),
      render: (row) => (
        <HeatCell
          value={row.proc.cpu != null && Number.isFinite(row.proc.cpu) ? row.proc.cpu.toFixed(1) : null}
          unit="%"
          intensityPct={row.proc.cpu}
        />
      ),
    },
    {
      key: "memory",
      header: t("runtime.common.memory"),
      width: PROCESS_TABLE_WIDTHS.memory,
      align: "right",
      mono: true,
      sortValue: (row) => metricSortValue(row, "memory"),
      render: (row) => (
        <HeatCell
          value={row.proc.memory != null && Number.isFinite(row.proc.memory) ? formatBytes(row.proc.memory) : null}
          intensityPct={row.proc.memory != null && Number.isFinite(row.proc.memory) ? Math.min(100, (row.proc.memory / (4 * 1024 ** 3)) * 100) : undefined}
        />
      ),
    },
    {
      key: "ports",
      header: t("runtime.common.port"),
      width: PROCESS_TABLE_WIDTHS.ports,
      align: "right",
      mono: true,
      render: (row) =>
        row.ports.length > 0 ? (
          <CopyPill
            label={`:${row.ports[0]}${row.ports.length > 1 ? ` +${row.ports.length - 1}` : ""}`}
            value={`http://localhost:${row.ports[0]}`}
            onActivate={() =>
              void berthApi.openLocalURL(row.ports[0]).catch((err) => setError(classifyError(err as Error)))
            }
          />
        ) : (
          "—"
        ),
    },
    {
      key: "owner",
      header: t("runtime.tasks.colProject"),
      width: PROCESS_TABLE_WIDTHS.owner,
      render: (row) =>
        row.category === "unregistered" ? <TagPill label={t("runtime.common.unregistered")} tone="danger" /> : <span className="mc-cell-sub">{ownerLabel(row, t)}</span>,
    },
    { key: "actions", header: "", width: PROCESS_TABLE_WIDTHS.actions, render: () => null },
  ];

  const tableColumns = narrowWorkspace && !isMiniWindow
    ? columns
        .filter((column) => column.key !== "owner")
        .map((column) => ({
          ...column,
          width: column.key === "name" ? "181px" : column.key === "actions" ? "71px" : column.width,
        }))
    : columns;

  const copyField = (text: string, toast: string) => {
    void navigator.clipboard.writeText(text).then(() => feedbackStore.showToast(toast)).catch(() => undefined);
  };

  const contextMenu = (rows: TaskTableRow[]) => {
    const row = rows[0];
    if (!row) return [];
    const lockTarget = row.proc.cwd || row.proc.exe_path || "";
    return [
      ...(row.projectId
        ? [{ label: t("runtime.tasks.menuOpenProject"), action: () => navStore.navigate({ workspace: "projects", openProjectId: row.projectId }) }]
        : []),
      ...(!isMiniWindow ? [{ label: t("runtime.tasks.menuAttribute"), action: () => openAttribution(row) }] : []),
      ...(lockTarget
        ? [{ label: t("runtime.v2.locks.menuInspectPath"), action: () => { setLockProbePath(lockTarget); setLockProbeOpen(true); } }]
        : []),
      { label: t("runtime.machine.menuIgnoreProc"), action: () => void ignoreProcessName(row.proc.name) },
      { label: t("runtime.tasks.menuCopyName", { name: row.proc.name }), dividerBefore: true, action: () => copyField(row.proc.name, t("runtime.tasks.toastCopiedName", { name: row.proc.name })) },
      { label: t("runtime.common.copyPidLabel", { pid: row.proc.pid }), action: () => copyField(String(row.proc.pid), t("runtime.common.toastCopiedPid", { pid: row.proc.pid })) },
      { label: t("runtime.dialog.killProcTitle"), danger: true, dividerBefore: true, action: () => setConfirmKill(row.proc) },
    ];
  };

  const rowActions = (row: TaskTableRow) => (
    <>
      {!isMiniWindow ? <IconButton icon="link" label={t("runtime.v2.tasks.setAttrLabel", { name: row.proc.name })} onClick={() => openAttribution(row)} /> : null}
      <IconButton
        icon="stop"
        label={t("runtime.v2.tasks.killNamedPid", { name: row.proc.name, pid: row.proc.pid })}
        busy={busyKillPid === row.proc.pid}
        onClick={() => setConfirmKill(row.proc)}
      />
    </>
  );

  const table = (
    <DataTable
      columns={isMiniWindow ? columns.filter((col) => col.key !== "owner" && col.key !== "actions") : tableColumns}
      rows={visibleRows}
      getRowId={(row) => row.id}
      groups={groups}
      selectedIds={selectedRowId ? [selectedRowId] : []}
      onSelectionChange={(ids) => setSelectedRowId(ids[ids.length - 1] ?? null)}
      selectionMode="single"
      sort={tableSort}
      onSortChange={onTableSortChange}
      rowActions={isMiniWindow ? undefined : rowActions}
      contextMenu={contextMenu}
      compact={isMiniWindow}
      tree={treeView ? {
        columnKey: "name",
        getDepth: (row) => treeView.depthById.get(row.id) ?? 0,
        hasChildren: (row) => treeView.hasChildrenById.has(row.id),
        isExpanded: (row) => !collapsedTreeIds.has(row.id),
        onToggleExpand: toggleTreeRow,
      } : undefined}
      empty={snapshot ? <EmptyState summary={t("runtime.tasks.emptyMatched")} /> : <SkeletonRows rows={3} />}
      ariaLabel={t("runtime.v2.tasks.tableAria")}
    />
  );

  const controls = (
    <>
      <SegmentedPicker
        ariaLabel={t("runtime.tasks.scopeAria")}
        size="sm"
        value={scope}
        onChange={(next) => {
          setScope(next);
          setShowAllRows(false);
        }}
        options={[
          { value: "dev", label: t("runtime.tasks.scopeDev"), count: scopeCounts.dev },
          { value: "app", label: t("runtime.tasks.scopeApp"), count: scopeCounts.app },
          { value: "system", label: t("runtime.tasks.scopeSystem"), count: scopeCounts.system },
          { value: "all", label: t("runtime.common.all"), count: scopeCounts.all },
        ]}
      />
      {!isMiniWindow ? (
        <SegmentedPicker
          ariaLabel={t("runtime.tasks.groupModeAria")}
          size="sm"
          value={groupMode}
          onChange={setGroupMode}
          options={[
            { value: "project", label: t("runtime.tasks.groupByProject") },
            { value: "tree", label: t("runtime.v2.tasks.groupByTree") },
            { value: "process", label: t("runtime.tasks.groupByProcess") },
          ]}
        />
      ) : null}
      <ToolbarSpacer />
      {!isMiniWindow ? (
        <span className="mc-sort-mode-wrap">
        <SegmentedPicker
          ariaLabel={t("runtime.tasks.sortModeAria")}
          size="sm"
          value={machineStore.sortMode}
          onChange={machineStore.setSortMode}
          options={[
            { value: "stable", label: t("runtime.tasks.sortStable") },
            { value: "realtime", label: t("runtime.tasks.sortRealtime") },
          ]}
        />
        </span>
      ) : null}
      {machineStore.sortMode === "stable" ? (
        <span className="mc-resort-wrap"><ActionButton size="sm" variant="ghost" onClick={() => setResortTick((tick) => tick + 1)}>
          {t("runtime.tasks.resort")}
        </ActionButton></span>
      ) : null}
      {!isMiniWindow ? (
        <ActionButton
          size="sm"
          variant="ghost"
          icon="lock"
          onClick={() => {
            setLockProbePath("");
            setLockProbeOpen(true);
          }}
        >
          {t("runtime.v2.locks.triggerBtn")}
        </ActionButton>
      ) : null}
      {machineStore.processPaused ? <TagPill tone="warn" label={t("runtime.tasks.samplingPaused")} /> : null}
      <IconButton
        icon={machineStore.processPaused ? "play" : "pause"}
        label={machineStore.processPaused ? t("runtime.tasks.continueSampling") : t("runtime.tasks.pauseSampling")}
        pressed={machineStore.processPaused}
        onClick={() => machineStore.setProcessPaused(!machineStore.processPaused)}
      />
    </>
  );

  const footer = (
    <>
      {showAllRows ? (
        <InfiniteSentinel
          hasMore={effectiveRows.length > visibleLimit}
          onLoadMore={() => setVisibleLimit((n) => n + 40)}
          label={t("runtime.tasks.loadMore", { shown: Math.min(visibleLimit, effectiveRows.length), total: effectiveRows.length })}
        />
      ) : null}
      {effectiveRows.length > 24 ? (
        <div className="mc-table-foot">
          <span className="mc-table-count tabular-nums">{t("runtime.v2.tasks.shownCount", { shown: visibleRows.length, total: effectiveRows.length })}</span>
          <ActionButton
            size="sm"
            variant="ghost"
            onClick={() => {
              setShowAllRows((v) => !v);
              setVisibleLimit(40);
            }}
          >
            {showAllRows ? t("runtime.v2.tasks.showTop24") : t("runtime.v2.ports.expandAllCount", { count: effectiveRows.length })}
          </ActionButton>
        </div>
      ) : null}
    </>
  );

  const modals = (
    <TaskManagerModals
      showAttribution={!isMiniWindow}
      attributionTarget={attributionTarget}
      onCloseAttribution={() => setAttributionTarget("")}
      confirmKill={confirmKill}
      busyKillPid={busyKillPid}
      killError={killError}
      onConfirmKill={(proc) => void killProcess(proc)}
      onCancelKill={() => {
        setConfirmKill(null);
        setKillError(null);
      }}
      lockProbeOpen={lockProbeOpen}
      lockProbePath={lockProbePath}
      onCloseLockProbe={() => setLockProbeOpen(false)}
      onUnlocked={() => void berthApi.refreshTaskManager().catch(() => undefined)}
    />
  );

  if (isMiniWindow) {
    return (
      <div className="mc-task-mini">
        <FeedbackBanner error={error} onDismiss={() => setError(null)} />
        <div className="mc-task-mini-strip">
          <span className="tabular-nums">CPU <strong>{snapshot ? `${Math.round(snapshot.cpu_pct)}%` : t("runtime.common.unknown")}</strong></span>
          <span className="tabular-nums">{t("runtime.common.memory")} <strong>{snapshot ? `${Math.round(snapshot.mem_pct)}%` : t("runtime.common.unknown")}</strong></span>
          <span className="tabular-nums">{t("runtime.tasks.diskShort")} <strong>{snapshot ? `${formatShortRate(snapshot.disk_read_bps + snapshot.disk_write_bps)}/s` : t("runtime.common.unknown")}</strong></span>
          <span className="tabular-nums">{t("runtime.tasks.netShort")} <strong>{snapshot ? `↓${formatShortRate(snapshot.net_rx_bps)} ↑${formatShortRate(snapshot.net_tx_bps)}` : t("runtime.common.unknown")}</strong></span>
        </div>
        <div className="mc-task-mini-toolbar">{controls}</div>
        {table}
        {footer}
        {modals}
      </div>
    );
  }

  return (
    <section className="mc-task-section" aria-label={t("runtime.common.process")}>
      <div className="mc-task-toolbar">{controls}</div>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      {table}
      {footer}
      {modals}
    </section>
  );
}
