import type {
  AgentCommandSpec,
  ProjectSummary,
  StorageWorkspaceRaw,
} from "./types";

export interface FleetResponseRaw {
  projects: ProjectSummary[];
  agents: AgentCommandSpec[];
  scan_roots: string[];
}

export interface TreemapNode {
  id: string;
  category: "tool-cache" | "artifact" | "docker-image" | "docker-build-cache";
  label: string;
  sublabel: string;
  bytes: number;
  estimatedReclaimBytes: number | null;
  locked: boolean;
  lockReason?: string;
  sharedLayer: boolean;
  disposableWarn: boolean;
  actionTarget: string;
  volumeMount?: string;
}

export interface SquarifiedRect extends TreemapNode {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function volumeSegments(disk: import("./types").DiskGauge, usage: import("./types").VolumeUsage[]) {
  const total = Math.max(0, disk.total_bytes ?? Math.round(disk.total_gb * 1024 ** 3));
  const free = Math.min(total, Math.max(0, disk.free_bytes ?? Math.round(disk.free_gb * 1024 ** 3)));
  const used = Math.max(0, total - free);
  const mountKey = (path: string) => path.length <= 3 && path[1] === ":" ? path.slice(0, 2).toLowerCase() : path.replace(/[\\/]+$/, "") || "/";
  const sizes = new Map<string, number>();
  let incompleteBytes = 0;
  for (const item of usage) {
    if (mountKey(item.mount) !== mountKey(disk.mount) || !Number.isFinite(item.bytes) || item.bytes <= 0) continue;
    if (item.status && item.status !== "complete") {
      incompleteBytes += item.bytes;
    } else {
      sizes.set(item.category, (sizes.get(item.category) ?? 0) + item.bytes);
    }
  }
  const categories = [
    { id: "cache", label: "缓存", details: true },
    { id: "artifact", label: "构建产物", details: true },
    { id: "docker", label: "Docker", details: true },
    { id: "toolchain", label: "工具链", details: true },
    { id: "project-data", label: "项目目录", details: true },
    { id: "tool-data", label: "工具数据", details: true },
    { id: "applications", label: "应用", details: true },
    { id: "personal", label: "个人文件", details: true },
    { id: "system", label: "系统", details: true },
    { id: "trash", label: "回收站", details: true },
  ];
  const known = categories.map((category) => ({ ...category, bytes: sizes.get(category.id) ?? 0 })).filter((item) => item.bytes > 0);
  const attributed = known.reduce((sum, item) => sum + item.bytes, 0) + incompleteBytes;
  const overAllocated = attributed > used;
  const unattributed = Math.max(0, used - attributed);
  const segments = [
    ...known,
    ...(incompleteBytes > 0 ? [{ id: "incomplete", label: "扫描不完整", bytes: incompleteBytes, details: false }] : []),
    ...(unattributed > 0 ? [{ id: "other", label: "未覆盖", bytes: unattributed, details: false }] : []),
    { id: "free", label: "可用", bytes: free, details: false },
  ];
  return { total, free, used, incompleteBytes, unattributed, overAllocated, segments };
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes) || bytes < 0) {
    return "未知";
  }
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

export function shortenMiddlePath(raw: string | undefined, maxChars = 42): string {
  if (!raw) return "未知";
  if (raw.length <= maxChars) return raw;
  const keep = Math.floor((maxChars - 3) / 2);
  return `${raw.slice(0, keep)}…${raw.slice(raw.length - keep)}`;
}

export function describeService(service: import("./types").ManagedServiceView): ReturnType<typeof translateServiceStatus> {
  if (service.action_issue) return { tone: "danger", label: service.action_issue };
  if (service.status === "Pending") return { tone: "starting", label: "等待依赖" };
  if (["Running", "Launched", "Foreground"].includes(service.status) && service.pid > 0) {
    if (service.readiness_check) return service.health === "Ready" ? { tone: "ok", label: "就绪" } : { tone: "starting", label: "等待就绪" };
    return { tone: "ok", label: "进程已启动" };
  }
  return translateServiceStatus(service.status);
}

