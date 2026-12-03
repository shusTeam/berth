import { useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError } from "../api/client";
import type { SSHHostProbe, SSHHostView } from "../api/types";
import { HostTrendSparkline } from "../charts/HostTrendSparkline";
import { HostStatusPill, describeHostLiveState } from "../charts/HostVitalMiniBars";
import { useI18n } from "../i18n";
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
  const { t } = useI18n();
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
      store.showToast(t("ssh.monitor.probedAllToast", { count: hosts.length }));
    } finally {
      setProbingAll(false);
    }
  };

  if (hosts.length === 0) {
    return (
      <EmptyState
        summary={t("ssh.monitor.emptySummary")}
        actionLabel={detached ? undefined : t("ssh.common.goToVaultAdd")}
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
            label={t("ssh.monitor.searchAria")}
            placeholder={t("ssh.monitor.searchPlaceholder")}
          />
          <FilterChipBar<"all" | "prod" | "staging" | "dev" | "alert">
            ariaLabel={t("ssh.monitor.envFilterAria")}
            value={envFilter}
            items={[
              { value: "all", label: t("ssh.env.all"), count: hosts.length },
              { value: "prod", label: t("ssh.env.prod") },
              { value: "staging", label: t("ssh.env.staging") },
              { value: "dev", label: t("ssh.env.dev") },
              { value: "alert", label: t("ssh.env.alert") },
            ]}
            onChange={setEnvFilter}
          />
        </div>
        <div className="desktop-toolbar-actions">
          <IconButton
            icon="refresh"
            label={t("ssh.monitor.probeAllBtn")}
            spinning={probingAll}
            onClick={() => void probeAll()}
          />
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.monitor.viewAria")}
            value={displayMode}
            options={[
              { value: "charts", label: t("ssh.monitor.viewCharts") },
              { value: "table", label: t("ssh.monitor.viewTable") },
            ]}
            onChange={setDisplayMode}
          />
          {!detached ? (
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() => void berthApi.openSSHMonitorWindow().catch((e) => store.setError(classifyError(e)))}
            >
              {t("ssh.common.standaloneWindow")}
            </ActionButton>
          ) : null}
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          summary={t("ssh.monitor.noMatch")}
          actionLabel={t("ssh.monitor.resetFilter")}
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
                          label={h.env_tag === "prod" ? t("ssh.env.prod") : h.env_tag === "staging" ? t("ssh.env.staging") : t("ssh.env.dev")}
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
                          {p.cpu_cores ? t("ssh.monitor.cpuCores", { count: p.cpu_cores }) : t("ssh.monitor.cpuLabel")}
                          {p.load_avg ? t("ssh.monitor.loadSuffix", { load: p.load_avg }) : ""}
                        </span>
                      </div>

                      <div className="ssh-monitor-metric">
                        <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                          <span className="collection-note">{t("ssh.monitor.memTitle")}</span>
                          <strong className="tabular-nums">{Math.round(p.mem_pct)}%</strong>
                        </div>
                        <HostTrendSparkline
                          points={p.history}
                          field="mem_pct"
                          fallbackValue={p.mem_pct}
                          tone="teal"
                          label={t("ssh.monitor.memChartLabel", { name: h.name })}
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
                            label={t("ssh.monitor.diskMount", { mount: d.mount })}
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
                        {uptimeZh ? t("ssh.monitor.uptimePrefix", { uptime: uptimeZh }) : ""}
                      </span>
                      <div className="toolbar-row" onClick={(e) => e.stopPropagation()}>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={probingId === h.id}
                          onClick={() => void probeOne(h)}
                        >
                          {t("ssh.common.refresh")}
                        </ActionButton>
                        {!detached ? (
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => focusHostInRightPane(h.id)}
                          >
                            {t("ssh.common.details")}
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
                          {t("ssh.common.workbench")}
                        </ActionButton>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="panel-inset" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <span className="collection-note">
                      {p?.alert || t("ssh.monitor.unprobedHint")}
                    </span>
                    <div className="toolbar-row" onClick={(e) => e.stopPropagation()}>
                      {!detached ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => focusHostInRightPane(h.id)}
                        >
                          {t("ssh.common.details")}
                        </ActionButton>
                      ) : null}
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        busy={probingId === h.id}
                        onClick={() => void probeOne(h)}
                      >
                        {t("ssh.common.probeNow")}
                      </ActionButton>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      ) : (
        <SurfacePanel title={t("ssh.monitor.tableTitle")} flush>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t("ssh.monitor.colHost")}</th>
                  <th>{t("ssh.monitor.colOs")}</th>
                  <th style={{ textAlign: "center" }}>{t("ssh.common.colStatus")}</th>
                  <th style={{ textAlign: "right" }}>{t("ssh.monitor.colLatency")}</th>
                  <th style={{ textAlign: "right" }}>CPU</th>
                  <th style={{ textAlign: "right" }}>{t("ssh.monitor.memTitle")}</th>
                  <th style={{ textAlign: "right" }}>{t("ssh.monitor.colRootDisk")}</th>
                  <th style={{ textAlign: "right" }}>{t("ssh.monitor.colNetRate")}</th>
                  <th>{t("ssh.monitor.colUptime")}</th>
                  <th style={{ textAlign: "right" }}>{t("ssh.common.colActions")}</th>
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
                            {t("ssh.monitor.sampleBtn")}
                          </ActionButton>
                          {!detached ? (
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => focusHostInRightPane(h.id)}
                            >
                              {t("ssh.common.details")}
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
                            {t("ssh.common.workbench")}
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
