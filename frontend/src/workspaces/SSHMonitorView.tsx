import { useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError } from "../api/client";
import type { SSHHostProbe, SSHHostView } from "../api/types";
import { HostTrendSparkline } from "../charts/HostTrendSparkline";
import { HostStatusPill, describeHostLiveState } from "../charts/HostVitalMiniBars";
import { useBerthStore } from "../state/BerthStore";
import { DistroBadge } from "../ui/DistroBadge";
import { SearchField } from "../ui/controls";
import {
  ActionButton,
  EmptyState,
  FilterChipBar,
  IconButton,
  MeterRow,
  SegmentedPicker,
  SurfacePanel,
  TagPill,
} from "../ui/primitives";
import {
  formatChineseUptime,
  formatMemSummary,
  formatNetRate,
} from "./sshFormatting";

export function SSHMonitorView({ detached = false }: { detached?: boolean } = {}) {
  const store = useBerthStore();
  const hosts = store.sshHosts ?? [];
  const [query, setQuery] = useState("");
  const [envFilter, setEnvFilter] = useState<"all" | "prod" | "staging" | "dev" | "alert">("all");
  const [displayMode, setDisplayMode] = useState<"charts" | "table">("charts");
  const [probingAll, setProbingAll] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const autoProbedRef = useRef<Set<string>>(new Set());

  const focusHostInRightPane = (hostId: string) => {
    if (detached) return;
    store.focusRightDock({
      entityType: "host",
      entityId: hostId,
      workspace: "hosts",
      forceOpen: true,
    });
  };

  const { sshHosts: storeSSHHosts, refreshSSH } = store;
  useEffect(() => {
    if (storeSSHHosts === null) {
      void refreshSSH();
    }
  }, [storeSSHHosts, refreshSSH]);

  useEffect(() => {
    if (hosts.length === 0) return;
    const unprobed = hosts.filter((h) => !store.sshProbes[h.id] && !autoProbedRef.current.has(h.id));
    if (unprobed.length === 0) return;
    for (const h of unprobed) autoProbedRef.current.add(h.id);
    void Promise.all(
      unprobed.map(async (h) => {
        const snap = await berthApi.probeSSHHost(h.id).catch(() => null);
        if (snap && typeof snap.host_id === "string" && snap.host_id) {
          store.updateSSHProbe(snap);
        }
      }),
    );
  }, [hosts, store]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return hosts.filter((h) => {
      const p = store.sshProbes[h.id];
      if (envFilter === "prod" && h.env_tag !== "prod") return false;
      if (envFilter === "staging" && h.env_tag !== "staging") return false;
      if (envFilter === "dev" && (h.env_tag ?? "dev") !== "dev") return false;
      if (envFilter === "alert" && !(p?.alert || p?.reachable === false)) return false;
      if (!q) return true;
      return (
        h.name.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        (h.group ?? "").toLowerCase().includes(q) ||
        (p?.os ?? "").toLowerCase().includes(q)
      );
    });
  }, [hosts, query, envFilter, store.sshProbes]);

  const probeOne = async (h: SSHHostView) => {
    setProbingId(h.id);
    try {
      const snap = await berthApi.probeSSHHost(h.id);
      store.updateSSHProbe(snap);
    } catch (err) {
      store.setError(classifyError(err as Error));
    } finally {
      setProbingId(null);
    }
  };

  const probeAll = async () => {
    if (hosts.length === 0) return;
    setProbingAll(true);
    try {
      await Promise.all(
        hosts.map(async (h) => {
          const snap = await berthApi.probeSSHHost(h.id).catch(() => null);
          if (snap) store.updateSSHProbe(snap);
        }),
      );
      store.showToast(`已完成 ${hosts.length} 台主机实时采样`);
    } finally {
      setProbingAll(false);
    }
  };

  if (hosts.length === 0) {
    return (
      <EmptyState
        summary="尚未登记远程主机，添加主机后即可查看免装 Agent 实时趋势监控墙"
        actionLabel={detached ? undefined : "前往主机库添加"}
        onAction={detached ? undefined : () => store.setHostsTab("vault")}
      />
    );
  }

  return (
    <div className="workspace-stack" style={detached ? { padding: "var(--space-4)" } : undefined}>
      <div className="desktop-toolbar">
        <div className="desktop-toolbar-lead">
          <SearchField
            value={query}
            onChange={setQuery}
            label="筛选监控主机"
            placeholder="搜索主机名、IP、分组或发行版…"
          />
          <FilterChipBar<"all" | "prod" | "staging" | "dev" | "alert">
            ariaLabel="环境筛选"
            value={envFilter}
            items={[
              { value: "all", label: "全部", count: hosts.length },
              { value: "prod", label: "生产" },
              { value: "staging", label: "测试" },
              { value: "dev", label: "开发" },
              { value: "alert", label: "有告警" },
            ]}
            onChange={setEnvFilter}
          />
        </div>
        <div className="desktop-toolbar-actions">
          <IconButton
            icon="refresh"
            label="立即采样全部主机"
            spinning={probingAll}
            onClick={() => void probeAll()}
          />
          <SegmentedPicker
            size="sm"
            ariaLabel="监控墙视图"
            value={displayMode}
            options={[
              { value: "charts", label: "趋势宫格" },
              { value: "table", label: "紧凑表格" },
            ]}
            onChange={setDisplayMode}
          />
          {!detached ? (
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() => void berthApi.openSSHMonitorWindow().catch((e) => store.setError(classifyError(e)))}
            >
              独立窗口
            </ActionButton>
          ) : null}
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          summary="当前筛选条件下没有匹配的远程主机"
          actionLabel="重置筛选"
          onAction={() => {
            setQuery("");
            setEnvFilter("all");
          }}
        />
      ) : displayMode === "charts" ? (
        <div className="ssh-monitor-grid">
          {filtered.map((h) => {
            const p: SSHHostProbe | undefined = store.sshProbes[h.id];
            const isHostProbing = probingId === h.id || probingAll;
            const live = describeHostLiveState(h, p, undefined, isHostProbing);
            const uptimeZh = formatChineseUptime(p?.uptime);
            const isSelected =
              !detached && store.rightDockFocus?.entityType === "host" && store.rightDockFocus?.entityId === h.id;
            const disks = p?.disks && p.disks.length > 0
              ? p.disks
              : p && p.reachable
                ? [{ mount: "/", used_pct: p.disk_pct }]
                : [];

            return (
              <article
                key={h.id}
                className="ssh-monitor-card"
                data-selected={isSelected ? "true" : undefined}
                style={!detached ? { cursor: "pointer" } : undefined}
                onClick={!detached ? () => focusHostInRightPane(h.id) : undefined}
              >
                <div className="ssh-monitor-head">
                  <div className="toolbar-row" style={{ minWidth: 0, flex: 1 }}>
                    <DistroBadge distroId={p?.distro_id} osText={p?.os} dotTone={live.tone} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="toolbar-row" style={{ flexWrap: "nowrap" }}>
                        <strong
                          style={{
                            fontSize: "var(--font-heading)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {h.name}
                        </strong>
                        <TagPill
                          tone={h.env_tag === "prod" ? "indigo" : "neutral"}
                          label={h.env_tag === "prod" ? "生产" : h.env_tag === "staging" ? "测试" : "开发"}
                        />
                      </div>
                      <div
                        className="collection-note tabular-nums"
                        style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                      >
                        {h.user}@{h.host}:{h.port}
                        {p?.os ? ` · ${p.os}` : ""}
                      </div>
                    </div>
                  </div>
                  <HostStatusPill host={h} probe={p} probing={isHostProbing} />
                </div>

                {p && p.reachable ? (
                  <>
                    <div className="ssh-monitor-metrics">
                      <div className="ssh-monitor-metric">
                        <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                          <span className="collection-note">CPU</span>
                          <strong className="tabular-nums">{Math.round(p.cpu_pct)}%</strong>
                        </div>
                        <HostTrendSparkline
                          points={p.history}
                          field="cpu_pct"
                          fallbackValue={p.cpu_pct}
                          tone="blue"
                          label={`${h.name} CPU`}
                        />
                        <span className="collection-note tabular-nums">
                          {p.cpu_cores ? `${p.cpu_cores} 核` : "处理器"}
                          {p.load_avg ? ` · 负载 ${p.load_avg}` : ""}
                        </span>
                      </div>

                      <div className="ssh-monitor-metric">
                        <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                          <span className="collection-note">内存</span>
                          <strong className="tabular-nums">{Math.round(p.mem_pct)}%</strong>
                        </div>
                        <HostTrendSparkline
                          points={p.history}
                          field="mem_pct"
                          fallbackValue={p.mem_pct}
                          tone="teal"
                          label={`${h.name} 内存`}
                        />
                        <span className="collection-note tabular-nums">{formatMemSummary(p)}</span>
                      </div>
                    </div>

                    <div className="workspace-stack" style={{ gap: "var(--space-1)" }}>
                      {disks.map((d) => {
                        const diskPct = d.pct ?? d.used_pct ?? 0;
                        return (
                          <MeterRow
                            key={d.mount}
                            label={`分区 ${d.mount}`}
                            pct={diskPct}
                            valueText={
                              d.used_gb !== undefined && d.total_gb
                                ? `${diskPct}% (${d.used_gb}/${d.total_gb}G)`
                                : `${diskPct}%`
                            }
                            tone={diskPct >= 95 ? "danger" : diskPct >= 85 ? "warn" : "ok"}
                          />
                        );
                      })}
                    </div>

                    <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                      <span className="collection-note tabular-nums">
                        ↓ {formatNetRate(p.net_rx_bps)} · ↑ {formatNetRate(p.net_tx_bps)}
                        {uptimeZh ? ` · 已运行 ${uptimeZh}` : ""}
                      </span>
                      <div className="toolbar-row" onClick={(e) => e.stopPropagation()}>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={probingId === h.id}
                          onClick={() => void probeOne(h)}
                        >
                          刷新
                        </ActionButton>
                        {!detached ? (
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => focusHostInRightPane(h.id)}
                          >
                            详情
                          </ActionButton>
                        ) : null}
                        <ActionButton
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            if (detached) {
                              void berthApi.openSSHWorkbenchWindow(h.id, "");
                            } else {
                              store.openHostWorkbench(h.id);
                            }
                          }}
                        >
                          工作台
                        </ActionButton>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="panel-inset" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <span className="collection-note">
                      {p?.alert || "尚未建立采样会话，点击右侧按钮通过常驻连接池读取实时指标"}
                    </span>
                    <div className="toolbar-row" onClick={(e) => e.stopPropagation()}>
                      {!detached ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => focusHostInRightPane(h.id)}
                        >
                          详情
                        </ActionButton>
                      ) : null}
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        busy={probingId === h.id}
                        onClick={() => void probeOne(h)}
                      >
                        立即探测
                      </ActionButton>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      ) : (
        <SurfacePanel title="远程主机实时指标总表" flush>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>主机</th>
                  <th>系统</th>
                  <th style={{ textAlign: "center" }}>状态</th>
                  <th style={{ textAlign: "right" }}>延迟</th>
                  <th style={{ textAlign: "right" }}>CPU</th>
                  <th style={{ textAlign: "right" }}>内存</th>
                  <th style={{ textAlign: "right" }}>根分区</th>
                  <th style={{ textAlign: "right" }}>实时网速</th>
                  <th>运行时长</th>
                  <th style={{ textAlign: "right" }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((h) => {
                  const p = store.sshProbes[h.id];
                  const isSelected =
                    !detached && store.rightDockFocus?.entityType === "host" && store.rightDockFocus?.entityId === h.id;
                  return (
                    <tr
                      key={h.id}
                      data-selected={isSelected ? "true" : undefined}
                      style={!detached ? { cursor: "pointer" } : undefined}
                      onClick={!detached ? () => focusHostInRightPane(h.id) : undefined}
                    >
                      <td>
                        <strong>{h.name}</strong>
                        <div className="collection-note tabular-nums">{h.user}@{h.host}:{h.port}</div>
                      </td>
                      <td>{p?.os || "—"}</td>
                      <td style={{ textAlign: "center" }}>
                        <HostStatusPill host={h} probe={p} probing={probingId === h.id || probingAll} />
                      </td>
                      <td className="tabular-nums" style={{ textAlign: "right" }}>
                        {p?.reachable ? `${p.latency_ms} ms` : "—"}
                      </td>
                      <td className="tabular-nums" style={{ textAlign: "right" }}>
                        {p?.reachable ? `${Math.round(p.cpu_pct)}%` : "—"}
                      </td>
                      <td className="tabular-nums" style={{ textAlign: "right" }}>
                        {p?.reachable ? `${Math.round(p.mem_pct)}%` : "—"}
                      </td>
                      <td className="tabular-nums" style={{ textAlign: "right" }}>
                        {p?.reachable ? `${Math.round(p.disk_pct)}%` : "—"}
                      </td>
                      <td className="tabular-nums" style={{ textAlign: "right" }}>
                        {p?.reachable ? `↓${formatNetRate(p.net_rx_bps)} ↑${formatNetRate(p.net_tx_bps)}` : "—"}
                      </td>
                      <td>{formatChineseUptime(p?.uptime) || "—"}</td>
                      <td style={{ textAlign: "right" }}>
                        <div className="toolbar-row" style={{ justifyContent: "flex-end" }} onClick={(e) => e.stopPropagation()}>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={probingId === h.id}
                            onClick={() => void probeOne(h)}
                          >
                            采样
                          </ActionButton>
                          {!detached ? (
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => focusHostInRightPane(h.id)}
                            >
                              详情
                            </ActionButton>
                          ) : null}
                          <ActionButton
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              if (detached) {
                                void berthApi.openSSHWorkbenchWindow(h.id, "");
                              } else {
                                store.openHostWorkbench(h.id);
                              }
                            }}
                          >
                            工作台
                          </ActionButton>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </SurfacePanel>
      )}
    </div>
  );
}