export function translateServiceStatus(status: string): { label: string; tone: "ok" | "starting" | "warn" | "danger" | "info" | "neutral" } {
  switch (status) {
    case "Running":
    case "Launched":
      return { label: "运行中", tone: "ok" };
    case "Launching":
    case "Restarting":
      return { label: "启动中", tone: "starting" };
    case "Failed":
    case "Error":
      return { label: "异常退出", tone: "danger" };
    case "Terminating":
      return { label: "停止中", tone: "warn" };
    case "Completed":
      return { label: "已完成", tone: "neutral" };
    default:
      return { label: "已停止", tone: "neutral" };
  }
}

export function translateGateViolationCode(code: string): string {
  switch (code) {
    case "port_conflict":
      return "端口冲突";
    case "port_drift":
      return "端口漂移";
    case "duplicate_instance":
      return "重复实例";
    case "orphan_container":
      return "残留容器";
    case "stale_instance":
      return "旧构建";
    case "preview_down":
      return "预览未就绪";
    default:
      return "门禁异常";
  }
}

export function translateBoundRole(role: string): string {
  switch (role) {
    case "preview":
      return "预览容器";
    case "database":
      return "常驻数据库";
    case "infra":
      return "常驻中间件";
    default:
      return "服务容器";
  }
}

export function describeGateStatus(status: string): { label: string; tone: "ok" | "warn" | "danger" | "info" | "neutral" } {
  switch (status) {
    case "blocked":
      return { label: "门禁拦截", tone: "danger" };
    case "warn":
      return { label: "需核对", tone: "warn" };
    case "advise":
      return { label: "待收编契约", tone: "info" };
    default:
      return { label: "门禁通过", tone: "ok" };
  }
}

export function buildStorageTreemapNodes(raw: StorageWorkspaceRaw): TreemapNode[] {
  const nodes: TreemapNode[] = [];

  for (const tc of raw.tool_caches) {
    if (!tc.available || tc.bytes <= 0) continue;
    nodes.push({
      id: `cache:${tc.tool}`,
      category: "tool-cache",
      label: `${tc.tool} 缓存`,
      sublabel: (tc.cache_dir ?? "未知目录") + (tc.complete ? "" : " · 未扫完"),
      bytes: tc.bytes,
      estimatedReclaimBytes: tc.complete ? tc.bytes : null,
      locked: Boolean(tc.locked_by),
      lockReason: tc.locked_by ? `任务 ${tc.locked_by} 正在使用` : undefined,
      sharedLayer: false,
      disposableWarn: false,
      actionTarget: tc.tool,
      volumeMount: raw.volume_usage?.find((item) => item.source === tc.cache_dir)?.mount,
    });
  }

  for (const group of raw.artifacts) {
    for (const ent of group.entries) {
      if (ent.bytes <= 0) continue;
      const locked = group.running || ent.task_locked;
      nodes.push({
        id: `art:${ent.path}`,
        category: "artifact",
        label: `${group.project_name} · ${ent.rel_path}`,
        sublabel: ent.path + (ent.complete ? "" : " · 未扫完"),
        bytes: ent.bytes,
        estimatedReclaimBytes: null,
        locked,
        lockReason: group.running ? "项目服务运行中" : ent.task_locked ? "活动任务保护中" : undefined,
        sharedLayer: false,
        disposableWarn: false,
        actionTarget: ent.path,
        volumeMount: raw.volume_usage?.find((item) => item.source === ent.path)?.mount,
      });
    }
  }

  if (raw.docker.available) {
    if (raw.docker.build_cache && raw.docker.build_cache.total_bytes > 0) {
      const bc = raw.docker.build_cache;
      const hasTaskLock = raw.tasks.some((t) => t.status === "active");
      nodes.push({
        id: `buildcache:${bc.target}`,
        category: "docker-build-cache",
        label: "Docker 构建缓存 (Buildx)",
        sublabel: `${bc.entry_count} 条记录`,
        bytes: bc.total_bytes,
        estimatedReclaimBytes: bc.reclaimable_bytes,
        locked: hasTaskLock || bc.in_use_count > 0,
        lockReason: hasTaskLock ? "存在活动登记任务" : bc.in_use_count > 0 ? "构建进行中" : undefined,
        sharedLayer: false,
        disposableWarn: false,
        actionTarget: bc.target,
      });
    }
    for (const img of raw.docker.images) {
      if (img.logical_bytes <= 0) continue;
      const referenced = (img.container_refs?.length ?? 0) > 0;
      const primaryTag = img.tags?.[0] ?? img.id.slice(0, 19);
      nodes.push({
        id: `img:${img.id}`,
        category: "docker-image",
        label: primaryTag,
        sublabel: img.shared_hint ? "Docker 镜像（含共享层）" : "Docker 镜像",
        bytes: img.logical_bytes,
        estimatedReclaimBytes: null,
        locked: referenced,
        lockReason: referenced ? `被 ${img.container_refs.length} 个容器引用` : undefined,
        sharedLayer: img.shared_hint,
        disposableWarn: false,
        actionTarget: img.id,
      });
    }
  }

  return nodes.sort((a, b) => b.bytes - a.bytes);
}

