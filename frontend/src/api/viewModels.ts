import { t } from "../i18n";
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

function parseDockerSizeBytes(raw: string | undefined): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(B|KB|KiB|MB|MiB|GB|GiB|TB|TiB)?\s*$/i.exec(raw ?? "");
  if (!m) return 0;
  const val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val) || val <= 0) return 0;
  const unit = (m[2] ?? "B").toUpperCase();
  const base = unit.endsWith("IB") ? 1024 : 1000;
  switch (unit[0]) {
    case "K":
      return Math.round(val * base);
    case "M":
      return Math.round(val * base ** 2);
    case "G":
      return Math.round(val * base ** 3);
    case "T":
      return Math.round(val * base ** 4);
    default:
      return Math.round(val);
  }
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
    { id: "cache", label: t("common.volume.cat.cache"), details: true },
    { id: "artifact", label: t("common.volume.cat.artifact"), details: true },
    { id: "docker", label: "Docker", details: true },
    { id: "toolchain", label: t("common.volume.cat.toolchain"), details: true },
    { id: "project-data", label: t("common.volume.cat.projectData"), details: true },
    { id: "tool-data", label: t("common.volume.cat.toolData"), details: true },
    { id: "applications", label: t("common.volume.cat.applications"), details: true },
    { id: "personal", label: t("common.volume.cat.personal"), details: true },
    { id: "system", label: t("common.volume.cat.system"), details: true },
    { id: "trash", label: t("common.volume.cat.trash"), details: true },
  ];
  const known = categories.map((category) => ({ ...category, bytes: sizes.get(category.id) ?? 0 })).filter((item) => item.bytes > 0);
  const attributed = known.reduce((sum, item) => sum + item.bytes, 0) + incompleteBytes;
  const overAllocated = attributed > used;
  const unattributed = Math.max(0, used - attributed);
  const segments = [
    ...known,
    ...(incompleteBytes > 0 ? [{ id: "incomplete", label: t("common.volume.cat.incomplete"), bytes: incompleteBytes, details: false }] : []),
    ...(unattributed > 0 ? [{ id: "other", label: t("common.volume.cat.other"), bytes: unattributed, details: false }] : []),
    { id: "free", label: t("common.volume.cat.free"), bytes: free, details: false },
  ];
  return { total, free, used, incompleteBytes, unattributed, overAllocated, segments };
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes) || bytes < 0) {
    return t("common.unknown");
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
  if (!raw) return t("common.unknown");
  if (raw.length <= maxChars) return raw;
  const keep = Math.floor((maxChars - 3) / 2);
  return `${raw.slice(0, keep)}…${raw.slice(raw.length - keep)}`;
}

export function describeService(service: import("./types").ManagedServiceView): ReturnType<typeof translateServiceStatus> {
  if (service.action_issue) return { tone: "danger", label: service.action_issue };
  if (service.status === "Pending") return { tone: "starting", label: t("common.service.pendingDeps") };
  if (["Running", "Launched", "Foreground"].includes(service.status) && service.pid > 0) {
    if (service.readiness_check) return service.health === "Ready" ? { tone: "ok", label: t("common.service.ready") } : { tone: "starting", label: t("common.service.waitingReady") };
    return { tone: "ok", label: t("common.service.started") };
  }
  return translateServiceStatus(service.status);
}

export function translateServiceStatus(status: string): { label: string; tone: "ok" | "starting" | "warn" | "danger" | "info" | "neutral" } {
  switch (status) {
    case "Running":
    case "Launched":
      return { label: t("common.service.running"), tone: "ok" };
    case "Launching":
    case "Restarting":
      return { label: t("common.service.launching"), tone: "starting" };
    case "Failed":
    case "Error":
      return { label: t("common.service.failed"), tone: "danger" };
    case "Terminating":
      return { label: t("common.service.terminating"), tone: "warn" };
    case "Completed":
      return { label: t("common.service.completed"), tone: "neutral" };
    default:
      return { label: t("common.service.stopped"), tone: "neutral" };
  }
}

export function translateGateViolationCode(code: string): string {
  switch (code) {
    case "port_conflict":
      return t("common.gate.portConflict");
    case "port_drift":
      return t("common.gate.portDrift");
    case "duplicate_instance":
      return t("common.gate.duplicateInstance");
    case "orphan_container":
      return t("common.gate.orphanContainer");
    case "stale_instance":
      return t("common.gate.staleInstance");
    case "preview_down":
      return t("common.gate.previewDown");
    default:
      return t("common.gate.unknownViolation");
  }
}

