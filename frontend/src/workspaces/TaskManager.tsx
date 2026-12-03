import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { berthApi, classifyError, currentToolSession, onDesktopEvent, type StructuredUIError } from "../api/client";
import type { TaskManagerSnapshot, TaskProcess, TaskProcessCategory } from "../api/actions";
import { formatBytes, formatShortRate } from "../api/viewModels";
import { t, useI18n } from "../i18n";
import { useBerthStore } from "../state/BerthStore";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "../ui/AnchoredMenu";
import { CopyPill } from "../ui/CopyPill";
import { InfiniteSentinel } from "../ui/VirtualList";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  FilterChipBar,
  IconButton,
  SegmentedPicker,
  SkeletonRows,
  SurfacePanel,
} from "../ui/primitives";
import { MorphIcon } from "../ui/MorphIcon";
import { AttributionEditor } from "./AttributionEditor";

type SortColumn = "name" | "cpu" | "memory";
type ProcessScope = "dev" | "app" | "system" | "all";
type GroupMode = "project" | "process";

const SYSTEM_PROC_RE =
  /^(system|registry|idle|memory compression|smss|csrss|wininit|winlogon|services|lsass|svchost|dwm|fontdrvhost|sihost|taskhostw|conhost|runtimebroker|searchhost|searchindexer|msmpeng|spoolsv|ctfmon|audiodg|wmiprvse|dllhost|dashost|shellexperiencehost|startmenuexperiencehost|securityhealthservice|smartscreen|wlanext|lsaiso|nissrv|sgrmbroker|unsecapp|trustedinstaller|tiworker|msedgewebview2)(\.exe)?$/i;
const DOCKER_PROC_RE = /^(vmmem|vmmemwsl|com\.docker|docker|dockerd|containerd|wslservice|wslhost)/i;
const DEVTOOL_PROC_RE =
  /^(code|cursor|zed|goland|idea64|idea|webstorm|pycharm|clion|rider|datagrip|pwsh|powershell|windowsterminal|wt|cmd|bash|zsh|fish|mintty|wezterm|alacritty|kitty|gopls|tsserver|esbuild|node|go|python|python3|rustc|cargo|java|javac|gradle|kotlin|vite|pnpm|npm|yarn|bun|deno|git|ssh|ssh-agent|claude|codex|copilot|opencode|wails|air|dlv|clangd|pyright|ruff|biome)(\.exe)?$/i;

function resolveCategory(proc: TaskProcess, unregisteredPids: ReadonlySet<number>): TaskProcessCategory {
  if (proc.category) return proc.category;
  if (unregisteredPids.has(proc.pid)) return "unregistered";
  if (proc.project_id) return "project";
  if (DOCKER_PROC_RE.test(proc.name)) return "docker";
  if (SYSTEM_PROC_RE.test(proc.name)) return "system";
  if (DEVTOOL_PROC_RE.test(proc.name)) return "devtool";
  return "app";
}

function matchesScope(category: TaskProcessCategory, scope: ProcessScope): boolean {
  if (scope === "all") return true;
  if (scope === "dev") {
    return category === "project" || category === "unregistered" || category === "docker" || category === "devtool";
  }
  if (scope === "app") return category === "app";
  return category === "system";
}

interface ProcessRowGroup {
  id: string;
  label: string;
  projectLabel: string;
  projectId?: string;
  category: TaskProcessCategory;
  children: TaskProcess[];
  first: TaskProcess;
  cpu: number | undefined;
  memory: number | undefined;
  ports: number[];
}

function sumMetric(rows: TaskProcess[], key: "cpu" | "memory"): number | undefined {
  let sum: number | undefined;
  for (const row of rows) {
    const val = row[key];
    if (val !== undefined && Number.isFinite(val)) sum = (sum ?? 0) + val;
  }
  return sum;
}

