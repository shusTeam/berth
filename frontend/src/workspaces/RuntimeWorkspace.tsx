import { Fragment, useEffect, useMemo, useState, type MouseEvent } from "react";
import { berthApi, classifyError, detectClientPlatform, type StructuredUIError } from "../api/client";
import type { ManagedServiceView, PortPulse, PortSlot, ProjectSummary, RuntimeSnapshot, UnregisteredService } from "../api/types";
import {
  buildUnifiedRecycleItems,
  describeService,
  formatBytes,
  formatShortRate,
  groupUnregisteredByProject,
  isDaemonLikeProcess,
} from "../api/viewModels";
import { MemoryBreakdownBar } from "../charts/MediaFlowSankey";
import { listenerKey, PortBandStrip } from "../charts/PortBandStrip";
import { TuckStrip } from "../ui/RightOpsDock";
import { useBerthStore } from "../state/BerthStore";
import { AnchoredMenu, menuAnchor, type AnchoredMenuItem, type MenuAnchorPoint } from "../ui/AnchoredMenu";
import { CopyPill } from "../ui/CopyPill";
import { PluginHint } from "../ui/PluginHint";
import { IconTile, ListRow, MetricStrip, SearchField, Select } from "../ui/controls";
import { MorphIcon } from "../ui/MorphIcon";
import {
  ActionButton,
  CollapsibleGroup,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  FilterChipBar,
  IconButton,
  MeterRow,
  SkeletonPanel,
  StatusBadge,
  SurfacePanel,
  Tooltip,
  ViewStage,
} from "../ui/primitives";
import { TaskManager } from "./TaskManager";

export interface AppEnvironmentCardModel {
  key: string;
  projectId?: string;
  title: string;
  tileTone: "ok" | "starting" | "warn" | "danger" | "neutral";
  webEntryPort?: number;
  items: { portLabel?: string; status: { label: string; tone: string } }[];
}

export function buildAppEnvironmentCards(args: {
  data: RuntimeSnapshot;
  serviceStates: ManagedServiceView[];
  fleetProjects: ProjectSummary[];
  livePortMap: ReadonlyMap<number, PortPulse>;
  query: string;
  filterMode: "overview" | "processes";
}): AppEnvironmentCardModel[] {
  const out: AppEnvironmentCardModel[] = [];
  const usedPorts = new Set<number>();

  for (const proj of args.fleetProjects) {
    const svcs = args.serviceStates.filter((s) => s.project_id === proj.id);
    const previewMatch = proj.preview_url?.match(/:(\d+)/);
    const previewPort = previewMatch ? Number(previewMatch[1]) : undefined;
    const pulseHit = previewPort ? args.livePortMap.get(previewPort) : undefined;
    if (svcs.length === 0 && !pulseHit) continue;
    if (previewPort && pulseHit) usedPorts.add(previewPort);
    const items =
      svcs.length > 0
        ? svcs.map((s) => ({ portLabel: s.port ? `:${s.port}` : undefined, status: describeService(s) }))
        : [{ portLabel: previewPort ? `:${previewPort}` : undefined, status: { label: "监听脉冲", tone: "starting" } }];
    out.push({
      key: `proj:${proj.id}`,
      projectId: proj.id,
      title: proj.name,
      tileTone: pulseHit && svcs.length === 0 ? "starting" : svcs.some((s) => s.pid > 0) ? "ok" : "neutral",
      webEntryPort: previewPort,
      items,
    });
  }

  for (const [port] of args.livePortMap) {
    if (usedPorts.has(port)) continue;
    out.push({
      key: `pulse:${port}`,
      title: `端口 :${port}`,
      tileTone: "starting",
      webEntryPort: port,
      items: [{ portLabel: `:${port}`, status: { label: "监听中", tone: "starting" } }],
    });
  }
  return out;
}

function workloadLabel(kind?: string): string {
  switch (kind) {
    case "listener":
      return "监听端口";
    case "build":
      return "构建监视";
    case "test":
      return "测试监视";
    case "worker":
      return "守护进程";
    default:
      return "未登记";
  }
}

/**
 * 一级菜单「概览」工作区（对齐原型 P.home 与 ADR 0020 / 0022）：
 * 顶部 4 张态势卡 + 独立语义行动卡（未登记进程带项目分布胶囊）+ 5 列运行中项目表格。
 */