export function computeTreemapLayout(nodes: TreemapNode[], width: number, height: number): SquarifiedRect[] {
  const valid = nodes.filter((n) => n.bytes > 0);
  if (valid.length === 0 || width <= 0 || height <= 0) return [];

  const total = valid.reduce((acc, n) => acc + n.bytes, 0);
  if (total <= 0) return [];

  const out: SquarifiedRect[] = [];
  let rx = 0;
  let ry = 0;
  let rw = width;
  let rh = height;
  let remTotal = total;

  let idx = 0;
  while (idx < valid.length && rw > 2 && rh > 2) {
    const horizontal = rw >= rh;
    let stripSum = 0;
    const strip: TreemapNode[] = [];

    while (idx < valid.length) {
      strip.push(valid[idx]);
      stripSum += valid[idx].bytes;
      idx++;
      if (stripSum / remTotal >= 0.38 || strip.length >= 4) {
        break;
      }
    }

    const frac = remTotal > 0 ? Math.min(1, stripSum / remTotal) : 1;
    if (horizontal) {
      const stripW = rw * frac;
      let cy = ry;
      for (const item of strip) {
        const itemH = stripSum > 0 ? rh * (item.bytes / stripSum) : 0;
        out.push({ ...item, x: rx, y: cy, w: Math.max(stripW, 1), h: Math.max(itemH, 1) });
        cy += itemH;
      }
      rx += stripW;
      rw -= stripW;
    } else {
      const stripH = rh * frac;
      let cx = rx;
      for (const item of strip) {
        const itemW = stripSum > 0 ? rw * (item.bytes / stripSum) : 0;
        out.push({ ...item, x: cx, y: ry, w: Math.max(itemW, 1), h: Math.max(stripH, 1) });
        cx += itemW;
      }
      ry += stripH;
      rh -= stripH;
    }
    remTotal -= stripSum;
  }

  return out;
}

export type RecycleGroupKey = "cache" | "artifact" | "docker" | "toolchain" | "backup";
export type RecycleGrade = "safe" | "warn" | "skip";

export interface RecycleItem {
  id: string;
  group: RecycleGroupKey;
  grade: RecycleGrade;
  title: string;
  path: string;
  mount: string;
  bytes: number;
  note: string;
  actionKind: "cache" | "artifact" | "docker-image" | "docker-container" | "docker-volume" | "docker-buildcache" | "relocation-backup";
  actionTarget: string;
}

export const RECYCLE_GROUP_LABELS: Record<RecycleGroupKey, string> = {
  cache: "缓存",
  artifact: "构建产物",
  docker: "Docker",
  toolchain: "旧工具链版本",
  backup: "迁移备份",
};

