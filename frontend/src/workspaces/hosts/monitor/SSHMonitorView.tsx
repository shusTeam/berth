import { useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { MonitorHistoryWindow, SSHHostProbe, SSHHostView } from "../../../api/types";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { useFeedback } from "../../../state/feedback";
import { useHosts } from "../../../state/hosts";
import { useNav } from "../../../state/nav";
import { IconButton } from "../../../ui/buttons";
import { RackUnit, Toolbar, ToolbarSpacer, useRowContextMenu } from "../../../ui/data";
import { SearchField, SegmentedPicker, ToolbarToggle } from "../../../ui/form";
import { EmptyState, FeedbackBanner } from "../../../ui/overlays";
import { PerfGraph } from "../../../ui/readouts";
import { describeHostLiveState } from "../shared/hostLiveState";
import { formatChineseUptime } from "../shared/sshFormatting";
import { formatBps, hostNeedsAttention, probePercent } from "../shared/hostUtils";
import { buildHostMetricGraphData, useHostHistory } from "../shared/useHostHistory";
import { HostDueCell, HostLedsCell, HostNameCell } from "../library/hostCells";
import { useI18n } from "../../../i18n";

const MONITOR_TEMPLATE = "minmax(181px,1fr) 81px";

type EnvFilter = "all" | "prod" | "staging" | "dev";

function attentionRank(host: SSHHostView, probe: SSHHostProbe | undefined) {
  if (!hostNeedsAttention(host, probe)) return 0;
  if (probe && !probe.reachable) return 3;
  if (probe?.alert) return 2;
  return 1;
}

function monitorTone(value: number | null): "danger" | "warn" | undefined {
  if (value == null) return undefined;
  if (value >= 90) return "danger";
  if (value >= 80) return "warn";
  return undefined;
}

export function SSHMonitorView({ detached = false }: { detached?: boolean } = {}) {
  const { t, locale } = useI18n();
  const navStore = useNav();
  const hostsStore = useHosts();
  const feedbackStore = useFeedback();
  const hosts = hostsStore.sshHosts ?? [];
  const probes = hostsStore.sshProbes;
  const [query, setQuery] = useState("");
  const [envFilter, setEnvFilter] = useState<EnvFilter>("all");
  const [alertsOnly, setAlertsOnly] = useState(true);
  const [timeWindow, setTimeWindow] = useState<MonitorHistoryWindow>("10m");
  const [historyRefreshNonce, setHistoryRefreshNonce] = useState(0);
  const [probingAll, setProbingAll] = useState(false);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [probingIds, setProbingIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<StructuredUIError | null>(null);
  const autoProbedRef = useRef<Set<string>>(new Set());

  const { history, seriesByKey } = useHostHistory(timeWindow, ["host:*"], historyRefreshNonce);

  useEffect(() => {
    if (hostsStore.sshHosts === null) void hostsStore.refreshSSH();
  }, [hostsStore]);

  useEffect(() => {
    const unprobed = hosts.filter((host) => !probes[host.id] && !autoProbedRef.current.has(host.id));
    if (!unprobed.length) return;
    unprobed.forEach((host) => autoProbedRef.current.add(host.id));
    setProbingIds((prev) => new Set([...prev, ...unprobed.map((host) => host.id)]));
    void Promise.all(
      unprobed.map(async (host) => {
        const snap = await berthApi.probeSSHHost(host.id).catch(() => null);
        if (snap?.host_id) hostsStore.updateSSHProbe(snap);
        setProbingIds((prev) => {
          const next = new Set(prev);
          next.delete(host.id);
          return next;
        });
      }),
    ).then(() => setHistoryRefreshNonce((n) => n + 1));
  }, [hosts, probes, hostsStore]);

  const visibleHosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    const cmpLocale = locale === "en-US" ? "en-US" : "zh-CN";
    return [...hosts]
      .filter((host) => {
        if (envFilter !== "all" && host.env_tag !== envFilter) return false;
        if (!q) return true;
        return [host.name, host.host, host.user, host.group, host.provider].filter(Boolean).join("\n").toLowerCase().includes(q);
      })
      .sort((a, b) => {
        const rank = alertsOnly ? attentionRank(b, probes[b.id]) - attentionRank(a, probes[a.id]) : 0;
        if (rank) return rank;
        return a.name.localeCompare(b.name, cmpLocale);
      });
  }, [hosts, query, envFilter, alertsOnly, probes, locale]);

  usePaneVisibleEntities("hosts:host", visibleHosts.map((host) => host.id));

  const alertCount = hosts.filter((host) => hostNeedsAttention(host, probes[host.id])).length;

  const probeOne = (hostId: string) => {
    setProbingIds((prev) => new Set(prev).add(hostId));
    void berthApi
      .probeSSHHost(hostId)
      .then((snap) => {
        if (snap?.host_id) hostsStore.updateSSHProbe(snap);
        setHistoryRefreshNonce((n) => n + 1);
      })
      .catch((err) => setError(classifyError(err as Error)))
      .finally(() => {
        setProbingIds((prev) => {
          const next = new Set(prev);
          next.delete(hostId);
          return next;
        });
      });
  };

  const probeAll = async () => {
    if (!hosts.length || probingAll) return;
    setProbingAll(true);
    setError(null);
    setProbingIds(new Set(hosts.map((host) => host.id)));
    try {
      await Promise.all(
        hosts.map(async (host) => {
          const snap = await berthApi.probeSSHHost(host.id).catch(() => null);
          if (snap?.host_id) hostsStore.updateSSHProbe(snap);
        }),
      );
      await hostsStore.refreshSSH();
      setHistoryRefreshNonce((n) => n + 1);
      feedbackStore.showToast(t("ssh.v2.monitor.probedToast", { count: hosts.length }));
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setProbingIds(new Set());
      setProbingAll(false);
    }
  };

  const openInspector = (host: SSHHostView) => {
    navStore.focusRightDock({ entityType: "host", entityId: host.id, tab: "overview", workspace: "hosts", forceOpen: true });
  };

  const rowSelection = useRowContextMenu({
    rows: visibleHosts,
    getRowId: (host) => host.id,
    selectionMode: "single",
    onActivate: (host) => navStore.openHostWorkbench(host.id),
    contextMenu: (rows) => {
      const host = rows[0];
      if (!host) return [];
      return [
        { label: t("ssh.v2.monitor.connectTerminal"), action: () => navStore.openHostWorkbench(host.id) },
        { label: t("ssh.v2.monitor.openInspector"), action: () => openInspector(host) },
        { label: t("ssh.v2.monitor.refreshSample"), action: () => probeOne(host.id) },
      ];
    },
    menuLabel: t("ssh.v2.monitor.menuLabel"),
  });

  return (
    <div className="hs-monitor hs-view-fill" data-detached={detached ? "true" : undefined}>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      <Toolbar ariaLabel={t("ssh.v2.monitor.toolbarAria")}>
        <SearchField value={query} onChange={setQuery} label={t("ssh.monitor.searchAria")} placeholder={t("ssh.v2.searchNameAddrGroup")} />
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.monitor.envFilterAria")} className="hs-toolbar-item">
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.monitor.envFilterAria")}
            value={envFilter}
            onChange={setEnvFilter}
            options={[
              { value: "all", label: t("ssh.env.all"), count: hosts.length },
              { value: "prod", label: t("ssh.env.prod"), count: hosts.filter((h) => h.env_tag === "prod").length },
              { value: "staging", label: t("ssh.env.staging"), count: hosts.filter((h) => h.env_tag === "staging").length },
              { value: "dev", label: t("ssh.env.dev"), count: hosts.filter((h) => h.env_tag === "dev").length },
            ]}
          />
        </span>
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.v2.monitor.windowAria")} className="hs-toolbar-item">
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.v2.monitor.windowAria")}
            value={timeWindow}
            onChange={setTimeWindow}
            options={[
              { value: "10m", label: "10m" },
              { value: "1h", label: "1h" },
              { value: "24h", label: "24h" },
            ]}
          />
        </span>
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.v2.monitor.alertsFirst")} className="hs-toolbar-item">
          <ToolbarToggle pressed={alertsOnly} onPressedChange={setAlertsOnly} icon="activity" label={t("ssh.v2.monitor.alertsFirst")} count={alertCount} tone="accent" />
        </span>
        <ToolbarSpacer />
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.v2.monitor.refreshAllAria")} className="hs-toolbar-item">
          <IconButton icon="refresh" label={t("ssh.v2.monitor.refreshAllAria")} spinning={probingAll} disabled={!hosts.length} onClick={() => void probeAll()} />
        </span>
      </Toolbar>

      {hosts.length === 0 ? (
        <EmptyState summary={t("ssh.vault.emptyHosts")} description={t("ssh.v2.monitor.emptyDesc")} />
      ) : visibleHosts.length === 0 ? (
        <EmptyState
          summary={t("ssh.v2.monitor.noMatch")}
          actionLabel={t("ssh.vault.showAllHosts")}
          onAction={() => {
            setAlertsOnly(false);
            setQuery("");
            setEnvFilter("all");
          }}
        />
      ) : (
        <div className="hs-monitor-wall inner-scroll">
          {visibleHosts.map((host) => {
            const probe = probes[host.id];
            const cpu = probePercent(probe, "cpu");
            const mem = probePercent(probe, "mem");
            const hostSeries = seriesByKey.get(`host:${host.id}`);
            const cpuGraph = buildHostMetricGraphData(hostSeries, history, "cpu_pct", probe, "cpu");
            const memGraph = buildHostMetricGraphData(hostSeries, history, "mem_pct", probe, "mem");
            const live = describeHostLiveState(host, probe, undefined, probingIds.has(host.id));
            return (
              <section className="hs-monitor-unit" key={host.id} data-tone={live.state}>
                <RackUnit
                  columns={MONITOR_TEMPLATE}
                  selected={selectedHostId === host.id}
                  tone={live.state === "danger" ? "off" : undefined}
                  rowProps={(() => {
                    const base = rowSelection.getRowProps(host);
                    return {
                      ...base,
                      onClick: (event: React.MouseEvent<HTMLElement>) => {
                        base.onClick(event);
                        setSelectedHostId(host.id);
                        openInspector(host);
                      },
                    };
                  })()}
                  actions={(
                    <IconButton
                      icon="refresh"
                      label={t("ssh.v2.monitor.refreshHostSample", { name: host.name })}
                      spinning={probingIds.has(host.id)}
                      onClick={() => probeOne(host.id)}
                    />
                  )}
                >
                  <span className="hs-monitor-namecell">
                    <HostLedsCell host={host} probe={probe} probing={probingIds.has(host.id)} />
                    <span className="hs-monitor-titleblock">
                      <HostNameCell host={host} />
                      <span className="hs-monitor-spec">{[probe?.os, probe?.cpu_cores ? `${probe.cpu_cores}C` : "", probe?.mem_total_mb ? `${Math.round(probe.mem_total_mb / 1024)}G` : ""].filter(Boolean).join(" · ") || t("common.unknown")}</span>
                    </span>
                  </span>
                  <HostDueCell host={host} />
                </RackUnit>
                <div className="hs-monitor-graphs">
                  <PerfGraph
                    title="CPU"
                    value={cpu}
                    unit="%"
                    points={cpuGraph.points}
                    fromTs={cpuGraph.fromTs}
                    toTs={cpuGraph.toTs}
                    gapLabel={cpuGraph.gapLabel}
                    tone={monitorTone(cpu)}
                    threshold={90}
                    footerStart={probe?.cpu_cores ? `${t("ssh.monitor.cpuCores", { count: probe.cpu_cores })}${probe.load1 != null ? t("ssh.monitor.loadSuffix", { load: probe.load1.toFixed(2) }) : ""}` : t("common.unknown")}
                    footerEnd={probe?.sampled_at ? timeWindow : t("common.unknown")}
                  />
                  <PerfGraph
                    title={t("ssh.monitor.memTitle")}
                    value={mem}
                    unit="%"
                    points={memGraph.points}
                    fromTs={memGraph.fromTs}
                    toTs={memGraph.toTs}
                    gapLabel={memGraph.gapLabel}
                    tone={monitorTone(mem)}
                    threshold={90}
                    footerStart={probe?.mem_used_mb != null && probe.mem_total_mb ? `${(probe.mem_used_mb / 1024).toFixed(1)} / ${(probe.mem_total_mb / 1024).toFixed(0)} G` : t("common.unknown")}
                    footerEnd={formatChineseUptime(probe?.uptime) ? t("ssh.v2.uptimeRunning", { uptime: formatChineseUptime(probe?.uptime) }) : t("common.unknown")}
                  />
                </div>
                <div className="hs-monitor-vitals">
                  <span>DISK {probePercent(probe, "disk") != null ? `${probePercent(probe, "disk")}%` : t("common.unknown")}</span>
                  <span>NET {probe?.reachable ? `↓${formatBps(probe.net_rx_bps) ?? t("common.unknown")} ↑${formatBps(probe.net_tx_bps) ?? t("common.unknown")}` : t("common.unknown")}</span>
                  <span>RTT {probe?.reachable ? `${probe.latency_ms || t("common.unknown")}ms` : probe ? t("ssh.v2.timeout") : t("common.unknown")}</span>
                  {probe?.alert ? <strong>{probe.alert}</strong> : null}
                </div>
              </section>
            );
          })}
        </div>
      )}
      {rowSelection.menuElement}
    </div>
  );
}
