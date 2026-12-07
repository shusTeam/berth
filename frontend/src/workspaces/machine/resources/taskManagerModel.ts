import type { TaskProcess, TaskProcessCategory } from "../../../api/actions";
import { t } from "../../../i18n";

export type SortColumn = "name" | "cpu" | "memory";
export type ProcessScope = "dev" | "app" | "system" | "all";
export type GroupMode = "project" | "tree" | "process";

export function sortTaskRows(
  rows: readonly TaskTableRow[],
  sort: { column: SortColumn; descending: boolean },
): TaskTableRow[] {
  return [...rows].sort((a, b) => {
    const diff =
      sort.column === "name"
        ? a.proc.name.localeCompare(b.proc.name)
        : sort.column === "cpu"
          ? (a.proc.cpu ?? -1) - (b.proc.cpu ?? -1)
          : (a.proc.memory ?? -1) - (b.proc.memory ?? -1);
    if (diff !== 0) return sort.descending ? -diff : diff;
    return a.id.localeCompare(b.id);
  });
}

export interface ProcessTreeResult {
  rows: TaskTableRow[];
  depthById: Map<string, number>;
  hasChildrenById: Set<string>;
}

/** 按 PPID 构造可折叠进程树；对无父级或存在环形引用时自动兜底平铺，确保不丢行且不死循环。 */
export function buildProcessTree(
  rows: readonly TaskTableRow[],
  collapsedIds: ReadonlySet<string>,
): ProcessTreeResult {
  const byPid = new Map<number, TaskTableRow>();
  for (const row of rows) {
    if (!byPid.has(row.proc.pid)) byPid.set(row.proc.pid, row);
  }

  const childrenByParentId = new Map<string, TaskTableRow[]>();
  const roots: TaskTableRow[] = [];

  for (const row of rows) {
    const ppid = row.proc.ppid;
    const parent = ppid != null && ppid > 0 && ppid !== row.proc.pid ? byPid.get(ppid) : undefined;
    if (parent && parent.id !== row.id) {
      const list = childrenByParentId.get(parent.id);
      if (list) list.push(row);
      else childrenByParentId.set(parent.id, [row]);
    } else {
      roots.push(row);
    }
  }

  const out: TaskTableRow[] = [];
  const depthById = new Map<string, number>();
  const hasChildrenById = new Set<string>();
  const visited = new Set<string>();

  const markHidden = (row: TaskTableRow) => {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    const kids = childrenByParentId.get(row.id);
    if (!kids) return;
    for (const kid of kids) {
      markHidden(kid);
    }
  };

  const visit = (row: TaskTableRow, depth: number) => {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    out.push(row);
    depthById.set(row.id, depth);
    const kids = childrenByParentId.get(row.id);
    if (!kids || kids.length === 0) return;
    hasChildrenById.add(row.id);
    if (collapsedIds.has(row.id)) {
      for (const kid of kids) {
        markHidden(kid);
      }
      return;
    }
    for (const kid of kids) {
      visit(kid, depth + 1);
    }
  };

  for (const root of roots) {
    visit(root, 0);
  }
  for (const row of rows) {
    if (!visited.has(row.id)) {
      visit(row, 0);
    }
  }

  return { rows: out, depthById, hasChildrenById };
}

export interface TaskTableRow {
  id: string;
  proc: TaskProcess;
  category: TaskProcessCategory;
  groupKey: string;
  groupLabel: string;
  projectId?: string;
  ports: number[];
}

const SYSTEM_PROC_RE =
  /^(system|registry|idle|memory compression|smss|csrss|wininit|winlogon|services|lsass|svchost|dwm|fontdrvhost|sihost|taskhostw|conhost|runtimebroker|searchhost|searchindexer|msmpeng|spoolsv|ctfmon|audiodg|wmiprvse|dllhost|dashost|shellexperiencehost|startmenuexperiencehost|securityhealthservice|smartscreen|wlanext|lsaiso|nissrv|sgrmbroker|unsecapp|trustedinstaller|tiworker|msedgewebview2)(\.exe)?$/i;
const DOCKER_PROC_RE = /^(vmmem|vmmemwsl|com\.docker|docker|dockerd|containerd|wslservice|wslhost)/i;
const DEVTOOL_PROC_RE =
  /^(code|cursor|zed|goland|idea64|idea|webstorm|pycharm|clion|rider|datagrip|pwsh|powershell|windowsterminal|wt|cmd|bash|zsh|fish|mintty|wezterm|alacritty|kitty|gopls|tsserver|esbuild|node|go|python|python3|rustc|cargo|java|javac|gradle|kotlin|vite|pnpm|npm|yarn|bun|deno|git|ssh|ssh-agent|claude|codex|copilot|opencode|wails|air|dlv|clangd|pyright|ruff|biome)(\.exe)?$/i;

export function resolveCategory(proc: TaskProcess, unregisteredPids: ReadonlySet<number>): TaskProcessCategory {
  if (proc.category) return proc.category;
  if (unregisteredPids.has(proc.pid)) return "unregistered";
  if (proc.project_id) return "project";
  if (DOCKER_PROC_RE.test(proc.name)) return "docker";
  if (SYSTEM_PROC_RE.test(proc.name)) return "system";
  if (DEVTOOL_PROC_RE.test(proc.name)) return "devtool";
  return "app";
}

export function matchesScope(category: TaskProcessCategory, scope: ProcessScope): boolean {
  if (scope === "all") return true;
  if (scope === "dev") {
    return category === "project" || category === "unregistered" || category === "docker" || category === "devtool";
  }
  if (scope === "app") return category === "app";
  return category === "system";
}

export function formatPct(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return t("runtime.common.unknown");
  return `${value.toFixed(1)}%`;
}

export function categoryLabel(category: TaskProcessCategory): string {
  switch (category) {
    case "project":
      return t("runtime.common.project");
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

export function buildTaskRows(
  processes: TaskProcess[],
  scope: ProcessScope,
  query: string,
  unregisteredPids: ReadonlySet<number>,
  unregisteredPortMap: ReadonlyMap<number, number[]>,
): TaskTableRow[] {
  const out: TaskTableRow[] = [];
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
    const ports = [...new Set([...(proc.ports ?? []), ...(unregisteredPortMap.get(proc.pid) ?? [])])].sort((a, b) => a - b);
    const projectId = proc.project_id;
    const projectLabel = proc.project || projectId || "";
    const groupKey = projectId
      ? `proj:${projectId}`
      : category === "docker"
        ? "cat:docker"
        : `name:${category}:${proc.name.toLowerCase()}`;
    const groupLabel = projectLabel || (category === "docker" ? "Docker" : proc.name);
    out.push({
      id: `pid:${proc.pid}/${proc.created}`,
      proc,
      category,
      groupKey,
      groupLabel,
      projectId,
      ports,
    });
  }
  return out;
}

export function countRowsByScope(
  processes: TaskProcess[],
  query: string,
  unregisteredPids: ReadonlySet<number>,
  unregisteredPortMap: ReadonlyMap<number, number[]>,
): Record<ProcessScope, number> {
  return {
    dev: buildTaskRows(processes, "dev", query, unregisteredPids, unregisteredPortMap).length,
    app: buildTaskRows(processes, "app", query, unregisteredPids, unregisteredPortMap).length,
    system: buildTaskRows(processes, "system", query, unregisteredPids, unregisteredPortMap).length,
    all: buildTaskRows(processes, "all", query, unregisteredPids, unregisteredPortMap).length,
  };
}
