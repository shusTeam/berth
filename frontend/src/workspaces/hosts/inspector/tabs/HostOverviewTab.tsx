import { useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../../api/client";
import type { ActionRun } from "../../../../api/actions";
import type { DiskMountUsage, SSHHostOpsSnapshot, SSHHostProbe, SSHHostView, SSHRemotePanelDetail, SSHTestResult } from "../../../../api/types";
import { shortenMiddlePath } from "../../../../api/viewModels";
import { useActivity } from "../../../../state/activity";
import { useFeedback } from "../../../../state/feedback";
import { useHosts } from "../../../../state/hosts";
import { useNav } from "../../../../state/nav";
import { useSettingsStore } from "../../../../state/settings";
import { useI18n } from "../../../../i18n";
import { ActionButton } from "../../../../ui/buttons";
import { Select, SettingRow } from "../../../../ui/form";
import { InspectorLinkRow, InspectorSection, KeyValueRow, LedList } from "../../../../ui/inspector";
import { ConfirmDialog, EmptyState, FeedbackBanner, Tooltip } from "../../../../ui/overlays";
import { CopyPill, DeviceFace, PerfGraph, StatusBadge } from "../../../../ui/readouts";
import { SSHHardeningPanel } from "../../shared/SSHHardeningPanel";
import { formatChineseUptime } from "../../shared/sshFormatting";
import { buildSSHCommand, describeHostAuthTooltip, describeHostExpiry, envLabel, failureLabel, formatBps, hostAddress, hostStatusLeds, probePercent, type HostInnerTab } from "../../shared/hostUtils";
import { buildHostMetricGraphData, useHostHistory } from "../../shared/useHostHistory";
import { LastRunSummary } from "../hostDetailShared";

export function HostOverviewTab({
  host: h,
  probe,
  testResult,
  probing,
  standalone = false,
  historyNonce = 0,
  onProbe,
  onEdit,
  onSwitchTab,
}: {
  host: SSHHostView;
  probe?: SSHHostProbe;
  testResult?: SSHTestResult;
  probing: boolean;
  standalone?: boolean;
  historyNonce?: number;
  onProbe: () => Promise<void>;
  onEdit: () => void;
  onSwitchTab: (tab: HostInnerTab) => void;
}) {
  const { t } = useI18n();
  const navStore = useNav();
  const hostsStore = useHosts();
  const settingsStore = useSettingsStore();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const [ops, setOps] = useState<SSHHostOpsSnapshot | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [panelDetails, setPanelDetails] = useState<Record<string, SSHRemotePanelDetail>>({});
  const [selectedAgent, setSelectedAgent] = useState("");
  const [lastRun, setLastRun] = useState<ActionRun | undefined>(undefined);
  const [deployKeyOpen, setDeployKeyOpen] = useState(false);

  const seriesKey = `host:${h.id}`;
  const { history, seriesByKey } = useHostHistory("10m", [seriesKey], historyNonce);
  const hostSeries = seriesByKey.get(seriesKey);

  useEffect(() => {
    let active = true;
    setOps(null);
    void berthApi.inspectSSHHostOps(h.id).then((snap) => { if (active) setOps(snap); }).catch(() => { if (active) setOps(null); });
    return () => { active = false; };
  }, [h.id, historyNonce]);

  const cpu = probePercent(probe, "cpu");
  const mem = probePercent(probe, "mem");
  const memUsed = probe?.mem_used_mb != null && probe.mem_total_mb ? `${(probe.mem_used_mb / 1024).toFixed(1)}/${(probe.mem_total_mb / 1024).toFixed(0)}` : mem;
  const rx = formatBps(probe?.net_rx_bps);
  const tx = formatBps(probe?.net_tx_bps);
  const cpuGraph = buildHostMetricGraphData(hostSeries, history, "cpu_pct", probe, "cpu");
  const memGraph = buildHostMetricGraphData(hostSeries, history, "mem_pct", probe, "mem");
  const netRxGraph = buildHostMetricGraphData(hostSeries, history, "net_rx_bps", probe, "rx");

  const expiryInfo = describeHostExpiry(h);
  const capabilityList = probe?.capabilities ?? [];
  const caps = new Set(capabilityList);
  const uptimeZh = formatChineseUptime(probe?.uptime);
  const addrText = hostAddress(h);
  const pool = hostsStore.sshPoolStats;
  const isProdHost = h.env_tag === "prod" || h.require_confirm;
  const hostApprovedSec = pool?.approved_hosts?.[h.id] ?? 0;
  const credentialHint = h.auth_mode === "password"
    ? h.has_secret ? t("ssh.detail.credPwdSaved") : t("ssh.detail.credPwdUnsaved")
    : h.auth_mode === "key"
      ? h.key_path ? t("ssh.detail.credKeyPath", { path: shortenMiddlePath(h.key_path, 32), secret: h.has_secret ? t("ssh.detail.credKeySecret") : "" }) : t("ssh.detail.credDefaultKey")
      : t("ssh.detail.credAgent");

  const rawBays: DiskMountUsage[] = probe?.disks?.length
    ? probe.disks.slice(0, 2)
    : [{ mount: "/", pct: probe?.reachable ? probe.disk_pct : undefined }];
  const diskBays = rawBays.map((disk, idx) => ({
    label: disk.mount || (idx === 0 ? "/" : `/data${idx}`),
    percent: probe?.reachable ? (disk.pct_float ?? disk.used_pct ?? disk.pct ?? null) : null,
  }));
  const spec = [probe?.os, probe?.cpu_cores ? `${probe.cpu_cores}C` : "", probe?.mem_total_mb ? `${Math.round(probe.mem_total_mb / 1024)}G` : ""].filter(Boolean).join(" · ") || t("common.unknown");
  const ports = (ops?.ports ?? []).slice(0, 9).map((p) => ({
    label: `:${p.port}`,
    tone: p.port === h.port || [80, 443].includes(p.port) ? "ok" as const : "off" as const,
  }));

  const runAction = (key: string, action: () => Promise<void>) => {
    setBusyKey(key);
    setLocalError(null);
    void action().catch((e) => setLocalError(classifyError(e as Error))).finally(() => setBusyKey(null));
  };

  const tune = (kind: "enable_bbr" | "configure_swap" | "clean_system", value = "") => runAction(`tune:${h.id}:${kind}`, async () => {
    await berthApi.applySSHSystemTuning(h.id, kind, value, true);
    feedbackStore.showToast(kind === "enable_bbr" ? t("ssh.detail.bbrEnabledToast") : kind === "configure_swap" ? t("ssh.detail.swapConfiguredToast") : t("ssh.detail.cleanedCacheToast"));
    await onProbe();
  });

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      {expiryInfo?.urgent ? (
        <div className="panel-inset">
          <SettingRow
            title={t("ssh.detail.expiryAlertTitle", { name: h.name, label: expiryInfo.label })}
            description={[h.provider ? t("ssh.detail.providerPrefix", { provider: h.provider }) : "", h.expires_at ? t("ssh.detail.expiresPrefix", { date: h.expires_at }) : "", t("ssh.detail.expiryAlertDesc")].filter(Boolean).join(" · ")}
          >
            {h.renew_url ? <ActionButton size="sm" variant="primary" onClick={() => void berthApi.launchOpener("system", h.project_id ?? "", "", 0, h.id, h.renew_url).catch((e) => setLocalError(classifyError(e as Error)))}>{t("ssh.detail.renewNow")}</ActionButton> : null}
            <ActionButton size="sm" variant="secondary" onClick={() => { navStore.setActiveSSHHostId(h.id); navStore.setHostsTab("backup"); }}>{t("ssh.detail.migrateOut")}</ActionButton>
          </SettingRow>
        </div>
      ) : null}

      <div className={standalone ? "hs-overview-face" : "hs-inspector-face"}>
        <DeviceFace
          leds={hostStatusLeds(h, probe, probing)}
          name={h.name}
          lines={[spec, [h.provider, uptimeZh ? t("ssh.v2.uptimeRunning", { uptime: uptimeZh }) : ""].filter(Boolean).join(" · ") || t("common.unknown")]}
          bays={diskBays}
        />
      </div>

      <div className={standalone ? "hs-inspector-perf hs-overview-perf" : "hs-inspector-perf"}>
        <PerfGraph title="CPU" value={cpu} unit="%" points={cpuGraph.points} fromTs={cpuGraph.fromTs} toTs={cpuGraph.toTs} gapLabel={cpuGraph.gapLabel} tone={cpu != null && cpu >= 90 ? "danger" : cpu != null && cpu >= 80 ? "warn" : undefined} threshold={90} footerStart={probe?.reachable && probe.cpu_cores ? `${t("ssh.monitor.cpuCores", { count: probe.cpu_cores })}${probe.load1 != null ? t("ssh.monitor.loadSuffix", { load: probe.load1.toFixed(2) }) : ""}` : t("common.unknown")} footerEnd="10m" />
        <PerfGraph title={t("ssh.monitor.memTitle")} value={memUsed ?? null} unit={typeof memUsed === "number" ? "%" : probe?.mem_total_mb ? "G" : undefined} points={memGraph.points} fromTs={memGraph.fromTs} toTs={memGraph.toTs} gapLabel={memGraph.gapLabel} tone={mem != null && mem >= 90 ? "danger" : mem != null && mem >= 80 ? "warn" : undefined} footerStart={probe?.reachable ? (probe.swap_total_mb ? t("ssh.v2.swapUsed", { mb: probe.swap_used_mb ?? 0 }) : t("ssh.v2.swapZero")) : t("common.unknown")} footerEnd="10m" />
        <PerfGraph title={t("ssh.v2.diskIoTitle")} value={null} series={[]} footerStart={t("common.unknown")} footerEnd="MB/s" />
        <PerfGraph title={t("common.metric.network")} value={rx ? rx.replace("/s", "") : null} unit={rx ? "/s" : undefined} points={netRxGraph.points} fromTs={netRxGraph.fromTs} toTs={netRxGraph.toTs} maxValue={netRxGraph.maxValue} gapLabel={netRxGraph.gapLabel} footerStart={tx ? `↑ ${tx}` : t("common.unknown")} footerEnd={probe?.primary_ip ? "eth0" : ""} />
      </div>

      {!probe?.reachable ? (
        <EmptyState summary={probe ? probe.alert || t("ssh.detail.probeUnreachable") : t("ssh.detail.probeEmpty")} actionLabel={probe ? t("ssh.detail.reprobeBtn") : t("ssh.common.probeNow")} onAction={() => void onProbe()} />
      ) : null}

      <InspectorSection title={t("ssh.v2.detail.opsModulesTitle")} meta={probe?.sampled_at ? t("ssh.fmt.sampled") : t("common.unknown")}>
        <InspectorLinkRow label={t("ssh.detail.kindContainer")} value={ops ? t("ssh.v2.runningTotal", { running: ops.containers.filter((c) => c.state === "running").length, total: ops.containers.length }) : probe?.running_containers != null ? t("ssh.v2.runningShort", { count: probe.running_containers }) : t("common.unknown")} onClick={() => onSwitchTab("docker")} />
        <InspectorLinkRow label={t("ssh.detail.tabProcesses")} value={probe?.reachable ? `CPU ${Math.round(probe.cpu_pct)}%` : t("common.unknown")} onClick={() => onSwitchTab("processes")} />
        <InspectorLinkRow label={t("ssh.detail.tabSites")} value={probe?.panel?.label ?? (caps.has("nginx") ? "Nginx" : caps.has("caddy") ? "Caddy" : t("common.unknown"))} onClick={() => onSwitchTab("sites")} />
        {probe?.reachable ? <InspectorLinkRow label={t("ssh.detail.sysServices")} value={t("ssh.detail.activeCount", { count: probe.running_services ?? 0 })} onClick={() => onSwitchTab("services")} /> : null}
        <InspectorLinkRow label={t("ssh.detail.tabFirewall")} value={probe?.reachable && probe.listening_ports != null ? t("ssh.detail.listeningCount", { count: probe.listening_ports }) : t("common.unknown")} onClick={() => onSwitchTab("firewall")} />
        {ports.length ? <LedList items={ports} /> : <div className="hs-unknown-line">{t("ssh.v2.inspector.portsUnknown")}</div>}
      </InspectorSection>

      <InspectorSection title={t("ssh.v2.inspector.connectionSection")}>
        <KeyValueRow label={t("ssh.import.colAddress")} value={addrText} mono copyValue={addrText} />
        <KeyValueRow label={t("ssh.v2.form.authLabelShort")} value={h.auth_mode === "password" ? t("ssh.vault.authPwdShort") : h.auth_mode === "agent" ? "ssh-agent" : t("ssh.v2.inspector.authKeyVal", { path: h.key_path || t("ssh.detail.defaultLabel") })} />
        <KeyValueRow label={t("ssh.v2.hostFingerprintLabel")} value={probe?.host_key?.fingerprint ? t("ssh.v2.fingerprintVerified", { fp: probe.host_key.fingerprint.slice(0, 19) }) : t("common.unknown")} tone={probe?.host_key?.fingerprint ? "ok" : "muted"} mono={Boolean(probe?.host_key?.fingerprint)} />
        <KeyValueRow label={t("ssh.v2.colRenewal")} value={expiryInfo ? `${h.expires_at || t("common.unknown")} · ${expiryInfo.label}` : t("common.unknown")} tone={expiryInfo?.tone === "danger" ? "danger" : expiryInfo?.tone === "warn" ? "warn" : undefined} end={h.renew_url ? <ActionButton size="sm" variant="ghost" onClick={() => void berthApi.openExternalURL(h.renew_url ?? "")}>{t("ssh.v2.renewActionBtn")}</ActionButton> : undefined} />
        <KeyValueRow label={t("ssh.v2.form.envShort")} value={envLabel(h.env_tag)} tone={h.env_tag === "prod" ? "warn" : undefined} />
      </InspectorSection>

      {probe?.reachable ? (
        <>
          <InspectorSection
            title={t("ssh.detail.sysInfoTitle")}
            meta={(
              <span className="hs-section-actions">
                <ActionButton size="sm" variant="ghost" busy={busyKey === `tune:${h.id}:clean_system`} onClick={() => tune("clean_system")}>{t("ssh.detail.cleanCacheBtn")}</ActionButton>
                <ActionButton size="sm" variant="ghost" busy={probing} onClick={() => void onProbe()}>{t("ssh.detail.reprobeBtn")}</ActionButton>
              </span>
            )}
          >
            <KeyValueRow label={t("ssh.detail.kvHostname")} value={probe.hostname || h.name} mono />
            <KeyValueRow label={t("ssh.detail.kvOsKernel")} value={[probe.os, probe.kernel, probe.arch].filter(Boolean).join(" · ") || "Linux"} mono />
            <KeyValueRow label={t("ssh.detail.kvCpuArch")} value={probe.cpu_model ? `${probe.cpu_model}${probe.cpu_cores ? t("ssh.detail.coresSuffix", { count: probe.cpu_cores }) : ""}` : t("ssh.detail.coresOnly", { count: probe.cpu_cores ?? 1 })} mono />
            <KeyValueRow label={t("ssh.detail.kvNetLatency")} value={`${probe.primary_ip || h.host} · ${probe.latency_ms} ms${uptimeZh ? t("ssh.detail.onlineUptime", { uptime: uptimeZh }) : ""}`} mono />
            <KeyValueRow label={t("ssh.detail.kvTcpCc")} value={<StatusBadge tone={probe.tcp_congestion === "bbr" ? "ok" : "neutral"} label={probe.tcp_congestion || t("ssh.detail.defaultLabel")} />} end={probe.tcp_congestion !== "bbr" ? <ActionButton size="sm" variant="ghost" busy={busyKey === `tune:${h.id}:enable_bbr`} onClick={() => tune("enable_bbr")}>{t("ssh.detail.enableBbrBtn")}</ActionButton> : undefined} />
            <KeyValueRow label={t("ssh.detail.kvSwap")} value={probe.swap_total_mb && probe.swap_total_mb > 0 ? `${probe.swap_used_mb ?? 0} / ${probe.swap_total_mb} MB` : t("ssh.detail.swapUnconfigured")} mono end={!probe.swap_total_mb || probe.swap_total_mb <= 0 ? <ActionButton size="sm" variant="ghost" busy={busyKey === `tune:${h.id}:configure_swap`} onClick={() => tune("configure_swap", "2048")}>{t("ssh.detail.configureSwapBtn")}</ActionButton> : undefined} />
          </InspectorSection>

          <InspectorSection title={t("ssh.detail.panelTitle")}>
            {probe.panel || panelDetails[h.id]?.detected ? (() => {
              const info = panelDetails[h.id];
              const label = info?.label || probe.panel?.label || t("ssh.detail.remotePanelFallback");
              const active = info ? info.active : Boolean(probe.panel?.active);
              const baseDir = info?.base_dir || probe.panel?.base_dir || "";
              const port = info?.port || probe.panel?.port;
              return (
                <>
                  <KeyValueRow label={t("ssh.detail.remotePanelFallback")} value={<><StatusBadge tone={active ? "ok" : "info"} label={active ? t("ssh.docker.statusRunning") : t("ssh.detail.panelStopped")} /> {label}{port ? ` · :${port}` : ""}</>} copyValue={baseDir || undefined} />
                  {info?.entry_note ? <pre className="log-terminal hs-log-limit">{info.entry_note}</pre> : null}
                  <div className="toolbar-row">
                    <ActionButton size="sm" variant="primary" busy={busyKey === `panel:${h.id}:tunnel`} onClick={() => runAction(`panel:${h.id}:tunnel`, async () => {
                      const detail = await berthApi.controlSSHRemotePanel(h.id, "tunnel_open", true);
                      setPanelDetails((cur) => ({ ...cur, [h.id]: detail }));
                      if (detail.tunnel_url) {
                        feedbackStore.showToast(t("ssh.detail.panelTunnelToast", { url: detail.tunnel_url }));
                        await berthApi.launchOpener("system", h.project_id ?? "", "", 0, h.id, detail.tunnel_url);
                      }
                    })}>{t("ssh.detail.openPanelTunnelBtn")}</ActionButton>
                    <ActionButton size="sm" variant="ghost" busy={busyKey === `panel:${h.id}:entry`} onClick={() => runAction(`panel:${h.id}:entry`, async () => {
                      const detail = await berthApi.controlSSHRemotePanel(h.id, "inspect_entry", true);
                      setPanelDetails((cur) => ({ ...cur, [h.id]: detail }));
                    })}>{t("ssh.detail.panelEntryBtn")}</ActionButton>
                    <ActionButton size="sm" variant="ghost" busy={busyKey === `panel:${h.id}:toggle`} onClick={() => runAction(`panel:${h.id}:toggle`, async () => {
                      const detail = await berthApi.controlSSHRemotePanel(h.id, active ? "stop_panel_only" : "start_panel", true);
                      setPanelDetails((cur) => ({ ...cur, [h.id]: detail }));
                      feedbackStore.showToast(active ? t("ssh.detail.panelStoppedToast") : t("ssh.detail.panelStartedToast"));
                      await onProbe();
                    })}>{active ? t("ssh.detail.stopPanelOnly") : t("ssh.detail.startPanel")}</ActionButton>
                  </div>
                </>
              );
            })() : (
              <>
                <KeyValueRow label={t("ssh.detail.remotePanelFallback")} value={t("ssh.v2.detail.noPanelVal")} />
                <KeyValueRow label={t("ssh.v2.detail.capsLabel")} value={capabilityList.length > 0 ? capabilityList.join(" · ") : t("ssh.detail.basicShell")} mono />
              </>
            )}
            <KeyValueRow label={t("ssh.v2.detail.customAssetsLabel")} value={t("ssh.v2.detail.customAssetsAgentDesc")} />
            <div className="toolbar-row">
              <Select
                label={t("ssh.detail.selectAgentAria")}
                value={selectedAgent || settingsStore.detectedAgents?.find((a) => a.installed)?.id || "claude"}
                options={settingsStore.detectedAgents && settingsStore.detectedAgents.length > 0 ? settingsStore.detectedAgents.map((a) => ({ value: a.id, label: `${a.label}${a.installed ? "" : t("ssh.detail.agentNotInstalled")}` })) : [{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex CLI" }, { value: "gemini", label: "Gemini CLI" }]}
                onChange={setSelectedAgent}
              />
              <ActionButton size="sm" variant="ghost" title={t("ssh.detail.customAssetsDesc")} busy={busyKey === `agentdiscover:${h.id}`} onClick={() => runAction(`agentdiscover:${h.id}`, async () => {
                const agentId = selectedAgent || settingsStore.detectedAgents?.find((a) => a.installed)?.id || "claude";
                const run = await berthApi.discoverSSHAssetsWithAgent(agentId, h.id, true);
                setLastRun(run);
                feedbackStore.showToast(t("ssh.detail.agentStartedToast", { title: run.title }));
                await activityStore.refreshActivityData();
              })}>{t("ssh.detail.agentDiscoverBtn")}</ActionButton>
              <ActionButton size="sm" variant="ghost" onClick={() => { navStore.setActiveSSHHostId(h.id); navStore.setHostsTab("backup"); }}>{t("ssh.detail.backupMigrateBtn")}</ActionButton>
            </div>
          </InspectorSection>
        </>
      ) : null}

      <SSHHardeningPanel host={h} probe={probe} compact={!standalone} />

      {h.note ? (
        <div className="panel-inset">
          <div className="workspace-stack hs-gap-1">
            <div className="toolbar-row"><strong>{t("ssh.detail.opsNoteTitle")}</strong><span className="toolbar-spacer" /><ActionButton size="sm" variant="ghost" onClick={onEdit}>{t("ssh.detail.editNoteBtn")}</ActionButton></div>
            <pre className="collection-note hs-note-scroll">{h.note}</pre>
          </div>
        </div>
      ) : null}

      {testResult ? (
        <div className="panel-inset">
          <SettingRow title={t("ssh.detail.lastTestTitle")} description={testResult.banner || testResult.detail || `${h.host}:${h.port}`}>
            <StatusBadge tone={testResult.reachable ? "ok" : "danger"} label={testResult.reachable ? t("ssh.detail.testConnected", { ms: testResult.latency_ms }) : failureLabel(testResult.failure)} tooltip={`${addrText}${testResult.banner ? ` · ${testResult.banner}` : testResult.detail ? ` · ${testResult.detail}` : ""}`} />
          </SettingRow>
        </div>
      ) : null}

      <div className="panel-inset">
        <SettingRow title={<Tooltip label={`${describeHostAuthTooltip(h)} · ${credentialHint}`}><span>{t("ssh.detail.authCardTitle")}</span></Tooltip>}>
          <CopyPill label={t("ssh.detail.copyCmdLabel")} value={buildSSHCommand(h)} />
          {isProdHost ? (hostApprovedSec > 0 ? (
            <ActionButton size="sm" variant="ghost" busy={busyKey === `revokeHost:${h.id}`} onClick={() => runAction(`revokeHost:${h.id}`, async () => {
              await berthApi.revokeSSHSessionApproval(`host:${h.id}`);
              await hostsStore.refreshSSH();
              feedbackStore.showToast(t("ssh.detail.revokedHostToast", { name: h.name }));
            })}>{t("ssh.detail.revokeHostBtn")}</ActionButton>
          ) : !pool?.prod_approved ? (
            <ActionButton size="sm" variant="secondary" busy={busyKey === `grantHost:${h.id}`} onClick={() => runAction(`grantHost:${h.id}`, async () => {
              await berthApi.grantSSHSessionApproval(30, `host:${h.id}`);
              await hostsStore.refreshSSH();
              feedbackStore.showToast(t("ssh.detail.grantedHostToast", { name: h.name }));
            })}>{t("ssh.detail.grantHostBtn")}</ActionButton>
          ) : null) : null}
          {h.auth_mode === "password" ? (
            <ActionButton size="sm" variant="secondary" title={t("ssh.detail.deployKeyTooltip")} busy={busyKey === `ed25519:${h.id}`} onClick={() => setDeployKeyOpen(true)}>{t("ssh.detail.deployKeyBtn")}</ActionButton>
          ) : <StatusBadge tone="neutral" label={t("ssh.detail.authReadyBadge")} tooltip={describeHostAuthTooltip(h)} />}
        </SettingRow>
      </div>
      <LastRunSummary run={lastRun} />

      <ConfirmDialog
        open={deployKeyOpen}
        title={t("ssh.detail.deployKeyTitle")}
        items={[`${h.name} · ${addrText}`]}
        consequence={<>{t("ssh.v2.detail.deployKeyConseqPre")}<code>~/.ssh/authorized_keys</code>{t("ssh.v2.detail.deployKeyConseqPost")}</>}
        confirmLabel={t("ssh.detail.deployKeyConfirm")}
        onConfirm={() => {
          setDeployKeyOpen(false);
          runAction(`ed25519:${h.id}`, async () => {
            await berthApi.deploySSHManagedKey(h.id, true);
            await hostsStore.refreshSSH();
            feedbackStore.showToast(t("ssh.detail.deployKeyToast"));
          });
        }}
        onCancel={() => setDeployKeyOpen(false)}
      />
    </div>
  );
}