export function buildUnifiedRecycleItems(raw: StorageWorkspaceRaw | null): RecycleItem[] {
  if (!raw) return [];
  const out: RecycleItem[] = [];
  const mountOf = (p?: string) => (p && p.length >= 2 && p[1] === ":" ? p.slice(0, 2).toUpperCase() : "全部卷");

  for (const tc of raw.tool_caches) {
    if (!tc.available || tc.bytes <= 0) continue;
    out.push({
      id: `cache:${tc.tool}`,
      group: "cache",
      grade: tc.locked_by ? "skip" : tc.tool === "gradle" ? "warn" : "safe",
      title: `${tc.tool} 缓存`,
      path: tc.cache_dir ?? "未知目录",
      mount: mountOf(tc.cache_dir),
      bytes: tc.bytes,
      note: tc.locked_by ? `任务占用` : tc.complete ? "可安全清理" : "部分统计",
      actionKind: "cache",
      actionTarget: tc.tool,
    });
  }

  for (const group of raw.artifacts) {
    for (const ent of group.entries) {
      if (ent.bytes <= 0) continue;
      const locked = group.running || ent.task_locked;
      out.push({
        id: `art:${ent.path}`,
        group: "artifact",
        grade: locked ? "skip" : "safe",
        title: `${group.project_name} · ${ent.rel_path}`,
        path: ent.path,
        mount: mountOf(ent.path),
        bytes: ent.bytes,
        note: group.running ? "运行中跳过" : ent.task_locked ? "任务保护" : "移入回收站",
        actionKind: "artifact",
        actionTarget: ent.path,
      });
    }
  }

  if (raw.docker.available) {
    if (raw.docker.build_cache && raw.docker.build_cache.reclaimable_bytes > 0) {
      out.push({
        id: `docker:buildcache:${raw.docker.build_cache.target}`,
        group: "docker",
        grade: raw.docker.build_cache.in_use_count > 0 ? "skip" : "safe",
        title: `Docker 构建缓存 (${raw.docker.build_cache.entry_count} 层)`,
        path: `Docker · ${raw.docker.build_cache.target}`,
        mount: "全部卷",
        bytes: raw.docker.build_cache.reclaimable_bytes,
        note: "BuildKit 缓存",
        actionKind: "docker-buildcache",
        actionTarget: raw.docker.build_cache.target,
      });
    }
    for (const img of raw.docker.images) {
      if (img.logical_bytes <= 0 || img.container_refs.length > 0) continue;
      out.push({
        id: `docker:img:${img.id}`,
        group: "docker",
        grade: "safe",
        title: `未引用镜像 · ${img.tags[0] ?? img.id.slice(0, 12)}`,
        path: "Docker 镜像存储",
        mount: "全部卷",
        bytes: img.logical_bytes,
        note: img.shared_hint ? "含共享层" : "无容器引用",
        actionKind: "docker-image",
        actionTarget: img.id,
      });
    }
    for (const vol of raw.docker.volumes) {
      if (vol.container_refs.length > 0) continue;
      out.push({
        id: `docker:vol:${vol.id}`,
        group: "docker",
        grade: vol.declared_disposable ? "safe" : "warn",
        title: `未挂载数据卷 · ${vol.id.slice(0, 18)}`,
        path: `Docker 卷 (${vol.driver})`,
        mount: "全部卷",
        bytes: 64 * 1024 * 1024,
        note: vol.declared_disposable ? "声明可丢弃" : "需确认无业务数据",
        actionKind: "docker-volume",
        actionTarget: vol.id,
      });
    }
  }

  for (const tc of raw.toolchains) {
    const activeNorm = tc.active_path?.trim().replace(/[\\/]+$/, "").toLowerCase();
    for (const dup of tc.duplicates ?? []) {
      const dupNorm = dup.trim().replace(/[\\/]+$/, "").toLowerCase();
      const isActive = Boolean(activeNorm && dupNorm && dupNorm === activeNorm);
      out.push({
        id: `tool:${tc.id}:${dup}`,
        group: "toolchain",
        grade: isActive ? "skip" : "warn",
        title: isActive ? `${tc.id} 当前激活版本` : `${tc.id} 旧版本 / 重复安装`,
        path: dup,
        mount: mountOf(dup),
        bytes: 120 * 1024 * 1024,
        note: isActive ? "当前激活版本，已受保护" : "多余副本，可移入回收站",
        actionKind: "artifact",
        actionTarget: dup,
      });
    }
  }

  for (const bak of raw.relocation_backups ?? []) {
    if (!bak.operation_id) continue;
    const srcLabel = bak.source ? bak.source.split(/[\\/]/).filter(Boolean).pop() || bak.source : bak.operation_id;
    out.push({
      id: `backup:${bak.operation_id}`,
      group: "backup",
      grade: "safe",
      title: `迁移备份 · ${srcLabel}`,
      path: bak.backup_path || bak.source || bak.operation_id,
      mount: mountOf(bak.backup_path || bak.source),
      bytes: Math.max(0, bak.bytes ?? 0),
      note: bak.created_at ? formatRelativeTime(bak.created_at) : "可安全清理",
      actionKind: "relocation-backup",
      actionTarget: bak.operation_id,
    });
  }

  return out.sort((a, b) => b.bytes - a.bytes);
}