export function OverviewWorkspace() {
  const store = useBerthStore();
  const [showAllRunning, setShowAllRunning] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [projMenu, setProjMenu] = useState<{ project: ProjectSummary; anchor: MenuAnchorPoint } | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const projects = useMemo(() => (store.fleet?.projects ?? []).filter((p) => !p.archived), [store.fleet?.projects]);
  const runningProjects = useMemo(() => projects.filter((p) => p.running_count > 0), [projects]);
  const dirtyProjects = useMemo(
    () => projects.filter((p) => p.git.dirty_count > 0 || p.git.unpushed_count > 0),
    [projects],
  );
  const unreg = useMemo(() => store.runtime?.unregistered ?? [], [store.runtime?.unregistered]);
  const inferable = useMemo(() => unreg.filter((u) => Boolean(u.project_id && u.project_dir)), [unreg]);
  const unknownUnreg = useMemo(() => unreg.filter((u) => !u.project_id), [unreg]);
  const daemonUnreg = useMemo(() => unreg.filter(isDaemonLikeProcess), [unreg]);
  const allListeners = useMemo(
    () => (store.runtime?.port_listeners ?? []).filter((p) => p.kind !== "reserved"),
    [store.runtime?.port_listeners],
  );
  const devListeners = useMemo(() => allListeners.filter((p) => p.kind !== "external"), [allListeners]);
  const placementItems = useMemo(
    () => (store.storage?.placement.items ?? []).filter((i) => i.problem && i.decision !== "declined"),
    [store.storage?.placement.items],
  );
  const reclaimableBytes = useMemo(
    () => buildUnifiedRecycleItems(store.storage).filter((i) => i.grade === "safe").reduce((s, i) => s + i.bytes, 0),
    [store.storage],
  );
  const syncBehind = store.summary?.sync_behind ?? 0;
  const lowDisk = Boolean(
    store.summary && store.summary.hot_free_gb >= 0 && store.summary.hot_free_gb < store.summary.min_free_gb,
  );
  const hasSpaceIssue = lowDisk || placementItems.length > 0;

  const unregProjectCounts = useMemo(() => {
    const map = new Map<string, { label: string; count: number }>();
    for (const u of inferable) {
      const key = u.project_id || u.project_name || "";
      if (!key) continue;
      const cur = map.get(key) ?? { label: u.project_name || key, count: 0 };
      cur.count += 1;
      map.set(key, cur);
    }
    return [...map.values()].sort((a, b) => b.count - a.count);
  }, [inferable]);

  const unregCountByProjectId = useMemo(() => {
    const map = new Map<string, number>();
    for (const u of unreg) {
      if (!u.project_id) continue;
      map.set(u.project_id, (map.get(u.project_id) ?? 0) + 1);
    }
    return map;
  }, [unreg]);

  const projectMemMb = useMemo(() => {
    const map = new Map<string, number>();
    for (const svc of store.serviceStates) {
      const latest = svc.sparkline[svc.sparkline.length - 1];
      if (latest && latest.mem_mb > 0) {
        map.set(svc.project_id, (map.get(svc.project_id) ?? 0) + latest.mem_mb);
      }
    }
    for (const u of unreg) {
      if (u.project_id && u.mem_mb > 0) {
        map.set(u.project_id, (map.get(u.project_id) ?? 0) + u.mem_mb);
      }
    }
    return map;
  }, [store.serviceStates, unreg]);

  const expiringSSHHosts = useMemo(
    () => (store.sshHosts ?? []).filter((h) => h.days_until_expiry !== undefined && h.days_until_expiry <= 7),
    [store.sshHosts],
  );
  const alertSSHHosts = useMemo(
    () =>
      (store.sshHosts ?? []).filter((h) => {
        const pr = store.sshProbes[h.id];
        return Boolean(pr && (!pr.reachable || pr.alert || pr.disk_pct >= 90));
      }),
    [store.sshHosts, store.sshProbes],
  );

  const pendingCategories =
    (unreg.length > 0 ? 1 : 0) +
    (dirtyProjects.length > 0 ? 1 : 0) +
    (hasSpaceIssue ? 1 : 0) +
    (syncBehind > 0 ? 1 : 0) +
    (expiringSSHHosts.length > 0 ? 1 : 0) +
    (alertSSHHosts.length > 0 ? 1 : 0);

  const adoptAllInferable = async () => {
    setBusyAction("adoptAll");
    setLocalError(null);
    try {
      for (const u of inferable) {
        if (!u.project_name || !u.project_dir) continue;
        await berthApi.adoptUnregistered(
          u.project_name,
          u.project_dir,
          u.short_label,
          u.cmdline || u.short_label,
          u.ports[0] ?? 0,
        );
      }
      await store.refreshRuntime(true);
      await store.refreshFleet(true);
      store.showToast(`已将 ${inferable.length} 个进程归属到各自项目`);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyAction(null);
    }
  };

  const ignoreDaemonKind = async () => {
    setBusyAction("ignoreDaemon");
    setLocalError(null);
    try {
      const next = Array.from(new Set([...store.ignoredPatterns, "gradle", "kotlin", "esbuild"]));
      await berthApi.setIgnoredPatterns(next);
      await store.refreshRuntime(true);
      await store.refreshSync(false);
      store.showToast("已写入忽略规则，可在「开发环境 · 环境规则」随时撤销");
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyAction(null);
    }
  };

  const sortedRunning = useMemo(() => {
    return [...runningProjects].sort((a, b) => {
      const ua = unregCountByProjectId.get(a.id) ?? 0;
      const ub = unregCountByProjectId.get(b.id) ?? 0;
      if (ub !== ua) return ub - ua;
      return b.running_count - a.running_count;
    });
  }, [runningProjects, unregCountByProjectId]);

  const activePortByProjectId = useMemo(() => {
    const map = new Map<string, number>();
    for (const svc of store.serviceStates) {
      if (svc.status === "running" && svc.port && svc.port > 0 && !map.has(svc.project_id)) {
        map.set(svc.project_id, svc.port);
      }
    }
    for (const u of unreg) {
      if (u.project_id && u.ports.length > 0 && !map.has(u.project_id)) {
        map.set(u.project_id, u.ports[0]);
      }
    }
    return map;
  }, [store.serviceStates, unreg]);

  const recentProjects = useMemo(() => {
    return [...projects]
      .sort((a, b) => (b.git.last_commit_at || "").localeCompare(a.git.last_commit_at || ""))
      .slice(0, 3);
  }, [projects]);

  const hotDiskPct = useMemo(() => {
    const disks = store.volumes ?? store.storage?.placement.disks ?? [];
    const hot = disks.find((d) => d.media === "ssd") ?? disks[0];
    const total = hot?.total_bytes ?? 0;
    const free = hot?.free_bytes ?? 0;
    if (total <= 0) return undefined;
    return Math.round(((total - free) / total) * 100);
  }, [store.volumes, store.storage?.placement.disks]);

  const shownRunning = showAllRunning ? sortedRunning : sortedRunning.slice(0, 5);

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError ?? store.runtimeReadError} onDismiss={() => setLocalError(null)} />

      <MetricStrip
        ariaLabel="本机开发态势"
        items={[
          {
            key: "projects",
            label: "运行中项目",
            value: `${runningProjects.length} / ${projects.length}`,
            sub: runningProjects.length > 0 ? `${store.serviceStates.filter((s) => s.status === "running").length} 个受管服务` : "前往项目启动",
            tone: runningProjects.length > 0 ? "ok" : undefined,
            onClick: () => store.navigate({ workspace: "projects" }),
          },
          {
            key: "ports",
            label: "开发端口",
            value: String(devListeners.length),
            sub: `共 ${allListeners.length} 个监听`,
            onClick: () => store.navigate({ workspace: "machine", machineTab: "ports" }),
          },
          {
            key: "pending",
            label: "待处理",
            value: pendingCategories === 0 ? "正常" : `${pendingCategories} 项`,
            sub: pendingCategories === 0 ? "门禁与空间健康" : `未登记 ${unreg.length} · 改动 ${dirtyProjects.length}`,
            tone: unreg.length > 0 || lowDisk || expiringSSHHosts.length > 0 || alertSSHHosts.length > 0 ? "warn" : pendingCategories > 0 ? "neutral" : "ok",
            onClick: () => document.getElementById("overview-pending-section")?.scrollIntoView({ behavior: "smooth", block: "start" }),
          },
          {
            key: "disk",
            label: "热盘剩余",
            value: store.summary && store.summary.hot_free_gb >= 0 ? `${Math.round(store.summary.hot_free_gb)} GB` : "未知",
            sub: store.summary?.placement_state === "ok" ? "放置健康" : "建议检查空间",
            tone: lowDisk ? "warn" : "ok",
            progressPct: hotDiskPct,
            onClick: () => store.navigate({ workspace: "space", spaceTab: "volumes" }),
          },
        ]}
      />

      <div className="desktop-dual-pane">
      <div id="overview-pending-section">
        <SurfacePanel title="待处理" flush>
          {pendingCategories === 0 ? (
            <ListRow
              leading={<IconTile icon="check" tone="ok" />}
              title="当前没有待处理异常"
              detail="门禁、空间与配置同步均正常"
            />
          ) : (
            <>
              {unreg.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="terminal" tone="danger" />}
                  title={`${unreg.length} 个未登记进程`}
                  meta={
                    unregProjectCounts.length > 0
                      ? unregProjectCounts
                          .slice(0, 3)
                          .map((it) => `${it.label} ×${it.count}`)
                          .join(" · ")
                      : undefined
                  }
                  detail={`${inferable.length} 个可推断归属 · ${unknownUnreg.length} 个无法推断${daemonUnreg.length > 0 ? ` · 含 ${daemonUnreg.length} 个构建守护进程` : ""}`}
                  actions={
                    <>
                      {inferable.length > 0 ? (
                        <ActionButton
                          size="sm"
                          variant="primary"
                          title="将可识别项目目录的未登记进程登记为各自项目的受管服务"
                          busy={busyAction === "adoptAll"}
                          onClick={() => void adoptAllInferable()}
                        >
                          全部归属 {inferable.length} 个
                        </ActionButton>
                      ) : null}
                      {daemonUnreg.length > 0 ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          title="将 gradle、kotlin、esbuild 等构建守护进程写入忽略规则"
                          busy={busyAction === "ignoreDaemon"}
                          onClick={() => void ignoreDaemonKind()}
                        >
                          忽略守护进程
                        </ActionButton>
                      ) : null}
                      <ActionButton
                        size="sm"
                        onClick={() => store.navigate({ workspace: "machine", machineTab: "gate" })}
                      >
                        查看…
                      </ActionButton>
                    </>
                  }
                />
              ) : null}

              {dirtyProjects.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="code" tone="blue" />}
                  title={`${dirtyProjects.length} 个项目有未提交或未推送改动`}
                  detail={
                    dirtyProjects
                      .slice(0, 3)
                      .map((p) =>
                        p.git.dirty_count > 0
                          ? `${p.name} ${p.git.dirty_count} 处未提交`
                          : `${p.name} ${p.git.unpushed_count} 条未推送`,
                      )
                      .join(" · ") + (dirtyProjects.length > 3 ? ` · 另外 ${dirtyProjects.length - 3} 个` : "")
                  }
                  actions={
                    <ActionButton
                      size="sm"
                      onClick={() => store.navigate({ workspace: "projects", fleetFilter: "dirty" })}
                    >
                      查看…
                    </ActionButton>
                  }
                />
              ) : null}

              {hasSpaceIssue ? (
                <ListRow
                  leading={<IconTile icon="storage" tone={lowDisk ? "warn" : "blue"} />}
                  title={`热盘剩余 ${store.summary && store.summary.hot_free_gb >= 0 ? `${Math.round(store.summary.hot_free_gb)} GB` : "未知"}${reclaimableBytes > 0 ? ` · 约 ${formatBytes(reclaimableBytes)} 可回收` : ""}`}
                  detail={
                    placementItems.length > 0
                      ? `另有 ${placementItems.length} 条目录放置建议待确认`
                      : "低于安全余量阈值"
                  }
                  actions={
                    <>
                      <ActionButton
                        size="sm"
                        onClick={() => store.navigate({ workspace: "space", spaceTab: "recycle" })}
                      >
                        去回收…
                      </ActionButton>
                      {placementItems.length > 0 ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => store.navigate({ workspace: "space", spaceTab: "volumes" })}
                        >
                          放置建议 {placementItems.length}
                        </ActionButton>
                      ) : null}
                    </>
                  }
                />
              ) : null}

              {syncBehind > 0 ? (
                <ListRow
                  leading={<IconTile icon="refresh" tone="accent" />}
                  title={`跨端规则同步落后 ${syncBehind} 次提交`}
                  detail="同步仓库有新提交待拉取"
                  actions={
                    <ActionButton
                      size="sm"
                      onClick={() => store.navigate({ workspace: "settings", settingsTab: "sync" })}
                    >
                      前往同步…
                    </ActionButton>
                  }
                />
              ) : null}

              {expiringSSHHosts.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="server" tone="danger" />}
                  title={`${expiringSSHHosts.length} 台 VPS 远程主机即将到期或已过期`}
                  detail={expiringSSHHosts
                    .slice(0, 3)
                    .map((h) =>
                      (h.days_until_expiry ?? 0) < 0
                        ? `${h.name} 已过期 ${Math.abs(h.days_until_expiry ?? 0)} 天`
                        : `${h.name} 剩 ${h.days_until_expiry} 天${h.provider ? ` (${h.provider})` : ""}`,
                    )
                    .join(" · ")}
                  actions={
                    <>
                      {expiringSSHHosts[0]?.renew_url ? (
                        <ActionButton
                          size="sm"
                          variant="primary"
                          onClick={() =>
                            void berthApi
                              .launchOpener(
                                "system",
                                expiringSSHHosts[0].project_id ?? "",
                                "",
                                0,
                                expiringSSHHosts[0].id,
                                expiringSSHHosts[0].renew_url,
                              )
                              .catch((e) => setLocalError(classifyError(e as Error)))
                          }
                        >
                          立即续费
                        </ActionButton>
                      ) : null}
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          store.setActiveSSHHostId(expiringSSHHosts[0].id);
                          store.navigate({ workspace: "hosts", hostsTab: "backup" });
                        }}
                      >
                        零停机迁出…
                      </ActionButton>
                    </>
                  }
                />
              ) : null}

              {alertSSHHosts.length > 0 ? (
                <ListRow
                  leading={<IconTile icon="server" tone="warn" />}
                  title={`${alertSSHHosts.length} 台远程主机有负载或连通性告警`}
                  detail={alertSSHHosts
                    .slice(0, 3)
                    .map((h) => {
                      const pr = store.sshProbes[h.id];
                      return `${h.name}：${pr?.alert || (!pr?.reachable ? "不可达" : `磁盘 ${pr.disk_pct}%`)}`;
                    })
                    .join(" · ")}
                  actions={
                    <ActionButton
                      size="sm"
                      onClick={() => store.navigate({ workspace: "hosts", hostsTab: "vault" })}
                    >
                      查看主机…
                    </ActionButton>
                  }
                />
              ) : null}
            </>
          )}
        </SurfacePanel>
      </div>

      <SurfacePanel
        title={runningProjects.length > 0 ? `运行中项目` : `最近活跃项目`}
        meta={runningProjects.length > 0 ? `${runningProjects.length} 个运行中` : undefined}
        actions={
          <ActionButton size="sm" variant="ghost" onClick={() => store.navigate({ workspace: "projects" })}>
            全部项目
          </ActionButton>
        }
        flush
      >
        {runningProjects.length === 0 ? (
          recentProjects.length === 0 ? (
            <EmptyState
              summary="当前没有运行中的受管项目"
              actionLabel="前往项目页启动"
              onAction={() => store.navigate({ workspace: "projects" })}
            />
          ) : (
            recentProjects.map((p) => (
              <ListRow
                key={p.id}
                leading={<IconTile icon="fleet" iconSrc={p.logo_data_url} />}
                title={p.name}
                meta={p.git.branch || p.kind}
                detail={p.local_path}
                actions={
                  <ActionButton
                    size="sm"
                    onClick={() => store.navigate({ workspace: "projects", openProjectId: p.id })}
                  >
                    打开
                  </ActionButton>
                }
                onContextMenu={(e) => {
                  e.preventDefault();
                  setProjMenu({ project: p, anchor: menuAnchor(e) });
                }}
              />
            ))
          )
        ) : (
          <>
            {shownRunning.map((p) => {
              const projUnreg = unregCountByProjectId.get(p.id) ?? 0;
              const memMb = projectMemMb.get(p.id) ?? 0;
              const port = activePortByProjectId.get(p.id);
              return (
                <ListRow
                  key={p.id}
                  leading={
                    <IconTile
                      icon="fleet"
                      iconSrc={p.logo_data_url}
                      dotTone={projUnreg > 0 ? "warn" : "ok"}
                    />
                  }
                  title={p.name}
                  meta={
                    <span className="tabular-nums">
                      {p.running_count} 个服务
                      {memMb > 0 ? ` · ${Math.round(memMb)} MB` : ""}
                      {projUnreg > 0 ? ` · 未登记 ${projUnreg}` : ""}
                    </span>
                  }
                  detail={p.git.branch || p.local_path}
                  status={
                    <span className="toolbar-row">
                      <StatusBadge tone="ok" label={`${p.running_count} 运行中`} />
                      {port ? (
                        <CopyPill
                          label={`:${port}`}
                          value={`http://localhost:${port}`}
                          title={`点击在浏览器打开 http://localhost:${port}`}
                          onActivate={() =>
                            void berthApi.openLocalURL(port).catch((e) => setLocalError(classifyError(e as Error)))
                          }
                        />
                      ) : null}
                    </span>
                  }
                  actions={
                    <span className="toolbar-row">
                      <IconButton
                        icon="external"
                        label={`在新窗口打开 ${p.name}`}
                        onClick={() =>
                          void berthApi
                            .openProjectWindow(p.id, p.name, "services")
                            .catch((e) => setLocalError(classifyError(e as Error)))
                        }
                      />
                      <ActionButton
                        size="sm"
                        onClick={() => store.navigate({ workspace: "projects", openProjectId: p.id })}
                      >
                        打开
                      </ActionButton>
                    </span>
                  }
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setProjMenu({ project: p, anchor: menuAnchor(e) });
                  }}
                />
              );
            })}
            {runningProjects.length > 5 ? (
              <div className="table-foot-row">
                <ActionButton size="sm" variant="ghost" onClick={() => setShowAllRunning((v) => !v)}>
                  {showAllRunning ? "收起" : `显示全部 ${runningProjects.length} 个`}
                </ActionButton>
              </div>
            ) : null}
          </>
        )}
      </SurfacePanel>
      </div>

      {projMenu ? (
        <AnchoredMenu
          anchor={projMenu.anchor}
          label={`项目 ${projMenu.project.name} 操作`}
          onClose={() => setProjMenu(null)}
          items={[
            {
              label: "在新窗口打开项目",
              action: () =>
                void berthApi
                  .openProjectWindow(projMenu.project.id, projMenu.project.name, "services")
                  .catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: "打开项目详情",
              action: () => store.navigate({ workspace: "projects", openProjectId: projMenu.project.id }),
            },
            {
              label: "打开本地目录",
              action: () =>
                void berthApi
                  .openDirectory(projMenu.project.local_path)
                  .catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: "复制本地路径",
              action: () => {
                void navigator.clipboard
                  .writeText(projMenu.project.local_path)
                  .then(() => store.showToast("已复制本地路径"))
                  .catch(() => undefined);
              },
            },
            {
              label: "停止全部服务",
              danger: true,
              dividerBefore: true,
              action: () =>
                void store
                  .controlServices("stop", projMenu.project.id)
                  .catch((e) => setLocalError(classifyError(e as Error))),
            },
          ]}
        />
      ) : null}
    </div>
  );
}