function formatPct(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(1)}%`;
}

function sortRows(rows: ProcessRowGroup[], sort: { column: SortColumn; descending: boolean }): ProcessRowGroup[] {
  return [...rows].sort((a, b) => {
    const diff =
      sort.column === "name"
        ? a.label.localeCompare(b.label)
        : (a[sort.column] ?? -1) - (b[sort.column] ?? -1);
    if (diff !== 0) return sort.descending ? -diff : diff;
    return a.id.localeCompare(b.id);
  });
}

function buildRows(
  processes: TaskProcess[],
  groupMode: GroupMode,
  scope: ProcessScope,
  query: string,
  unregisteredPids: ReadonlySet<number>,
  unregisteredPortMap: ReadonlyMap<number, number[]>,
): ProcessRowGroup[] {
  const groups = new Map<string, { category: TaskProcessCategory; items: TaskProcess[] }>();
  for (const proc of processes) {
    const category = resolveCategory(proc, unregisteredPids);
    if (!matchesScope(category, scope)) continue;
    if (
      query &&
      ![proc.name, proc.project, proc.project_id, proc.cmd_hint, String(proc.pid)].some((v) =>
        v?.toLowerCase().includes(query),
      )
    ) {
      continue;
    }

    let id: string;
    if (groupMode === "process") {
      id = `pid:${proc.pid}/${proc.created}`;
    } else if (proc.project_id) {
      id = `proj:${proc.project_id}`;
    } else if (category === "docker") {
      id = "cat:docker";
    } else {
      id = `name:${category}:${proc.name.toLowerCase()}`;
    }

    const existing = groups.get(id);
    if (existing) {
      existing.items.push(proc);
      if (category === "unregistered") existing.category = "unregistered";
    } else {
      groups.set(id, { category, items: [proc] });
    }
  }

  const out: ProcessRowGroup[] = [];
  for (const [id, entry] of groups) {
    const { items, category } = entry;
    const first = items[0];
    const portsSet = new Set<number>();
    for (const item of items) {
      for (const p of item.ports ?? []) portsSet.add(p);
      for (const p of unregisteredPortMap.get(item.pid) ?? []) portsSet.add(p);
    }
    const ports = [...portsSet].sort((a, b) => a - b);
    const projectId = items.find((i) => i.project_id)?.project_id;
    const projectName = items.find((i) => i.project)?.project || projectId || "";

    let label: string;
    if (groupMode === "project" && projectId) {
      label = items.length > 1 ? t("runtime.tasks.groupProcesses", { name: projectName, count: items.length }) : first.name;
    } else if (groupMode === "project" && category === "docker") {
      label = items.length > 1 ? t("runtime.tasks.dockerWslGroup", { count: items.length }) : first.name;
    } else if (items.length > 1) {
      label = `${first.name} × ${items.length}`;
    } else {
      label = first.name;
    }

    const projectLabel = projectName
      ? projectName
      : category === "unregistered"
        ? t("runtime.common.unregistered")
        : category === "docker"
          ? "Docker"
          : category === "devtool"
            ? t("runtime.tasks.catDevtool")
            : category === "system"
              ? t("runtime.tasks.catSystem")
              : "—";

    out.push({
      id,
      label,
      projectLabel,
      projectId,
      category,
      children: items,
      first,
      cpu: sumMetric(items, "cpu"),
      memory: sumMetric(items, "memory"),
      ports,
    });
  }
  return out;
}

export function TaskManager({ embedded = false }: { embedded?: boolean } = {}) {
  const { t: tr, locale } = useI18n();
  const store = useBerthStore();
  const isMiniWindow = useMemo(
    () => !embedded && new URLSearchParams(window.location.search).get("view") === "task-manager",
    [embedded],
  );

  const [snapshot, setSnapshot] = useState<TaskManagerSnapshot>();
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [scope, setScope] = useState<ProcessScope>("dev");
  const [groupMode, setGroupMode] = useState<GroupMode>(isMiniWindow ? "process" : "project");
  const [sort, setSort] = useState<{ column: SortColumn; descending: boolean }>({ column: "cpu", descending: true });
  const [resortTick, setResortTick] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [showAllRows, setShowAllRows] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(40);
  const [attributionTarget, setAttributionTarget] = useState("");
  const [confirmKill, setConfirmKill] = useState<{ proc: TaskProcess; child?: boolean } | null>(null);
  const [killError, setKillError] = useState<StructuredUIError | null>(null);
  const [busyKillPid, setBusyKillPid] = useState<number | null>(null);
  const [procMenu, setProcMenu] = useState<{
    rowId: string;
    proc: TaskProcess;
    projectId?: string;
    anchor: MenuAnchorPoint;
  } | null>(null);

  const pausedRef = useRef(store.processPaused);
  pausedRef.current = store.processPaused;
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
    for (const u of store.runtime?.unregistered ?? []) set.add(u.identity.pid);
    return set;
  }, [store.runtime?.unregistered]);

  const unregisteredPortMap = useMemo(() => {
    const map = new Map<number, number[]>();
    for (const u of store.runtime?.unregistered ?? []) {
      if (u.ports.length > 0) map.set(u.identity.pid, u.ports);
    }
    return map;
  }, [store.runtime?.unregistered]);

  const query = store.searchQuery.trim().toLowerCase();
  const processes = useMemo(() => snapshot?.processes ?? [], [snapshot?.processes]);

  const scopeCounts = useMemo(() => {
    return {
      dev: buildRows(processes, groupMode, "dev", query, unregisteredPids, unregisteredPortMap).length,
      app: buildRows(processes, groupMode, "app", query, unregisteredPids, unregisteredPortMap).length,
      system: buildRows(processes, groupMode, "system", query, unregisteredPids, unregisteredPortMap).length,
      all: buildRows(processes, groupMode, "all", query, unregisteredPids, unregisteredPortMap).length,
    };
  }, [processes, groupMode, query, unregisteredPids, unregisteredPortMap, locale]);

  const rawRows = useMemo(
    () => buildRows(processes, groupMode, scope, query, unregisteredPids, unregisteredPortMap),
    [processes, groupMode, scope, query, unregisteredPids, unregisteredPortMap, locale],
  );

  // 稳定防跳行排序：在 stable 模式下锁定已有 rowId 的上下位置，仅原地刷新指标数值
  const pinnedOrderRef = useRef<{ signature: string; keys: string[] }>({ signature: "", keys: [] });
  const orderSignature = `${scope}|${groupMode}|${sort.column}|${sort.descending ? "d" : "a"}|${query}|${resortTick}`;

  const orderedRows = useMemo(() => {
    if (store.sortMode === "realtime") {
      const sorted = sortRows(rawRows, sort);
      pinnedOrderRef.current = { signature: orderSignature, keys: sorted.map((r) => r.id) };
      return sorted;
    }

    const byId = new Map(rawRows.map((r) => [r.id, r]));
    const prev = pinnedOrderRef.current;
    if (prev.signature !== orderSignature || prev.keys.length === 0) {
      const sorted = sortRows(rawRows, sort);
      pinnedOrderRef.current = { signature: orderSignature, keys: sorted.map((r) => r.id) };
      return sorted;
    }

    const kept: ProcessRowGroup[] = [];
    const seen = new Set<string>();
    for (const key of prev.keys) {
      const hit = byId.get(key);
      if (hit) {
        kept.push(hit);
        seen.add(key);
      }
    }
    const added = sortRows(
      rawRows.filter((r) => !seen.has(r.id)),
      sort,
    );
    const merged = [...kept, ...added];
    pinnedOrderRef.current = { signature: orderSignature, keys: merged.map((r) => r.id) };
    return merged;
  }, [rawRows, sort, store.sortMode, orderSignature]);

  const chooseSort = (column: SortColumn) => {
    setSort((prior) => ({
      column,
      descending: prior.column === column ? !prior.descending : column !== "name",
    }));
  };

  const triggerResort = () => {
    setResortTick((t) => t + 1);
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
      await store.refreshRuntime(false, snap);
      await berthApi.refreshTaskManager().catch(() => undefined);
      store.showToast(tr("runtime.tasks.toastKilled", { name: proc.name, pid: proc.pid }));
    } catch (err) {
      const failure = classifyError(err as Error);
      setKillError(failure);
    } finally {
      setBusyKillPid(null);
    }
  };

  const ignoreProcessName = async (name: string) => {
    setError(null);
    try {
      const next = Array.from(new Set([...store.ignoredPatterns, name]));
      await berthApi.setIgnoredPatterns(next);
      await store.refreshRuntime(true);
      await store.refreshSync(false);
      store.showToast(tr("runtime.common.toastIgnoredRule", { label: name }));
    } catch (err) {
      setError(classifyError(err as Error));
    }
  };

  const openProcMenu = (
    event: MouseEvent<HTMLElement>,
    rowId: string,
    proc: TaskProcess,
    projectId?: string,
  ) => {
    event.preventDefault();
    setProcMenu({ rowId, proc, projectId, anchor: menuAnchor(event) });
  };

  const renderProcContextMenu = () =>
    procMenu ? (
      <AnchoredMenu
        anchor={procMenu.anchor}
        label={tr("runtime.machine.procMenuLabel", { label: procMenu.proc.name })}
        onClose={() => setProcMenu(null)}
        items={[
          ...(procMenu.projectId
            ? [
                {
                  label: tr("runtime.tasks.menuOpenProject"),
                  action: () => store.navigate({ workspace: "projects", openProjectId: procMenu.projectId }),
                },
              ]
            : []),
          ...(!isMiniWindow
            ? [
                {
                  label: tr("runtime.tasks.menuAttribute"),
                  action: () => setAttributionTarget(`${procMenu.proc.name} · PID ${procMenu.proc.pid}`),
                },
              ]
            : []),
          {
            label: tr("runtime.machine.menuIgnoreProc"),
            action: () => void ignoreProcessName(procMenu.proc.name),
          },
          {
            label: tr("runtime.tasks.menuCopyName", { name: procMenu.proc.name }),
            dividerBefore: true,
            action: () => {
              void navigator.clipboard
                .writeText(procMenu.proc.name)
                .then(() => store.showToast(tr("runtime.tasks.toastCopiedName", { name: procMenu.proc.name })))
                .catch(() => undefined);
            },
          },
          {
            label: tr("runtime.common.copyPidLabel", { pid: procMenu.proc.pid }),
            action: () => {
              void navigator.clipboard
                .writeText(String(procMenu.proc.pid))
                .then(() => store.showToast(tr("runtime.common.toastCopiedPid", { pid: procMenu.proc.pid })))
                .catch(() => undefined);
            },
          },
          {
            label: tr("runtime.machine.menuStopProc"),
            danger: true,
            dividerBefore: true,
            action: () => {
              setConfirmKill({ proc: procMenu.proc, child: procMenu.rowId.includes(":child:") });
            },
          },
        ]}
      />
    ) : null;

  const confirmKillDialog = (
    <ConfirmDialog
      open={Boolean(confirmKill)}
      danger
      title={confirmKill?.child ? tr("runtime.tasks.killChildTitle") : tr("runtime.dialog.killProcTitle")}
      items={confirmKill ? [`${confirmKill.proc.name} (PID ${confirmKill.proc.pid})`] : []}
      consequence={
        confirmKill?.child ? tr("runtime.tasks.killChildConsequence") : tr("runtime.dialog.killProcConsequence")
      }
      confirmLabel={tr("runtime.dialog.killProcTitle")}
      busy={Boolean(confirmKill) && busyKillPid === confirmKill?.proc.pid}
      error={killError}
      onConfirm={() => {
        if (confirmKill) void killProcess(confirmKill.proc);
      }}
      onCancel={() => {
        setConfirmKill(null);
        setKillError(null);
      }}
    />
  );

  const visibleRows = showAllRows ? orderedRows.slice(0, visibleLimit) : orderedRows.slice(0, 12);

  if (isMiniWindow) {
    return (
      <div className="workspace-stack">
        <FeedbackBanner error={error} onDismiss={() => setError(null)} />
        <div className="task-mini-strip">
          <span className="tabular-nums">
            CPU <strong>{snapshot ? `${Math.round(snapshot.cpu_pct)}%` : "—"}</strong>
          </span>
          <span className="tabular-nums">
            {tr("runtime.common.memory")} <strong>{snapshot ? `${Math.round(snapshot.mem_pct)}%` : "—"}</strong>
          </span>
          <span className="tabular-nums">
            {tr("runtime.tasks.diskShort")} <strong>{snapshot ? `${formatShortRate(snapshot.disk_read_bps + snapshot.disk_write_bps)}/s` : "—"}</strong>
          </span>
          <span className="tabular-nums">
            {tr("runtime.tasks.netShort")} <strong>{snapshot ? `↓${formatShortRate(snapshot.net_rx_bps)} ↑${formatShortRate(snapshot.net_tx_bps)}` : "—"}</strong>
          </span>
          <span className="toolbar-spacer" />
          <IconButton
            icon={store.processPaused ? "play" : "pause"}
            label={store.processPaused ? tr("runtime.tasks.resumeSampling") : tr("runtime.tasks.pauseSampling")}
            onClick={() => store.setProcessPaused(!store.processPaused)}
          />
          {store.sortMode === "stable" ? (
            <ActionButton size="sm" variant="ghost" onClick={triggerResort}>
              {tr("runtime.tasks.resort")}
            </ActionButton>
          ) : null}
        </div>
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>{tr("runtime.common.process")}</th>
                <th>{tr("runtime.common.project")}</th>
                <th className="col-num">
                  <button
                    type="button"
                    className="table-sort-btn ctrl-focus"
                    data-active={sort.column === "cpu" ? "true" : undefined}
                    onClick={() => chooseSort("cpu")}
                  >
                    CPU
                  </button>
                </th>
                <th className="col-num">
                  <button
                    type="button"
                    className="table-sort-btn ctrl-focus"
                    data-active={sort.column === "memory" ? "true" : undefined}
                    onClick={() => chooseSort("memory")}
                  >
                    {tr("runtime.common.memory")}
                  </button>
                </th>
                <th className="col-num">{tr("runtime.common.port")}</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => (
                <tr key={row.id} onContextMenu={(e) => openProcMenu(e, row.id, row.first, row.projectId)}>
                  <td>
                    <span className="table-cell-primary">
                      <span>{row.label}</span>
                      {row.children.length === 1 ? <small className="collection-note tabular-nums">{row.first.pid}</small> : null}
                    </span>
                  </td>
                  <td>
                    {row.category === "unregistered" ? (
                      <span className="tag-pill" data-tone="danger">{tr("runtime.common.unregistered")}</span>
                    ) : (
                      <span className="collection-note">{row.projectLabel}</span>
                    )}
                  </td>
                  <td className="col-num">{formatPct(row.cpu)}</td>
                  <td className="col-num">{formatBytes(row.memory)}</td>
                  <td className="col-num">
                    {row.ports.length > 0 ? (
                      <span className="table-row-actions">
                        {row.ports.slice(0, 2).map((port) => (
                          <CopyPill
                            key={port}
                            label={`:${port}`}
                            value={`http://localhost:${port}`}
                            onActivate={() =>
                              void berthApi
                                .openLocalURL(port)
                                .catch((err) => setError(classifyError(err as Error)))
                            }
                          />
                        ))}
                      </span>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {orderedRows.length === 0 ? (
            snapshot ? <EmptyState summary={tr("runtime.tasks.emptyActive")} /> : <SkeletonRows rows={3} />
          ) : null}
          {orderedRows.length > 12 ? (
            <div className="table-foot-row">
              <ActionButton size="sm" variant="ghost" onClick={() => setShowAllRows((v) => !v)}>
                {showAllRows ? tr("runtime.common.collapse") : tr("runtime.tasks.showAllItems", { count: orderedRows.length })}
              </ActionButton>
            </div>
          ) : null}
        </div>
        {renderProcContextMenu()}
        {confirmKillDialog}
      </div>
    );
  }

  return (
    <SurfacePanel
      title={tr("runtime.tasks.panelTitle")}
      meta={store.processPaused ? tr("runtime.tasks.samplingPaused") : undefined}
      actions={
        <>
          <SegmentedPicker
            ariaLabel={tr("runtime.tasks.groupModeAria")}
            value={groupMode}
            onChange={(next) => {
              setGroupMode(next);
              setExpanded(new Set());
            }}
            options={[
              { value: "project", label: tr("runtime.tasks.groupByProject") },
              { value: "process", label: tr("runtime.tasks.groupByProcess") },
            ]}
          />
          <SegmentedPicker
            ariaLabel={tr("runtime.tasks.sortModeAria")}
            value={store.sortMode}
            onChange={store.setSortMode}
            options={[
              { value: "stable", label: tr("runtime.tasks.sortStable") },
              { value: "realtime", label: tr("runtime.tasks.sortRealtime") },
            ]}
          />
          {store.sortMode === "stable" ? (
            <ActionButton size="sm" variant="ghost" icon="refresh" onClick={triggerResort}>
              {tr("runtime.tasks.resort")}
            </ActionButton>
          ) : null}
          <IconButton
            icon={store.processPaused ? "play" : "pause"}
            label={store.processPaused ? tr("runtime.tasks.continueSampling") : tr("runtime.tasks.pauseSampling")}
            onClick={() => store.setProcessPaused(!store.processPaused)}
          />
        </>
      }
      flush
    >
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />

      <div className="task-head-bar">
        <FilterChipBar<ProcessScope>
          ariaLabel={tr("runtime.tasks.scopeAria")}
          value={scope}
          onChange={(next) => {
            setScope(next);
            setShowAllRows(false);
          }}
          items={[
            { value: "dev", label: tr("runtime.tasks.scopeDev"), count: scopeCounts.dev },
            { value: "app", label: tr("runtime.tasks.scopeApp"), count: scopeCounts.app },
            { value: "system", label: tr("runtime.tasks.scopeSystem"), count: scopeCounts.system },
            { value: "all", label: tr("runtime.common.all"), count: scopeCounts.all },
          ]}
        />
        <span className="toolbar-spacer" />
        <span className="collection-note tabular-nums">
          {groupMode === "project"
            ? tr("runtime.tasks.countGroups", { count: orderedRows.length })
            : tr("runtime.tasks.countProcesses", { count: orderedRows.length })}
        </span>
      </div>

      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th aria-sort={sort.column === "name" ? (sort.descending ? "descending" : "ascending") : "none"}>
                <button
                  type="button"
                  className="table-sort-btn ctrl-focus"
                  data-active={sort.column === "name" ? "true" : undefined}
                  onClick={() => chooseSort("name")}
                >
                  {tr("runtime.tasks.colName")}
                </button>
              </th>
              <th>{tr("runtime.tasks.colProject")}</th>
              <th className="col-num" aria-sort={sort.column === "cpu" ? (sort.descending ? "descending" : "ascending") : "none"}>
                <button
                  type="button"
                  className="table-sort-btn ctrl-focus"
                  data-active={sort.column === "cpu" ? "true" : undefined}
                  onClick={() => chooseSort("cpu")}
                >
                  CPU
                </button>
              </th>
              <th className="col-num" aria-sort={sort.column === "memory" ? (sort.descending ? "descending" : "ascending") : "none"}>
                <button
                  type="button"
                  className="table-sort-btn ctrl-focus"
                  data-active={sort.column === "memory" ? "true" : undefined}
                  onClick={() => chooseSort("memory")}
                >
                  {tr("runtime.common.memory")}
                </button>
              </th>
              <th className="col-actions">{tr("runtime.common.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row) => {
              const canExpand = row.children.length > 1 || Boolean(row.first.cmd_hint || row.ports.length > 0);
              const isOpen = expanded.has(row.id);

              return (
                <Fragment key={row.id}>
                  <tr onContextMenu={(e) => openProcMenu(e, row.id, row.first, row.projectId)}>
                    <td>
                      {canExpand ? (
                        <span className="table-cell-primary">
                          <button
                            type="button"
                            className="table-expand-btn ctrl-focus"
                            aria-expanded={isOpen}
                            onClick={() =>
                              setExpanded((cur) => {
                                const next = new Set(cur);
                                if (next.has(row.id)) next.delete(row.id);
                                else next.add(row.id);
                                return next;
                              })
                            }
                          >
                            <MorphIcon name={isOpen ? "chevron-down" : "chevron-right"} />
                            <span>{row.label}</span>
                          </button>
                          {row.ports.length > 0 ? (
                            <CopyPill
                              label={`:${row.ports[0]}${row.ports.length > 1 ? ` +${row.ports.length - 1}` : ""}`}
                              value={`http://localhost:${row.ports[0]}`}
                              onActivate={() =>
                                void berthApi
                                  .openLocalURL(row.ports[0])
                                  .catch((err) => setError(classifyError(err as Error)))
                              }
                            />
                          ) : null}
                        </span>
                      ) : (
                        <span className="table-cell-primary">
                          <span>{row.label}</span>
                          <small className="collection-note tabular-nums">PID {row.first.pid}</small>
                        </span>
                      )}
                    </td>
                    <td>
                      {row.projectId ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => store.navigate({ workspace: "projects", openProjectId: row.projectId })}
                        >
                          {row.projectLabel}
                        </ActionButton>
                      ) : row.category === "unregistered" ? (
                        <span className="tag-pill" data-tone="danger">{tr("runtime.common.unregistered")}</span>
                      ) : row.category === "docker" ? (
                        <span className="tag-pill" data-tone="accent">Docker</span>
                      ) : (
                        <span className="collection-note">{row.projectLabel}</span>
                      )}
                    </td>
                    <td className="col-num">{formatPct(row.cpu)}</td>
                    <td className="col-num">{formatBytes(row.memory)}</td>
                    <td className="col-actions">
                      <span className="table-row-actions row-hover-actions">
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setAttributionTarget((cur) => {
                              const next = `${row.first.name} · PID ${row.first.pid}`;
                              return cur === next ? "" : next;
                            })
                          }
                        >
                          {tr("runtime.tasks.attributeBtn")}
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => setConfirmKill({ proc: row.first })}
                        >
                          {tr("runtime.tasks.killBtn")}
                        </ActionButton>
                      </span>
                    </td>
                  </tr>

                  {isOpen
                    ? row.children.map((child) => {
                        const childKey = `${row.id}:child:${child.pid}/${child.created}`;
                        const childPorts = [
                          ...(child.ports ?? []),
                          ...(unregisteredPortMap.get(child.pid) ?? []),
                        ];
                        const uniquePorts = [...new Set(childPorts)].sort((a, b) => a - b);
                        return (
                          <Fragment key={childKey}>
                            <tr
                              className="table-child-row"
                              onContextMenu={(e) => openProcMenu(e, childKey, child, child.project_id ?? row.projectId)}
                            >
                              <td>
                                <span className="table-cell-primary">
                                  <span>{child.name}</span>
                                  <small className="collection-note tabular-nums">PID {child.pid}</small>
                                  {uniquePorts.slice(0, 2).map((port) => (
                                    <CopyPill
                                      key={port}
                                      label={`:${port}`}
                                      value={`http://localhost:${port}`}
                                      onActivate={() =>
                                        void berthApi
                                          .openLocalURL(port)
                                          .catch((err) => setError(classifyError(err as Error)))
                                      }
                                    />
                                  ))}
                                  {uniquePorts.length > 2 ? (
                                    <span className="collection-note tabular-nums">+{uniquePorts.length - 2}</span>
                                  ) : null}
                                </span>
                                {child.cmd_hint ? (
                                  <span className="table-cell-sub" title={child.cmd_hint}>
                                    {child.cmd_hint}
                                  </span>
                                ) : null}
                              </td>
                              <td>
                                <span className="collection-note">{child.rule || child.project || "—"}</span>
                              </td>
                              <td className="col-num">{formatPct(child.cpu)}</td>
                              <td className="col-num">{formatBytes(child.memory)}</td>
                              <td className="col-actions">
                                <span className="table-row-actions row-hover-actions">
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => setConfirmKill({ proc: child, child: true })}
                                  >
                                    {tr("runtime.tasks.killBtn")}
                                  </ActionButton>
                                </span>
                              </td>
                            </tr>
                          </Fragment>
                        );
                      })
                    : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {orderedRows.length === 0 ? (
        snapshot ? <EmptyState summary={tr("runtime.tasks.emptyMatched")} /> : <SkeletonRows rows={3} />
      ) : null}

      {showAllRows ? (
        <InfiniteSentinel
          hasMore={orderedRows.length > visibleLimit}
          onLoadMore={() => setVisibleLimit((n) => n + 40)}
          label={tr("runtime.tasks.loadMore", {
            shown: Math.min(visibleLimit, orderedRows.length),
            total: orderedRows.length,
          })}
        />
      ) : null}

      {orderedRows.length > 12 ? (
        <div className="table-foot-row">
          <ActionButton
            size="sm"
            variant="ghost"
            onClick={() => {
              setShowAllRows((v) => !v);
              setVisibleLimit(40);
            }}
          >
            {showAllRows ? tr("runtime.tasks.showTop12") : tr("runtime.tasks.expandAllGroups", { count: orderedRows.length })}
          </ActionButton>
        </div>
      ) : null}

      {attributionTarget ? (
        <div className="task-attribution-sheet">
          <div className="toolbar-row">
            <strong>{tr("runtime.tasks.attributionTitle", { target: attributionTarget })}</strong>
            <span className="toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={() => setAttributionTarget("")}>
              {tr("runtime.common.collapse")}
            </ActionButton>
          </div>
          <AttributionEditor key={attributionTarget} subject={attributionTarget} kind="process" />
        </div>
      ) : null}
      {renderProcContextMenu()}
      {confirmKillDialog}
    </SurfacePanel>
  );
}