/** 将统一回收清单条目映射为 StorageTreemap 所需的节点列表（保持 id 一致以支持双向勾选联动）。 */
export function buildRecycleTreemapNodes(items: RecycleItem[]): TreemapNode[] {
  const categoryOf = (item: RecycleItem): TreemapNode["category"] => {
    if (item.actionKind === "cache") return "tool-cache";
    if (item.actionKind === "docker-buildcache") return "docker-build-cache";
    if (item.actionKind === "docker-image" || item.actionKind === "docker-container" || item.actionKind === "docker-volume") {
      return "docker-image";
    }
    return "artifact";
  };

  return items
    .filter((item) => item.bytes > 0)
    .map((item) => ({
      id: item.id,
      category: categoryOf(item),
      label: item.title,
      sublabel: item.path,
      bytes: item.bytes,
      estimatedReclaimBytes: item.grade === "skip" ? 0 : item.bytes,
      locked: item.grade === "skip",
      lockReason: item.grade === "skip" ? item.note : undefined,
      sharedLayer: false,
      disposableWarn: item.grade === "warn",
      actionTarget: item.actionTarget,
      volumeMount: item.mount === "全部卷" ? undefined : item.mount,
    }))
    .sort((a, b) => b.bytes - a.bytes);
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return "未知";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

/** 本地时区的绝对时间 YYYY-MM-DD HH:mm:ss，供相对时间的悬停提示使用；无法解析时返回空串。 */
export function formatAbsoluteTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function daysSince(iso?: string): number {
  if (!iso) return 999;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return 999;
  return Math.max(0, Math.floor((Date.now() - ts) / 86400000));
}

export function groupProjectsByActivity(projects: ProjectSummary[]) {
  const active = projects.filter((p) => !p.archived);
  const archived = projects.filter((p) => p.archived);
  const running = active.filter((p) => p.running_count > 0);
  const recent = active.filter((p) => p.running_count === 0 && daysSince(p.git.last_commit_at) < 30);
  const idle = active.filter((p) => p.running_count === 0 && daysSince(p.git.last_commit_at) >= 30);
  return { running, recent, idle, archived };
}

export function isDaemonLikeProcess(u: import("./types").UnregisteredService): boolean {
  return /gradle|kotlin|esbuild|tsc|vite/i.test(`${u.short_label} ${u.cmdline}`);
}

export function groupUnregisteredByProject(items: import("./types").UnregisteredService[]) {
  const map = new Map<string, { key: string; label: string; projectId?: string; items: import("./types").UnregisteredService[] }>();
  for (const u of items) {
    const key = u.project_id || "__unknown__";
    const label = u.project_name || u.project_id || "无法推断归属";
    const existing = map.get(key) ?? { key, label, projectId: u.project_id, items: [] };
    existing.items.push(u);
    map.set(key, existing);
  }
  return [...map.values()].sort((a, b) => {
    if (a.key === "__unknown__") return 1;
    if (b.key === "__unknown__") return -1;
    return b.items.length - a.items.length;
  });
}

export const MONITOR_METRIC_META: Record<string, { label: string; group: "hardware" | "dev"; pairRows?: boolean }> = {
  cpu: { label: "CPU", group: "hardware" },
  gpu: { label: "GPU", group: "hardware" },
  memory: { label: "内存", group: "hardware" },
  sensors: { label: "温度", group: "hardware" },
  fan: { label: "风扇", group: "hardware" },
  network: { label: "网络", group: "hardware", pairRows: true },
  disk: { label: "磁盘吞吐", group: "hardware" },
  ssd: { label: "系统盘", group: "hardware" },
  services: { label: "服务", group: "dev" },
  wild: { label: "未登记", group: "dev" },
  task: { label: "后台任务", group: "dev" },
  agent: { label: "待确认", group: "dev" },
};

export interface MonitorCardReadout {
  key: string;
  label: string;
  value: string;
  stripValue: string;
  level: import("./types").MonitorLevel;
  ratio: number | null;
  sparkKind?: "net" | "disk";
}

export function formatShortRate(bps: number): string {
  if (bps >= 1024 ** 3) return `${(bps / 1024 ** 3).toFixed(1)}G`;
  if (bps >= 100 * 1024 ** 2) return `${Math.round(bps / 1024 ** 2)}M`;
  if (bps >= 1024 ** 2) return `${(bps / 1024 ** 2).toFixed(1)}M`;
  return `${Math.round(bps / 1024)}K`;
}

export function buildMonitorReadoutCards(m: import("./types").MonitorView | null): MonitorCardReadout[] {
  const temps = m ? [m.cpu_temp_c, m.gpu_temp_c].filter((v): v is number => v !== null) : [];
  const hottest = temps.length ? Math.round(Math.max(...temps)) : null;
  const rx = m ? formatShortRate(m.net_rx_bps) : "—";
  const tx = m ? formatShortRate(m.net_tx_bps) : "—";
  const dsk = m ? formatShortRate(m.disk_read_bps + m.disk_write_bps) : "—";
  const activeTasks = m?.active_tasks ?? 0;
  const taskPct = m?.active_task_pct ?? 0;
  const pendingAg = m?.pending_approvals ?? 0;

  return [
    { key: "cpu", label: "CPU", value: m ? `${Math.round(m.cpu_pct)}%` : "未知", stripValue: m ? `${Math.round(m.cpu_pct)}%` : "--", level: m?.levels.cpu ?? "unknown", ratio: m ? m.cpu_pct / 100 : null },
    { key: "gpu", label: "GPU", value: m?.gpu_pct != null ? `${Math.round(m.gpu_pct)}%` : "未知", stripValue: m?.gpu_pct != null ? `${Math.round(m.gpu_pct)}%` : "--", level: m?.levels.gpu ?? "unknown", ratio: m?.gpu_pct != null ? m.gpu_pct / 100 : null },
    { key: "memory", label: "内存", value: m ? `${Math.round(m.mem_pct)}%` : "未知", stripValue: m ? `${Math.round(m.mem_pct)}%` : "--", level: m?.levels.memory ?? "unknown", ratio: m ? m.mem_pct / 100 : null },
    { key: "sensors", label: "温度", value: hottest !== null ? `${hottest}°C` : "未知", stripValue: hottest !== null ? `${hottest}°` : "--°", level: m?.levels.sensors ?? "unknown", ratio: hottest !== null ? Math.min(1, hottest / 100) : null },
    { key: "fan", label: "风扇", value: m?.fan_rpm != null ? `${Math.round(m.fan_rpm)} rpm` : "未知", stripValue: m?.fan_rpm != null ? `${Math.round(m.fan_rpm)}` : "--", level: "ok", ratio: m?.fan_rpm != null ? Math.min(1, m.fan_rpm / 4000) : null },
    { key: "network", label: "网络", value: m ? `↓${rx} ↑${tx}` : "未知", stripValue: `↓${rx} ↑${tx}`, level: "ok", ratio: null, sparkKind: "net" },
    { key: "disk", label: "磁盘吞吐", value: m ? `${dsk}/s` : "未知", stripValue: dsk, level: "ok", ratio: null, sparkKind: "disk" },
    { key: "ssd", label: "系统盘", value: m?.ssd_free_gb != null ? `${Math.round(m.ssd_free_gb)} GB` : "未知", stripValue: m?.ssd_free_gb != null ? `${Math.round(m.ssd_free_gb)}G` : "--", level: m?.levels.ssd ?? "unknown", ratio: m?.ssd_free_gb != null ? Math.max(0.05, 1 - m.ssd_free_gb / Math.max(256, m.min_free_gb * 2)) : null },
    { key: "services", label: "服务", value: m?.dev_known ? `${m.running_services}${m.failed_services ? ` · 失败 ${m.failed_services}` : " 运行中"}` : "未知", stripValue: m?.dev_known ? `${m.running_services}${m.failed_services ? `·${m.failed_services}!` : ""}` : "--", level: m?.levels.services ?? "unknown", ratio: null },
    { key: "wild", label: "未登记", value: m?.dev_known ? `${m.wild_processes} 个进程` : "未知", stripValue: m?.dev_known ? `${m.wild_processes}` : "--", level: m?.levels.wild ?? "unknown", ratio: null },
    { key: "task", label: "后台任务", value: activeTasks > 0 ? `${taskPct}%` : "空闲", stripValue: activeTasks > 0 ? `${taskPct}%` : "—", level: activeTasks > 0 ? "info" : "dim", ratio: activeTasks > 0 ? taskPct / 100 : null },
    { key: "agent", label: "待确认", value: `${pendingAg} 项`, stripValue: `${pendingAg}`, level: pendingAg > 0 ? "danger" : "dim", ratio: null },
  ];
}