export function translateBoundRole(role: string): string {
  switch (role) {
    case "preview":
      return t("common.role.preview");
    case "database":
      return t("common.role.database");
    case "infra":
      return t("common.role.infra");
    default:
      return t("common.role.service");
  }
}

export function describeGateStatus(status: string): { label: string; tone: "ok" | "warn" | "danger" | "info" | "neutral" } {
  switch (status) {
    case "blocked":
      return { label: t("common.gate.status.blocked"), tone: "danger" };
    case "warn":
      return { label: t("common.gate.status.warn"), tone: "warn" };
    case "advise":
      return { label: t("common.gate.status.advise"), tone: "info" };
    default:
      return { label: t("common.gate.status.passed"), tone: "ok" };
  }
}

export function buildStorageTreemapNodes(raw: StorageWorkspaceRaw): TreemapNode[] {
  const nodes: TreemapNode[] = [];

  for (const tc of raw.tool_caches) {
    if (!tc.available || tc.bytes <= 0) continue;
    nodes.push({
      id: `cache:${tc.tool}`,
      category: "tool-cache",
      label: t("common.storage.toolCacheTitle", { tool: tc.tool }),
      sublabel: (tc.cache_dir ?? t("common.storage.unknownDir")) + (tc.complete ? "" : t("common.storage.partialScanSuffix")),
      bytes: tc.bytes,
      estimatedReclaimBytes: tc.complete ? tc.bytes : null,
      locked: Boolean(tc.locked_by),
      lockReason: tc.locked_by ? t("common.storage.lockedByTask", { task: tc.locked_by }) : undefined,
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
        sublabel: ent.path + (ent.complete ? "" : t("common.storage.partialScanSuffix")),
        bytes: ent.bytes,
        estimatedReclaimBytes: null,
        locked,
        lockReason: group.running ? t("common.storage.projectRunning") : ent.task_locked ? t("common.storage.taskProtected") : undefined,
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
        label: t("common.storage.dockerBuildCache"),
        sublabel: t("common.storage.recordCount", { count: bc.entry_count }),
        bytes: bc.total_bytes,
        estimatedReclaimBytes: bc.reclaimable_bytes,
        locked: hasTaskLock || bc.in_use_count > 0,
        lockReason: hasTaskLock ? t("common.storage.activeTaskExists") : bc.in_use_count > 0 ? t("common.storage.buildInProgress") : undefined,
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
        sublabel: img.shared_hint ? t("common.storage.dockerImageShared") : t("common.storage.dockerImage"),
        bytes: img.logical_bytes,
        estimatedReclaimBytes: null,
        locked: referenced,
        lockReason: referenced ? t("common.storage.referencedByContainers", { count: img.container_refs.length }) : undefined,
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

export function getRecycleGroupLabel(group: RecycleGroupKey): string {
  switch (group) {
    case "cache":
      return t("common.recycle.group.cache");
    case "artifact":
      return t("common.recycle.group.artifact");
    case "docker":
      return "Docker";
    case "toolchain":
      return t("common.recycle.group.toolchain");
    case "backup":
      return t("common.recycle.group.backup");
    default:
      return group;
  }
}

export const ALL_VOLUMES_VALUE = "__all__";
export function formatMountLabel(mount?: string): string {
  return !mount || mount === ALL_VOLUMES_VALUE ? t("common.allVolumes") : mount;
}

export function buildUnifiedRecycleItems(raw: StorageWorkspaceRaw | null): RecycleItem[] {
  if (!raw) return [];
  const out: RecycleItem[] = [];
  const mountOf = (p?: string) => {
    if (!p) return ALL_VOLUMES_VALUE;
    if (p.length >= 2 && p[1] === ":") return p.slice(0, 2).toUpperCase();
    if (p.startsWith("/Volumes/")) {
      const rest = p.slice("/Volumes/".length);
      const slash = rest.indexOf("/");
      return slash > 0 ? `/Volumes/${rest.slice(0, slash)}` : `/Volumes/${rest}`;
    }
    if (p.startsWith("/")) return "/";
    return ALL_VOLUMES_VALUE;
  };

  for (const tc of raw.tool_caches) {
    if (!tc.available || tc.bytes <= 0) continue;
    out.push({
      id: `cache:${tc.tool}`,
      group: "cache",
      grade: tc.locked_by ? "skip" : tc.tool === "gradle" ? "warn" : "safe",
      title: t("common.storage.toolCacheTitle", { tool: tc.tool }),
      path: tc.cache_dir ?? t("common.storage.unknownDir"),
      mount: mountOf(tc.cache_dir),
      bytes: tc.bytes,
      note: tc.locked_by
        ? t("common.recycle.note.taskLocked")
        : tc.complete
          ? t("common.recycle.note.safeClean")
          : t("common.recycle.note.partialStats"),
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
        note: group.running
          ? t("common.recycle.note.runningSkip")
          : ent.task_locked
            ? t("common.recycle.note.taskProtected")
            : t("common.recycle.note.moveToTrash"),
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
        title: t("common.recycle.dockerBuildCacheTitle", { count: raw.docker.build_cache.entry_count }),
        path: `Docker · ${raw.docker.build_cache.target}`,
        mount: ALL_VOLUMES_VALUE,
        bytes: raw.docker.build_cache.reclaimable_bytes,
        note: t("common.recycle.buildkitCache"),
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
        title: t("common.recycle.danglingImageTitle", { name: img.tags[0] ?? img.id.slice(0, 12) }),
        path: t("common.recycle.dockerImageStore"),
        mount: ALL_VOLUMES_VALUE,
        bytes: img.logical_bytes,
        note: img.shared_hint ? t("common.recycle.sharedLayers") : t("common.recycle.noContainerRefs"),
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
        title: t("common.recycle.unmountedVolumeTitle", { id: vol.id.slice(0, 18) }),
        path: t("common.recycle.dockerVolumeDriver", { driver: vol.driver }),
        mount: ALL_VOLUMES_VALUE,
        bytes: parseDockerSizeBytes(vol.size),
        note: vol.declared_disposable ? t("common.recycle.declaredDisposable") : t("common.recycle.confirmNoBusinessData"),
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
        title: isActive ? t("common.recycle.toolchainActiveTitle", { id: tc.id }) : t("common.recycle.toolchainDupTitle", { id: tc.id }),
        path: dup,
        mount: mountOf(dup),
        bytes: 0,
        note: isActive ? t("common.recycle.toolchainActiveNote") : t("common.v2.recycle.toolchainDupUnmeasuredNote"),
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
      title: t("common.recycle.backupTitle", { label: srcLabel }),
      path: bak.backup_path || bak.source || bak.operation_id,
      mount: mountOf(bak.backup_path || bak.source),
      bytes: Math.max(0, bak.bytes ?? 0),
      note: bak.created_at ? formatRelativeTime(bak.created_at) : t("common.recycle.note.safeClean"),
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
    .filter((item) => item.bytes > 0 || item.group === "toolchain")
    .map((item) => ({
      id: item.id,
      category: categoryOf(item),
      label: item.title,
      sublabel: item.path,
      bytes: item.bytes,
      estimatedReclaimBytes: item.grade === "skip" ? 0 : item.bytes > 0 ? item.bytes : null,
      locked: item.grade === "skip",
      lockReason: item.grade === "skip" ? item.note : undefined,
      sharedLayer: false,
      disposableWarn: item.grade === "warn",
      actionTarget: item.actionTarget,
      volumeMount: item.mount === ALL_VOLUMES_VALUE ? undefined : item.mount,
    }))
    .sort((a, b) => b.bytes - a.bytes);
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return t("common.unknown");
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t("common.unit.justNow");
  if (diffSec < 3600) return t("common.unit.minsAgo", { count: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t("common.unit.hoursAgo", { count: Math.floor(diffSec / 3600) });
  return t("common.unit.daysAgo", { count: Math.floor(diffSec / 86400) });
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
    const label = u.project_name || u.project_id || t("common.fleet.unattributedGroup");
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
  memory: { get label() { return t("common.metric.memory"); }, group: "hardware" },
  sensors: { get label() { return t("common.metric.sensors"); }, group: "hardware" },
  fan: { get label() { return t("common.metric.fan"); }, group: "hardware" },
  network: { get label() { return t("common.metric.network"); }, group: "hardware", pairRows: true },
  disk: { get label() { return t("common.metric.disk"); }, group: "hardware" },
  ssd: { get label() { return t("common.metric.ssd"); }, group: "hardware" },
  battery: { get label() { return t("common.v2.metric.battery"); }, group: "hardware" },
  services: { get label() { return t("common.metric.services"); }, group: "dev" },
  wild: { get label() { return t("common.metric.wild"); }, group: "dev" },
  task: { get label() { return t("common.metric.task"); }, group: "dev" },
  agent: { get label() { return t("common.metric.agent"); }, group: "dev" },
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
  const unknown = t("common.unknown");

  return [
    { key: "cpu", label: "CPU", value: m ? `${Math.round(m.cpu_pct)}%` : unknown, stripValue: m ? `${Math.round(m.cpu_pct)}%` : "--", level: m?.levels.cpu ?? "unknown", ratio: m ? m.cpu_pct / 100 : null },
    { key: "gpu", label: "GPU", value: m?.gpu_pct != null ? `${Math.round(m.gpu_pct)}%` : unknown, stripValue: m?.gpu_pct != null ? `${Math.round(m.gpu_pct)}%` : "--", level: m?.levels.gpu ?? "unknown", ratio: m?.gpu_pct != null ? m.gpu_pct / 100 : null },
    { key: "memory", label: t("common.metric.memory"), value: m ? `${Math.round(m.mem_pct)}%` : unknown, stripValue: m ? `${Math.round(m.mem_pct)}%` : "--", level: m?.levels.memory ?? "unknown", ratio: m ? m.mem_pct / 100 : null },
    { key: "sensors", label: t("common.metric.sensors"), value: hottest !== null ? `${hottest}°C` : unknown, stripValue: hottest !== null ? `${hottest}°` : "--°", level: m?.levels.sensors ?? "unknown", ratio: hottest !== null ? Math.min(1, hottest / 100) : null },
    { key: "fan", label: t("common.metric.fan"), value: m?.fan_rpm != null ? `${Math.round(m.fan_rpm)} rpm` : unknown, stripValue: m?.fan_rpm != null ? `${Math.round(m.fan_rpm)}` : "--", level: m?.fan_rpm != null ? (m.levels.fan ?? "ok") : "unknown", ratio: m?.fan_rpm != null ? Math.min(1, m.fan_rpm / 4000) : null },
    { key: "network", label: t("common.metric.network"), value: m ? `↓${rx} ↑${tx}` : unknown, stripValue: `↓${rx} ↑${tx}`, level: m ? (m.levels.network ?? "ok") : "unknown", ratio: null, sparkKind: "net" },
    { key: "disk", label: t("common.metric.disk"), value: m ? `${dsk}/s` : unknown, stripValue: dsk, level: m ? (m.levels.disk ?? "ok") : "unknown", ratio: null, sparkKind: "disk" },
    { key: "ssd", label: t("common.metric.ssd"), value: m?.ssd_free_gb != null ? `${Math.round(m.ssd_free_gb)} GB` : unknown, stripValue: m?.ssd_free_gb != null ? `${Math.round(m.ssd_free_gb)}G` : "--", level: m?.levels.ssd ?? "unknown", ratio: m?.ssd_free_gb != null ? Math.max(0.05, 1 - m.ssd_free_gb / Math.max(256, m.min_free_gb * 2)) : null },
    {
      key: "battery",
      label: t("common.v2.metric.battery"),
      value: m?.battery_pct != null ? `${Math.round(m.battery_pct)}%${m.battery_charging ? t("common.v2.metric.batteryChargingSuffix") : ""}` : t("common.v2.metric.noBattery"),
      stripValue: m?.battery_pct != null ? `${Math.round(m.battery_pct)}%` : "--",
      level: m?.levels.battery ?? "unknown",
      ratio: m?.battery_pct != null ? m.battery_pct / 100 : null,
    },
    {
      key: "services",
      label: t("common.metric.services"),
      value: m?.dev_known
        ? m.failed_services
          ? t("common.metric.servicesFailed", { running: m.running_services, failed: m.failed_services })
          : t("common.metric.servicesRunning", { running: m.running_services })
        : unknown,
      stripValue: m?.dev_known ? `${m.running_services}${m.failed_services ? `·${m.failed_services}!` : ""}` : "--",
      level: m?.levels.services ?? "unknown",
      ratio: null,
    },
    { key: "wild", label: t("common.metric.wild"), value: m?.dev_known ? t("common.metric.wildCount", { count: m.wild_processes }) : unknown, stripValue: m?.dev_known ? `${m.wild_processes}` : "--", level: m?.levels.wild ?? "unknown", ratio: null },
    { key: "task", label: t("common.metric.task"), value: activeTasks > 0 ? `${taskPct}%` : t("common.metric.taskIdle"), stripValue: activeTasks > 0 ? `${taskPct}%` : "—", level: activeTasks > 0 ? "info" : "dim", ratio: activeTasks > 0 ? taskPct / 100 : null },
    { key: "agent", label: t("common.metric.agent"), value: t("common.metric.agentCount", { count: pendingAg }), stripValue: `${pendingAg}`, level: pendingAg > 0 ? "danger" : "dim", ratio: null },
  ];
}