/**
 * 一级菜单「设备 · 本机」工作区（ADR 0020 / 0022 / 0031）：
 * 子页签：资源（去重单卡 MeterRow + 稳定防跳进程表）/ 进程与门禁 / 端口 / Docker 引擎。
 */
export function MachineWorkspace({
  standaloneTab,
}: {
  standaloneTab?: "ports" | "docker";
} = {}) {
  const store = useBerthStore();
  const { setMachineTab, refreshRuntime, refreshMachine } = store;
  useEffect(() => {
    if (!standaloneTab) return;
    setMachineTab(standaloneTab);
    void refreshRuntime(false);
    void refreshMachine(false);
  }, [standaloneTab, setMachineTab, refreshRuntime, refreshMachine]);
  const [portScope, setPortScope] = useState<"dev" | "unreg" | "sys" | "all">("dev");
  const [portQuery, setPortQuery] = useState("");
  const [dockerScope, setDockerScope] = useState<"all" | "running" | "stopped">("all");
  const [dockerQuery, setDockerQuery] = useState("");
  const [killTarget, setKillTarget] = useState<{ u: UnregisteredService; port?: number } | null>(null);
  const [killError, setKillError] = useState<StructuredUIError | null>(null);
  const [adoptRestartTarget, setAdoptRestartTarget] = useState<{
    u: UnregisteredService;
    projectName: string;
    projectDir: string;
  } | null>(null);
  const [adoptRestartError, setAdoptRestartError] = useState<StructuredUIError | null>(null);
  const [busyGateKey, setBusyGateKey] = useState<string | null>(null);
  const [busyContainerId, setBusyContainerId] = useState<string | null>(null);
  const [assignTargetProj, setAssignTargetProj] = useState<Record<string, string>>({});
  const [rowMenu, setRowMenu] = useState<{ label: string; anchor: MenuAnchorPoint; items: AnchoredMenuItem[] } | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const openContextMenu = (event: MouseEvent<HTMLElement>, label: string, items: AnchoredMenuItem[]) => {
    event.preventDefault();
    setRowMenu({ label, anchor: menuAnchor(event), items });
  };

  const copyText = (text: string, toastText: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => store.showToast(toastText))
      .catch(() => undefined);
  };

  const mon = store.monitor;
  const unregList = useMemo(() => store.runtime?.unregistered ?? [], [store.runtime?.unregistered]);
  const unregByPid = useMemo(() => new Map(unregList.map((u) => [u.identity.pid, u])), [unregList]);
  const unregGroups = useMemo(() => groupUnregisteredByProject(unregList), [unregList]);

  const portListeners = store.runtime?.port_listeners;
  const portBands = store.runtime?.port_bands;
  const driftPorts = useMemo(() => {
    const set = new Set<number>();
    for (const v of store.runtime?.gate_violations ?? []) {
      if (v.port && v.port > 0 && (v.code === "port_drift" || v.code.includes("drift"))) {
        set.add(v.port);
      }
    }
    return set;
  }, [store.runtime?.gate_violations]);
  // 只依赖端口字段：runtime 里进程、服务等其他字段变化时不重算端口列表。
  const allSlots = useMemo(() => {
    const raw = portListeners ?? portBands?.flatMap((b) => b.slots) ?? [];
    return raw.filter((s) => s.kind !== "reserved");
  }, [portListeners, portBands]);

  const portCounts = useMemo(
    () => ({
      dev: allSlots.filter((s) => s.kind !== "external").length,
      unreg: allSlots.filter((s) => s.kind === "unregistered").length,
      sys: allSlots.filter((s) => s.kind === "external").length,
      all: allSlots.length,
    }),
    [allSlots],
  );

  const filteredPorts = useMemo(() => {
    const q = portQuery.trim().toLowerCase();
    return allSlots.filter((s: PortSlot) => {
      if (portScope === "dev" && s.kind === "external") return false;
      if (portScope === "unreg" && s.kind !== "unregistered") return false;
      if (portScope === "sys" && s.kind !== "external") return false;
      if (q && !`${s.port} ${s.owner_label} ${s.project_id ?? ""} ${s.container_name ?? ""}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [allSlots, portScope, portQuery]);

  const portGroups = useMemo(() => {
    const map = new Map<string, PortSlot[]>();
    for (const s of filteredPorts) {
      const key = s.group_label || s.project_id || (s.container_name ? "Docker 容器" : s.owner_label || "其他进程");
      const list = map.get(key) ?? [];
      list.push(s);
      map.set(key, list);
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [filteredPorts]);

  const containers = useMemo(() => store.docker?.containers ?? [], [store.docker?.containers]);
  const filteredContainers = useMemo(() => {
    const q = dockerQuery.trim().toLowerCase();
    return containers.filter((c) => {
      if (dockerScope === "running" && !c.running) return false;
      if (dockerScope === "stopped" && c.running) return false;
      if (q && !`${c.name} ${c.image_name} ${c.project ?? ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [containers, dockerScope, dockerQuery]);

  const projects = useMemo(() => (store.fleet?.projects ?? []).filter((p) => !p.archived), [store.fleet?.projects]);
  // 归属项目下拉的选项只算一次，所有未注册进程分组共用，不在每个分组渲染时重新 map。
  const projectOptions = useMemo(() => projects.map((p) => ({ value: p.id, label: p.name })), [projects]);

  const adoptItemsToProject = async (
    busyKey: string,
    projName: string,
    projDir: string,
    items: UnregisteredService[],
  ) => {
    setBusyGateKey(busyKey);
    setLocalError(null);
    try {
      for (const u of items) {
        await berthApi.adoptUnregistered(
          projName,
          projDir,
          u.short_label,
          u.cmdline || u.short_label,
          u.ports[0] ?? 0,
        );
      }
      await store.refreshRuntime(true);
      await store.refreshFleet(true);
      store.showToast(items.length > 1 ? `已将 ${items.length} 个进程归属到 ${projName}` : `已将 ${items[0]?.short_label ?? "进程"} 收编到 ${projName}`);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyGateKey(null);
    }
  };

  const ignoreProcessLabel = async (label: string) => {
    setLocalError(null);
    try {
      const next = Array.from(new Set([...store.ignoredPatterns, label]));
      await berthApi.setIgnoredPatterns(next);
      await store.refreshRuntime(true);
      await store.refreshSync(false);
      store.showToast(`已将 ${label} 加入忽略规则`);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    }
  };

  const stopProcess = async (u: UnregisteredService) => {
    setBusyGateKey(`kill:${u.identity.pid}`);
    setKillError(null);
    try {
      const snap = await berthApi.stopUnregistered(u.identity);
      setKillTarget(null);
      await store.refreshRuntime(false, snap);
      store.showToast(`已停止 ${u.short_label} (PID ${u.identity.pid})`);
    } catch (err) {
      setKillError(classifyError(err as Error));
    } finally {
      setBusyGateKey(null);
    }
  };

  if (!store.runtime && !mon) {
    return <SkeletonPanel rows={4} error={store.runtimeReadError} onRetry={() => void store.refreshRuntime(true)} />;
  }

  const memPct = mon?.mem_pct ?? store.memory?.used_pct ?? 0;
  const memValueText =
    store.memory && Number.isFinite(store.memory.total_gb) && Number.isFinite(store.memory.available_gb)
      ? `${Math.max(0, store.memory.total_gb - store.memory.available_gb).toFixed(1)} / ${store.memory.total_gb.toFixed(0)} GB`
      : mon
        ? `${Math.round(mon.mem_pct)}%`
        : "未知";
  const diskBps = mon ? mon.disk_read_bps + mon.disk_write_bps : 0;
  const diskPct = mon ? Math.min(100, (diskBps / (200 * 1024 * 1024)) * 100) : 0;
  const netBps = mon ? mon.net_rx_bps + mon.net_tx_bps : 0;
  const netPct = mon ? Math.min(100, (netBps / (50 * 1024 * 1024)) * 100) : 0;

  const activeMachineTab = standaloneTab ?? store.machineTab;

  return (
    <ViewStage activeKey={activeMachineTab} className="workspace-stack">
      <div className="workspace-stack">
      <FeedbackBanner error={localError ?? store.runtimeReadError} onDismiss={() => setLocalError(null)} />

      {activeMachineTab === "resources" ? (
        <>
          <SurfacePanel
            title="硬件负载"
            actions={
              <ActionButton
                size="sm"
                variant="ghost"
                icon="external"
                onClick={() =>
                  void berthApi
                    .openToolWindow("task-manager", "/?view=task-manager", "迷你任务管理器", 681, 581, true)
                    .catch((e) => setLocalError(classifyError(e as Error)))
                }
              >
                迷你任务管理器
              </ActionButton>
            }
          >
            <div className="meter-list">
              <MeterRow label="CPU" pct={mon?.cpu_pct ?? 0} valueText={mon ? `${Math.round(mon.cpu_pct)}%` : "未知"} />
              <MeterRow label="内存" pct={memPct} valueText={memValueText} />
              {mon?.gpu_pct != null ? (
                <MeterRow label="GPU" pct={mon.gpu_pct} valueText={`${Math.round(mon.gpu_pct)}%`} />
              ) : null}
              <MeterRow
                label="磁盘读写"
                pct={diskPct}
                valueText={mon ? `${formatShortRate(mon.disk_read_bps)} / ${formatShortRate(mon.disk_write_bps)}` : "未知"}
                tone="accent"
              />
              <MeterRow
                label="网络收发"
                pct={netPct}
                valueText={mon ? `↓${formatShortRate(mon.net_rx_bps)} ↑${formatShortRate(mon.net_tx_bps)}` : "未知"}
                tone="ok"
              />
            </div>
            {store.memory ? (
              <MemoryBreakdownBar sample={store.memory} platform={detectClientPlatform()} />
            ) : null}
          </SurfacePanel>

          <TaskManager embedded />
        </>
      ) : null}

      {activeMachineTab === "gate" ? (
        <>
          {(store.runtime?.gate_violations ?? []).length > 0 ? (
            <SurfacePanel title={`门禁违规 · ${store.runtime?.gate_violations.length ?? 0}`} flush>
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>项目</th>
                      <th>问题</th>
                      <th>处理建议</th>
                      <th className="col-center">级别</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(store.runtime?.gate_violations ?? []).map((v, i) => (
                      <tr key={`${v.project_id}-${i}`}>
                        <td><strong>{v.project_name}</strong></td>
                        <td>{v.summary}</td>
                        <td><span className="collection-note">{v.remediation}</span></td>
                        <td className="col-center">
                          <StatusBadge
                            tone={v.severity === "blocked" ? "danger" : "warn"}
                            label={v.severity === "blocked" ? "拦截" : "警告"}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </SurfacePanel>
          ) : null}

          {unregGroups.length === 0 ? (
            <div className="att-card">
              <div className="att-card-head">
                <span className="att-icon" data-tone="ok" aria-hidden="true">
                  <MorphIcon name="check" />
                </span>
                <div className="att-copy">
                  <strong>没有未登记开发进程</strong>
                  <small>活跃监听端口与开发进程均已归属</small>
                </div>
              </div>
            </div>
          ) : (
            unregGroups.map((grp) => {
              const selectedProjId = assignTargetProj[grp.key] ?? projects[0]?.id ?? "";
              const selectedProj = projects.find((p) => p.id === selectedProjId) ?? projects[0];
              return (
                <CollapsibleGroup
                  key={grp.key}
                  title={grp.label}
                  count={grp.items.length}
                  defaultOpen={grp.items.length <= 5}
                  summary={grp.items.slice(0, 3).map((x) => x.short_label).join(" · ")}
                  actions={
                    grp.projectId ? (
                      <ActionButton
                        size="sm"
                        variant="primary"
                        busy={busyGateKey === `grp:${grp.key}`}
                        onClick={() =>
                          void adoptItemsToProject(
                            `grp:${grp.key}`,
                            grp.items[0]?.project_name || grp.label,
                            grp.items[0]?.project_dir || "",
                            grp.items,
                          )
                        }
                      >
                        全部归属到 {grp.label}
                      </ActionButton>
                    ) : projects.length > 0 ? (
                      <>
                        <Select
                          label="选择归属项目"
                          value={selectedProjId}
                          onChange={(val) => setAssignTargetProj((cur) => ({ ...cur, [grp.key]: val }))}
                          options={projectOptions}
                        />
                        <ActionButton
                          size="sm"
                          variant="primary"
                          disabled={!selectedProj}
                          disabledReason={!selectedProj ? "请先选择一个目标项目" : undefined}
                          busy={busyGateKey === `grp:${grp.key}`}
                          onClick={() => {
                            if (!selectedProj) return;
                            void adoptItemsToProject(`grp:${grp.key}`, selectedProj.name, selectedProj.local_path, grp.items);
                          }}
                        >
                          归属到所选项目
                        </ActionButton>
                      </>
                    ) : null
                  }
                >
                  <SurfacePanel flush>
                    <div className="table-scroll">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>进程</th>
                            <th>类型</th>
                            <th className="col-num">PID</th>
                            <th className="col-num">端口</th>
                            <th className="col-num">内存</th>
                            <th className="col-actions">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {grp.items.map((u) => {
                            const adoptName = grp.projectId ? u.project_name || grp.label : selectedProj?.name || "";
                            const adoptDir = grp.projectId ? u.project_dir || "" : selectedProj?.local_path || "";
                            return (
                              <Fragment key={u.identity.pid}>
                                <tr
                                  onContextMenu={(e) =>
                                    openContextMenu(e, `进程 ${u.short_label} 操作`, [
                                      ...(adoptName
                                        ? [
                                            {
                                              label: `停止并接管到 ${adoptName}`,
                                              action: () => {
                                                setAdoptRestartError(null);
                                                setAdoptRestartTarget({
                                                  u,
                                                  projectName: adoptName,
                                                  projectDir: adoptDir,
                                                });
                                              },
                                            },
                                            {
                                              label: `收编到 ${adoptName}`,
                                              action: () =>
                                                void adoptItemsToProject(`one:${u.identity.pid}`, adoptName, adoptDir, [u]),
                                            },
                                          ]
                                        : []),
                                      {
                                        label: `复制 PID (${u.identity.pid})`,
                                        action: () => copyText(String(u.identity.pid), `已复制 PID ${u.identity.pid}`),
                                      },
                                      ...(u.cmdline
                                        ? [
                                            {
                                              label: "复制命令行",
                                              action: () => copyText(u.cmdline, "已复制命令行"),
                                            },
                                          ]
                                        : []),
                                      {
                                        label: "忽略此类进程",
                                        action: () => void ignoreProcessLabel(u.short_label),
                                      },
                                      {
                                        label: "停止进程",
                                        danger: true,
                                        dividerBefore: true,
                                        action: () => setKillTarget({ u }),
                                      },
                                    ])
                                  }
                                >
                                  <td>
                                    <Tooltip
                                      label={
                                        [
                                          u.identity.exe ? `可执行文件：${u.identity.exe}` : "",
                                          u.cmdline ? `命令：${u.cmdline}` : "",
                                        ]
                                          .filter(Boolean)
                                          .join(" · ") || undefined
                                      }
                                    >
                                      <strong>{u.short_label}</strong>
                                    </Tooltip>
                                    {u.cwd || u.cmdline ? (
                                      <Tooltip
                                        label={
                                          [
                                            u.cmdline ? `命令：${u.cmdline}` : "",
                                            u.identity.exe ? `可执行文件：${u.identity.exe}` : "",
                                            u.cwd ? `目录：${u.cwd}` : "",
                                          ]
                                            .filter(Boolean)
                                            .join(" · ") || undefined
                                        }
                                      >
                                        <span className="table-cell-sub">
                                          {u.cwd || u.cmdline}
                                        </span>
                                      </Tooltip>
                                    ) : null}
                                  </td>
                                  <td>
                                    <span className="tag-pill">{workloadLabel(u.workload_kind)}</span>
                                  </td>
                                  <td className="col-num">{u.identity.pid}</td>
                                  <td className="col-num">
                                    {u.ports.length > 0 ? (
                                      <span className="table-row-actions">
                                        {u.ports.slice(0, 2).map((port) => (
                                          <CopyPill
                                            key={port}
                                            label={`:${port}`}
                                            value={`http://localhost:${port}`}
                                            title={`点击在浏览器打开 http://localhost:${port}`}
                                            onActivate={() =>
                                              void berthApi
                                                .openLocalURL(port)
                                                .catch((err) => setLocalError(classifyError(err as Error)))
                                            }
                                          />
                                        ))}
                                        {u.ports.length > 2 ? (
                                          <Tooltip label={`全部监听端口：${u.ports.map((p) => `:${p}`).join(", ")}`}>
                                            <span className="collection-note tabular-nums">+{u.ports.length - 2}</span>
                                          </Tooltip>
                                        ) : null}
                                      </span>
                                    ) : (
                                      "—"
                                    )}
                                  </td>
                                  <td className="col-num">{Math.round(u.mem_mb)} MB</td>
                                  <td className="col-actions">
                                    <span className="table-row-actions row-hover-actions">
                                      {adoptName ? (
                                        <>
                                          <ActionButton
                                            size="sm"
                                            variant="ghost"
                                            title="先停止当前进程释放端口，再写入服务配置由 Berth 托管重启（需确认）"
                                            busy={busyGateKey === `adoptrestart:${u.identity.pid}`}
                                            onClick={() => {
                                              setAdoptRestartError(null);
                                              setAdoptRestartTarget({
                                                u,
                                                projectName: adoptName,
                                                projectDir: adoptDir,
                                              });
                                            }}
                                          >
                                            停止并接管
                                          </ActionButton>
                                          <ActionButton
                                            size="sm"
                                            variant="ghost"
                                            title="保持当前进程不断连，直接将其启动命令登记为项目受管服务"
                                            busy={busyGateKey === `one:${u.identity.pid}`}
                                            onClick={() =>
                                              void adoptItemsToProject(`one:${u.identity.pid}`, adoptName, adoptDir, [u])
                                            }
                                          >
                                            收编为服务
                                          </ActionButton>
                                        </>
                                      ) : null}
                                      <ActionButton
                                        size="sm"
                                        variant="ghost"
                                        title={`将 ${u.short_label} 加入忽略规则，不再作为未登记进程告警`}
                                        onClick={() => void ignoreProcessLabel(u.short_label)}
                                      >
                                        忽略
                                      </ActionButton>
                                      <ActionButton
                                        size="sm"
                                        variant="ghost"
                                        title={`安全核验 PID ${u.identity.pid} 身份后强制结束该进程（需二次确认）`}
                                        onClick={() =>
                                          setKillTarget({ u })
                                        }
                                      >
                                        停止
                                      </ActionButton>
                                    </span>
                                  </td>
                                </tr>
                              </Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </SurfacePanel>
                </CollapsibleGroup>
              );
            })
          )}
        </>
      ) : null}

      {activeMachineTab === "ports" ? (
        <>
          <div className="desktop-toolbar">
            <div className="desktop-toolbar-lead">
              <FilterChipBar<"dev" | "unreg" | "sys" | "all">
                ariaLabel="筛选端口范围"
                value={portScope}
                onChange={setPortScope}
                items={[
                  { value: "dev", label: "开发相关", count: portCounts.dev },
                  { value: "unreg", label: "未登记", count: portCounts.unreg },
                  { value: "sys", label: "系统与应用", count: portCounts.sys },
                  { value: "all", label: "全部", count: portCounts.all },
                ]}
              />
            </div>
            <div className="desktop-toolbar-actions">
              <SearchField
                label="查找端口或进程"
                value={portQuery}
                onChange={setPortQuery}
                placeholder="查找端口、进程或项目…"
              />
              {!standaloneTab ? (
                <>
                  <IconButton
                    icon="external"
                    label="在新窗口打开本机监听端口"
                    onClick={() =>
                      void berthApi.openPortsWindow().catch((e) => setLocalError(classifyError(e as Error)))
                    }
                  />
                  <IconButton
                    icon="container"
                    label="在新窗口打开本机 Docker 引擎"
                    onClick={() =>
                      void berthApi.openDockerWindow().catch((e) => setLocalError(classifyError(e as Error)))
                    }
                  />
                </>
              ) : null}
            </div>
          </div>

          {(portBands ?? []).length > 0 ? (
            <TuckStrip
              title="端口段分布条"
              summary={`开发监听 ${portCounts.dev} · 全部 ${portCounts.all}`}
              storageKey="machine.portBandStrip"
              defaultOpen
            >
              <PortBandStrip
                bands={portBands ?? []}
                driftPorts={driftPorts}
                selectedKey={
                  portQuery.trim()
                    ? (() => {
                        const hit = allSlots.find((s) => String(s.port) === portQuery.trim());
                        return hit ? listenerKey(hit) : null;
                      })()
                    : null
                }
                onSelectSlot={(slot) => {
                  setPortQuery(String(slot.port));
                  if (portScope === "dev" && slot.kind === "external") {
                    setPortScope("all");
                  } else if (portScope === "unreg" && slot.kind !== "unregistered") {
                    setPortScope("all");
                  } else if (portScope === "sys" && slot.kind !== "external") {
                    setPortScope("all");
                  }
                }}
              />
            </TuckStrip>
          ) : null}

          {(store.runtime?.port_diagnostics ?? []).length > 0 ? (
            <SurfacePanel title="端口与暴露面诊断" flush>
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th className="col-num">端口</th>
                      <th>所属</th>
                      <th>诊断说明</th>
                      <th className="col-center">类型</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(store.runtime?.port_diagnostics ?? []).map((diag, idx) => (
                      <tr key={`${diag.port}-${idx}`}>
                        <td className="col-num">
                          <CopyPill
                            label={`:${diag.port}`}
                            value={`http://localhost:${diag.port}`}
                            title={`点击在浏览器打开 http://localhost:${diag.port}`}
                            tone="neutral"
                            onActivate={() =>
                              void berthApi
                                .openLocalURL(diag.port)
                                .catch((e) => setLocalError(classifyError(e as Error)))
                            }
                          />
                        </td>
                        <td>{diag.owner_label || "—"}</td>
                        <td><span className="collection-note">{diag.message}</span></td>
                        <td className="col-center">
                          <StatusBadge
                            tone="warn"
                            label={diag.kind === "reserved" ? "系统保留端口" : "全网卡暴露"}
                            tooltip={
                              diag.kind === "reserved"
                                ? "位于操作系统动态保留端口区间，绑定可能不稳定"
                                : "监听 0.0.0.0 或 ::，同一局域网设备可直接访问该开发端口"
                            }
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </SurfacePanel>
          ) : null}

          {portGroups.length === 0 ? (
            <SurfacePanel>
              <EmptyState summary="当前筛选条件下没有监听端口" />
            </SurfacePanel>
          ) : (
            portGroups.map(([groupName, slots]) => (
              <CollapsibleGroup
                key={groupName}
                title={groupName}
                count={slots.length}
                defaultOpen={slots.length <= 6}
                summary={slots.slice(0, 8).map((s) => `:${s.port}`).join(" · ")}
              >
                <SurfacePanel flush>
                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th className="col-num">端口</th>
                          <th>进程 / 服务</th>
                          <th>地址 / PID</th>
                          <th className="col-center">来源</th>
                          <th className="col-actions">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {slots.map((s) => {
                          const unregMatch = s.pid > 0 ? unregByPid.get(s.pid) : undefined;
                          const rowKey = `${s.port}-${s.pid}-${s.container_id ?? ""}`;
                          return (
                            <Fragment key={rowKey}>
                              <tr
                                onContextMenu={(e) =>
                                  openContextMenu(e, `端口 :${s.port} 操作`, [
                                    {
                                      label: `打开 http://localhost:${s.port}`,
                                      action: () =>
                                        void berthApi
                                          .openLocalURL(s.port)
                                          .catch((err) => setLocalError(classifyError(err as Error))),
                                    },
                                    {
                                      label: "复制本地地址",
                                      action: () =>
                                        copyText(`http://localhost:${s.port}`, `已复制 http://localhost:${s.port}`),
                                    },
                                    {
                                      label: `复制端口号 (${s.port})`,
                                      action: () => copyText(String(s.port), `已复制端口 ${s.port}`),
                                    },
                                    ...(s.container_id
                                      ? [
                                          {
                                            label: "复制容器 ID",
                                            action: () => copyText(s.container_id!, "已复制容器 ID"),
                                          },
                                        ]
                                      : []),
                                    ...(unregMatch
                                      ? [
                                          {
                                            label: "停止监听进程",
                                            danger: true,
                                            dividerBefore: true,
                                            action: () => setKillTarget({ u: unregMatch, port: s.port }),
                                          },
                                        ]
                                      : []),
                                  ])
                                }
                              >
                                <td className="col-num">
                                  <CopyPill
                                    label={`:${s.port}`}
                                    value={`http://localhost:${s.port}`}
                                    title={`点击在浏览器打开 http://localhost:${s.port}`}
                                    tone={s.kind === "conflict" ? "warn" : "neutral"}
                                    onActivate={() =>
                                      void berthApi
                                        .openLocalURL(s.port)
                                        .catch((e) => setLocalError(classifyError(e as Error)))
                                    }
                                  />
                                </td>
                                <td>
                                  {unregMatch && (unregMatch.cmdline || unregMatch.identity.exe) ? (
                                    <Tooltip
                                      label={
                                        [
                                          unregMatch.cmdline ? `命令：${unregMatch.cmdline}` : "",
                                          unregMatch.identity.exe ? `可执行文件：${unregMatch.identity.exe}` : "",
                                        ]
                                          .filter(Boolean)
                                          .join(" · ") || undefined
                                      }
                                    >
                                      <span>{s.owner_label}</span>
                                    </Tooltip>
                                  ) : (
                                    s.owner_label
                                  )}
                                </td>
                                <td>
                                  <span className="collection-note tabular-nums">
                                    {s.addresses?.join(", ") || (s.pid > 0 ? `PID ${s.pid}` : s.container_name || "—")}
                                  </span>
                                </td>
                                <td className="col-center">
                                  <StatusBadge
                                    tone={
                                      s.kind === "conflict"
                                        ? "danger"
                                        : s.kind === "unregistered"
                                          ? "warn"
                                          : s.kind === "managed"
                                            ? "ok"
                                            : "neutral"
                                    }
                                    label={
                                      s.container_name
                                        ? "容器"
                                        : s.kind === "managed"
                                          ? "已登记"
                                          : s.kind === "unregistered"
                                            ? "未登记"
                                            : s.kind === "conflict"
                                              ? "冲突"
                                              : "外部"
                                    }
                                    tooltip={
                                      s.kind === "conflict"
                                        ? "服务声明端口与当前实际监听进程不一致"
                                        : s.kind === "unregistered"
                                          ? "未登记到 Berth 项目配置的本地开发监听进程"
                                          : undefined
                                    }
                                  />
                                </td>
                                <td className="col-actions">
                                  <span className="table-row-actions row-hover-actions">
                                    <ActionButton
                                      size="sm"
                                      variant="ghost"
                                      onClick={() =>
                                        void berthApi
                                          .openLocalURL(s.port)
                                          .catch((e) => setLocalError(classifyError(e as Error)))
                                      }
                                    >
                                      打开
                                    </ActionButton>
                                    {unregMatch?.project_name && unregMatch?.project_dir ? (
                                      <ActionButton
                                        size="sm"
                                        variant="ghost"
                                        title="先停止当前监听进程释放端口，再写入配置由 Berth 托管重启（需确认）"
                                        busy={busyGateKey === `adoptrestart:${unregMatch.identity.pid}`}
                                        onClick={() => {
                                          setAdoptRestartError(null);
                                          setAdoptRestartTarget({
                                            u: unregMatch,
                                            projectName: unregMatch.project_name!,
                                            projectDir: unregMatch.project_dir!,
                                          });
                                        }}
                                      >
                                        停止并接管
                                      </ActionButton>
                                    ) : null}
                                    {unregMatch ? (
                                      <ActionButton
                                        size="sm"
                                        variant="ghost"
                                        title={`安全核验 PID ${unregMatch.identity.pid} 身份后结束监听 :${s.port} 的进程（需二次确认）`}
                                        onClick={() =>
                                          setKillTarget({ u: unregMatch, port: s.port })
                                        }
                                      >
                                        停止
                                      </ActionButton>
                                    ) : null}
                                  </span>
                                </td>
                              </tr>
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </SurfacePanel>
              </CollapsibleGroup>
            ))
          )}
        </>
      ) : null}

      {activeMachineTab === "docker" ? (
        <>
          <div className="desktop-toolbar">
            <div className="desktop-toolbar-lead">
              <FilterChipBar<"all" | "running" | "stopped">
                ariaLabel="筛选 Docker 容器状态"
                value={dockerScope}
                onChange={setDockerScope}
                items={[
                  { value: "all", label: "全部", count: containers.length },
                  { value: "running", label: "运行中", count: containers.filter((c) => c.running).length },
                  { value: "stopped", label: "已停止", count: containers.filter((c) => !c.running).length },
                ]}
              />
            </div>
            <div className="desktop-toolbar-actions">
              <SearchField
                label="查找容器"
                value={dockerQuery}
                onChange={setDockerQuery}
                placeholder="查找容器名、镜像或项目…"
              />
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => store.navigate({ workspace: "space", spaceTab: "recycle" })}
              >
                清理闲置资源
              </ActionButton>
            </div>
          </div>

          {store.activeMenuActions("container").length === 0 ? (
            <PluginHint pluginId="lazydocker" feature="Lazydocker 容器看板" />
          ) : null}
          <SurfacePanel
            title="容器"
            meta={
              store.docker?.available
                ? `${containers.filter((c) => c.running).length} 运行中 / 共 ${containers.length} 个`
                : "引擎未连接"
            }
            flush
          >
            {!store.docker?.available ? (
              <EmptyState summary={store.docker?.unavailable_reason || "未检测到运行中的 Docker 引擎"} />
            ) : filteredContainers.length === 0 ? (
              <EmptyState summary={containers.length === 0 ? "当前没有 Docker 容器" : "当前筛选下没有匹配的容器"} />
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>容器</th>
                      <th>镜像</th>
                      <th>项目</th>
                      <th className="col-center">状态</th>
                      <th className="col-actions">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredContainers.map((c) => {
                      const controlContainer = (action: "start" | "stop" | "restart") => {
                        setBusyContainerId(c.id);
                        setLocalError(null);
                        const verb = action === "stop" ? "已停止" : action === "restart" ? "已重启" : "已启动";
                        void berthApi
                          .controlDockerContainer(c.id, action)
                          .then(() => store.refreshMachine(true))
                          .then(() => store.showToast(`${verb}容器 ${c.name}`))
                          .catch((e) => setLocalError(classifyError(e as Error)))
                          .finally(() => setBusyContainerId(null));
                      };
                      return (
                        <tr
                          key={c.id}
                          onContextMenu={(e) =>
                            openContextMenu(e, `容器 ${c.name} 操作`, [
                              {
                                label: "查看日志",
                                action: () =>
                                  void berthApi
                                    .openServiceLogWindow(c.project || "docker", c.name, c.id, true)
                                    .catch((err) => setLocalError(classifyError(err as Error))),
                              },
                              {
                                label: "重启容器",
                                action: () => controlContainer("restart"),
                              },
                              {
                                label: c.running ? "停止容器" : "启动容器",
                                danger: c.running,
                                action: () => controlContainer(c.running ? "stop" : "start"),
                              },
                              {
                                label: "复制容器 ID",
                                dividerBefore: true,
                                action: () => copyText(c.id, "已复制容器 ID"),
                              },
                              {
                                label: "复制镜像名",
                                action: () => copyText(c.image_name, "已复制镜像名"),
                              },
                            ])
                          }
                        >
                          <td>
                            <span className="table-cell-primary">
                              <strong>{c.name}</strong>
                              <CopyPill label={c.id.slice(0, 12)} value={c.id} />
                            </span>
                          </td>
                          <td><span className="collection-note">{c.image_name}</span></td>
                          <td><span className="collection-note">{c.project || "—"}</span></td>
                          <td className="col-center">
                            <StatusBadge tone={c.running ? "ok" : "neutral"} label={c.running ? "运行中" : "已停止"} />
                          </td>
                          <td className="col-actions">
                            <span className="table-row-actions row-hover-actions">
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                title="在独立日志窗口查看容器日志"
                                onClick={() =>
                                  void berthApi
                                    .openServiceLogWindow(c.project || "docker", c.name, c.id, true)
                                    .catch((err) => setLocalError(classifyError(err as Error)))
                                }
                              >
                                日志
                              </ActionButton>
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                busy={busyContainerId === c.id}
                                onClick={() => controlContainer(c.running ? "stop" : "start")}
                              >
                                {c.running ? "停止" : "启动"}
                              </ActionButton>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </SurfacePanel>
        </>
      ) : null}

      {rowMenu ? (
        <AnchoredMenu
          anchor={rowMenu.anchor}
          label={rowMenu.label}
          items={rowMenu.items}
          onClose={() => setRowMenu(null)}
        />
      ) : null}

      <ConfirmDialog
        open={Boolean(killTarget)}
        danger
        title={killTarget?.port ? `释放端口 :${killTarget.port}` : "结束进程"}
        items={killTarget ? [`${killTarget.u.short_label} (PID ${killTarget.u.identity.pid})`] : []}
        consequence={
          killTarget?.port
            ? "监听该端口的进程会被强制结束，端口立即释放。未保存的数据可能丢失，无法撤回。"
            : "进程会被强制结束，未保存的数据可能丢失，无法撤回。"
        }
        confirmLabel="结束进程"
        busy={Boolean(killTarget) && busyGateKey === `kill:${killTarget?.u.identity.pid}`}
        error={killError}
        onConfirm={() => {
          if (killTarget) void stopProcess(killTarget.u);
        }}
        onCancel={() => {
          setKillTarget(null);
          setKillError(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(adoptRestartTarget)}
        title="停止并接管进程"
        items={
          adoptRestartTarget
            ? [
                `${adoptRestartTarget.u.short_label} (PID ${adoptRestartTarget.u.identity.pid})`,
                `项目：${adoptRestartTarget.projectName}`,
                ...(adoptRestartTarget.u.ports.length > 0 ? [`端口：:${adoptRestartTarget.u.ports[0]}`] : []),
              ]
            : []
        }
        consequence="将先停止当前未登记进程并等待端口释放，写入服务配置后立即由 Berth 托管重启。"
        confirmLabel="停止并接管"
        busy={Boolean(adoptRestartTarget) && busyGateKey === `adoptrestart:${adoptRestartTarget?.u.identity.pid}`}
        error={adoptRestartError}
        onCancel={() => {
          setAdoptRestartTarget(null);
          setAdoptRestartError(null);
        }}
        onConfirm={() => {
          if (!adoptRestartTarget) return;
          const target = adoptRestartTarget;
          const svcName =
            target.u.short_label.trim().replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || "service";
          setBusyGateKey(`adoptrestart:${target.u.identity.pid}`);
          setAdoptRestartError(null);
          void berthApi
            .adoptAndRestartService(
              target.u.identity,
              target.projectName,
              target.projectDir,
              svcName,
              target.u.cmdline || target.u.identity.exe || target.u.short_label,
              target.u.ports[0] ?? 0,
              true,
            )
            .then((snap) => {
              setAdoptRestartTarget(null);
              return Promise.all([store.refreshRuntime(false, snap), store.refreshFleet(true)]);
            })
            .then(() => store.showToast(`已停止并接管 ${svcName} 到 ${target.projectName}`))
            .catch((err) => setAdoptRestartError(classifyError(err as Error)))
            .finally(() => setBusyGateKey(null));
        }}
      />
      </div>
    </ViewStage>
  );
}
