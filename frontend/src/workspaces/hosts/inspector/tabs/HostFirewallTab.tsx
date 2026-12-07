import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../../api/client";
import type { SSHFirewallOverview, SSHFirewallRuleItem, SSHHostView, SSHRemotePortItem } from "../../../../api/types";
import { useFeedback } from "../../../../state/feedback";
import { Select, TextField } from "../../../../ui/form";
import { ActionButton, IconButton } from "../../../../ui/buttons";
import { DataTable, SurfacePanel, type DataTableColumn } from "../../../../ui/data";
import { RelativeTime, StatusBadge } from "../../../../ui/readouts";
import { EmptyState, FeedbackBanner, SkeletonRows } from "../../../../ui/overlays";
import type { AnchoredMenuItem } from "../../../../ui/overlays";
import { useHostOps } from "../hostDetailShared";
import { useI18n } from "../../../../i18n";

export function HostFirewallTab({ host }: { host: SSHHostView }) {
  const { t } = useI18n();
  const feedbackStore = useFeedback();
  const { opsSnapshot: ops, opsLoading, refreshOps, error: opsError, setError: setOpsError } = useHostOps(host);
  const [fw, setFw] = useState<SSHFirewallOverview | null>(null);
  const [fwLoading, setFwLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [portSpec, setPortSpec] = useState("");
  const [proto, setProto] = useState("tcp");
  const [opMode, setOpMode] = useState<"allow" | "deny">("allow");

  const combinedError = localError ?? opsError;
  const clearError = () => {
    setLocalError(null);
    setOpsError(null);
  };

  const loadFirewall = useCallback(async () => {
    setFwLoading(true);
    setLocalError(null);
    try {
      const res = await berthApi.inspectSSHRemoteFirewall(host.id);
      setFw(res);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setFwLoading(false);
    }
  }, [host.id]);

  useEffect(() => {
    void loadFirewall();
  }, [loadFirewall]);

  const handleApplyRule = async () => {
    if (!portSpec.trim()) return;
    setBusyKey("applyFw");
    setLocalError(null);
    try {
      const next = await berthApi.applySSHFirewallRule(host.id, opMode, portSpec.trim(), proto, "", 0, "", "", true);
      setFw(next);
      setPortSpec("");
      feedbackStore.showToast(opMode === "allow" ? t("ssh.firewall.toastAllowed", { spec: portSpec.trim(), proto }) : t("ssh.firewall.toastDenied", { spec: portSpec.trim(), proto }));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleEnableFirewall = async () => {
    setBusyKey("enableFw");
    setLocalError(null);
    try {
      const next = await berthApi.applySSHFirewallRule(host.id, "enable", "", "tcp", "", 0, "", "", true);
      setFw(next);
      feedbackStore.showToast(t("ssh.firewall.toastEnabled", { port: host.port || 22 }));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteRule = async (ruleNum: number, targetSpec: string, expectedAction = "", expectedRawRule = "") => {
    setBusyKey(`delFw:${ruleNum || targetSpec}`);
    setLocalError(null);
    try {
      const next = await berthApi.applySSHFirewallRule(host.id, "delete", targetSpec, "tcp", "", ruleNum, expectedAction, expectedRawRule, true);
      setFw(next);
      feedbackStore.showToast(t("ssh.firewall.toastDeleted"));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleTunnelPort = async (port: number, proc: string) => {
    setBusyKey(`map:${port}`);
    setLocalError(null);
    try {
      const tv = await berthApi.startSSHTunnel(
        { host_id: host.id, remote_host: "127.0.0.1", remote_port: port, label: `${host.name}:${port}${proc ? ` (${proc})` : ""}` },
        true,
      );
      feedbackStore.showToast(t("ssh.firewall.toastTunneled", { localPort: tv.local_port, remotePort: port }));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const ruleColumns: DataTableColumn<SSHFirewallRuleItem>[] = [
    { key: "number", header: "#", width: "41px", align: "right", mono: true, render: (r) => String(r.number ?? "—") },
    {
      key: "target",
      header: t("ssh.firewall.colPortService"),
      width: "minmax(121px,1.1fr)",
      mono: true,
      sortValue: (r) => r.target,
      render: (r) => (
        <span className="hs-cell-cluster">
          <strong>{r.target}</strong>
          {r.ssh_guard ? <span className="slot-role-pill">{t("ssh.firewall.currentSshPill")}</span> : null}
        </span>
      ),
    },
    { key: "action", header: t("ssh.firewall.colPolicy"), width: "71px", render: (r) => <StatusBadge tone={r.action === "ALLOW" ? "neutral" : "danger"} label={r.action} /> },
    { key: "from", header: t("ssh.firewall.colFrom"), width: "minmax(91px,1fr)", mono: true, render: (r) => <span className="hs-ellipsis hs-muted-line" title={r.from || ""}>{r.from || "Anywhere"}</span> },
  ];

  const ruleMenuItems = (rows: SSHFirewallRuleItem[]): AnchoredMenuItem[] => {
    const r = rows[0];
    if (!r) return [];
    if (r.ssh_guard) return [{ label: t("ssh.v2.firewall.sshGuardLocked"), disabled: true, action: () => undefined }];
    return [{ label: t("ssh.v2.firewall.deleteRuleTarget", { target: r.target }), icon: "trash" as const, danger: true, action: () => void handleDeleteRule(r.number ?? 0, r.target, r.action, r.raw_rule ?? "") }];
  };

  const portColumns: DataTableColumn<SSHRemotePortItem>[] = [
    { key: "proto", header: t("ssh.firewall.colProto"), width: "61px", render: (pt) => <StatusBadge tone="neutral" label={pt.proto} /> },
    {
      key: "addr",
      header: t("ssh.firewall.colBindAddr"),
      width: "minmax(121px,1fr)",
      mono: true,
      sortValue: (pt) => pt.local_addr,
      render: (pt) => {
        const publicBound = pt.local_addr === "0.0.0.0" || pt.local_addr === "*" || pt.local_addr === "::";
        return (
          <span className="hs-cell-cluster">
            <span>{pt.local_addr}</span>
            {publicBound ? <StatusBadge tone="warn" label={t("ssh.firewall.publicBound")} /> : null}
          </span>
        );
      },
    },
    { key: "port", header: t("ssh.firewall.colPort"), width: "71px", align: "right", mono: true, sortValue: (pt) => pt.port, render: (pt) => <strong>:{pt.port}</strong> },
    { key: "process", header: t("ssh.firewall.colProcess"), width: "minmax(101px,1fr)", render: (pt) => <span className="hs-ellipsis hs-muted-line" title={pt.process || ""}>{pt.process || t("common.unknown")}</span> },
  ];

  const portMenuItems = (rows: SSHRemotePortItem[]): AnchoredMenuItem[] => {
    const pt = rows[0];
    if (!pt) return [];
    return [{ label: t("ssh.v2.firewall.mapLocalMenu"), icon: "link" as const, shortcut: "Enter", disabled: !pt.proto.startsWith("tcp"), action: () => void handleTunnelPort(pt.port, pt.process) }];
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={combinedError} onDismiss={clearError} />

      <SurfacePanel
        title={t("ssh.firewall.panelTitle")}
        meta={fw ? (fw.backend === "none" ? t("ssh.firewall.noneInstalled") : t("ssh.firewall.statusMeta", { backend: fw.backend.toUpperCase(), state: fw.active ? t("ssh.firewall.stateActive") : t("ssh.firewall.stateInactive"), port: fw.ssh_port })) : undefined}
        actions={
          <>
            {fw && fw.backend !== "none" && !fw.active ? (
              <ActionButton size="sm" variant="secondary" busy={busyKey === "enableFw"} onClick={() => void handleEnableFirewall()}>{t("ssh.firewall.enableBtn")}</ActionButton>
            ) : null}
            <ActionButton size="sm" variant="ghost" busy={fwLoading} onClick={() => void loadFirewall()}>{t("ssh.firewall.refreshBtn")}</ActionButton>
          </>
        }
      >
        <div className="workspace-stack">
          {fw && fw.backend !== "none" ? (
            <div className="toolbar-row">
              <Select label={t("ssh.firewall.actionAria")} value={opMode} onChange={(v) => setOpMode(v as "allow" | "deny")} options={[{ value: "allow", label: t("ssh.firewall.allowOption") }, { value: "deny", label: t("ssh.firewall.denyOption") }]} />
              <TextField className="tabular-nums hs-grow" aria-label={t("ssh.firewall.portSpecAria")} placeholder={t("ssh.firewall.portSpecPlaceholder")} value={portSpec} onChange={(e) => setPortSpec(e.target.value)} />
              <Select label={t("ssh.firewall.protoAria")} value={proto} onChange={setProto} options={[{ value: "tcp", label: "TCP" }, { value: "udp", label: "UDP" }, { value: "both", label: "TCP + UDP" }]} />
              <ActionButton size="sm" variant="primary" busy={busyKey === "applyFw"} disabled={!portSpec.trim()} onClick={() => void handleApplyRule()}>{t("ssh.firewall.addRuleBtn")}</ActionButton>
            </div>
          ) : null}

          {fwLoading && !fw ? (
            <SkeletonRows rows={3} />
          ) : !fw || fw.backend === "none" ? (
            <EmptyState summary={t("ssh.firewall.noneDetectedEmpty")} />
          ) : fw.rules.length === 0 ? (
            <EmptyState summary={t("ssh.firewall.noRulesEmpty")} />
          ) : (
            <DataTable
              ariaLabel={t("ssh.v2.firewall.rulesTableAria", { name: host.name })}
              columns={ruleColumns}
              rows={fw.rules}
              getRowId={(r) => `${r.number ?? 0}:${r.target}:${r.from}`}
              rowActions={(r) => (r.ssh_guard ? null : <IconButton icon="trash" label={t("ssh.v2.firewall.deleteRuleTarget", { target: r.target })} busy={busyKey === `delFw:${r.number || r.target}`} onClick={() => void handleDeleteRule(r.number ?? 0, r.target, r.action, r.raw_rule ?? "")} />)}
              contextMenu={ruleMenuItems}
            />
          )}
        </div>
      </SurfacePanel>

      <SurfacePanel
        title={t("ssh.firewall.portsTitle")}
        meta={ops?.sampled_at ? <>{t("ssh.v2.sampledPrefix")} <RelativeTime iso={ops.sampled_at} /></> : t("ssh.firewall.portsMetaHint")}
        actions={<ActionButton size="sm" variant="ghost" busy={opsLoading} onClick={() => void refreshOps()}>{t("ssh.firewall.refreshPortsBtn")}</ActionButton>}
      >
        {opsLoading && !ops ? (
          <SkeletonRows rows={3} />
        ) : !ops || ops.ports.length === 0 ? (
          <EmptyState summary={t("ssh.firewall.portsEmpty")} actionLabel={t("ssh.firewall.collectPortsBtn")} onAction={() => void refreshOps()} />
        ) : (
          <DataTable
            ariaLabel={t("ssh.v2.firewall.portsTableAria", { name: host.name })}
            columns={portColumns}
            rows={ops.ports}
            getRowId={(pt) => `${pt.proto}:${pt.local_addr}:${pt.port}`}
            onActivate={(pt) => { if (pt.proto.startsWith("tcp")) void handleTunnelPort(pt.port, pt.process); }}
            rowActions={(pt) => pt.proto.startsWith("tcp") ? <ActionButton size="sm" variant="secondary" busy={busyKey === `map:${pt.port}`} onClick={() => void handleTunnelPort(pt.port, pt.process)}>{t("ssh.v2.firewall.mapLocalShort")}</ActionButton> : null}
            contextMenu={portMenuItems}
          />
        )}
      </SurfacePanel>
    </div>
  );
}
