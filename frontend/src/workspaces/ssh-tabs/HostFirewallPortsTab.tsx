import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SSHFirewallOverview, SSHHostOpsSnapshot, SSHHostView } from "../../api/types";
import { useI18n } from "../../i18n";
import { useBerthStore } from "../../state/BerthStore";
import { Select, TextField } from "../../ui/controls";
import {
  ActionButton,
  EmptyState,
  FeedbackBanner,
  SkeletonRows,
  StatusBadge,
  SurfacePanel,
} from "../../ui/primitives";

export function HostFirewallPortsTab({
  host,
  ops,
  opsLoading,
  onRefreshOps,
}: {
  host: SSHHostView;
  ops?: SSHHostOpsSnapshot;
  opsLoading: boolean;
  onRefreshOps: () => void;
}) {
  const { t } = useI18n();
  const store = useBerthStore();
  const [fw, setFw] = useState<SSHFirewallOverview | null>(null);
  const [fwLoading, setFwLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const [portSpec, setPortSpec] = useState("");
  const [proto, setProto] = useState("tcp");
  const [opMode, setOpMode] = useState<"allow" | "deny">("allow");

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
      const next = await berthApi.applySSHFirewallRule(host.id, opMode, portSpec.trim(), proto, 0, true);
      setFw(next);
      setPortSpec("");
      store.showToast(
        opMode === "allow"
          ? t("ssh.firewall.toastAllowed", { spec: portSpec.trim(), proto })
          : t("ssh.firewall.toastDenied", { spec: portSpec.trim(), proto }),
      );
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
      const next = await berthApi.applySSHFirewallRule(host.id, "enable", "", "tcp", 0, true);
      setFw(next);
      store.showToast(t("ssh.firewall.toastEnabled", { port: host.port || 22 }));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteRule = async (ruleNum: number, targetSpec: string) => {
    setBusyKey(`delFw:${ruleNum || targetSpec}`);
    setLocalError(null);
    try {
      const next = await berthApi.applySSHFirewallRule(host.id, "delete", targetSpec, "tcp", ruleNum, true);
      setFw(next);
      store.showToast(t("ssh.firewall.toastDeleted"));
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
        {
          host_id: host.id,
          remote_host: "127.0.0.1",
          remote_port: port,
          label: `${host.name}:${port}${proc ? ` (${proc})` : ""}`,
        },
        true,
      );
      store.showToast(t("ssh.firewall.toastTunneled", { localPort: tv.local_port, remotePort: port }));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <SurfacePanel
        title={t("ssh.firewall.panelTitle")}
        meta={
          fw
            ? fw.backend === "none"
              ? t("ssh.firewall.noneInstalled")
              : t("ssh.firewall.statusMeta", {
                  backend: fw.backend.toUpperCase(),
                  state: fw.active ? t("ssh.firewall.stateActive") : t("ssh.firewall.stateInactive"),
                  port: fw.ssh_port,
                })
            : undefined
        }
        actions={
          <>
            {fw && fw.backend !== "none" && !fw.active ? (
              <ActionButton
                size="sm"
                variant="secondary"
                busy={busyKey === "enableFw"}
                onClick={() => void handleEnableFirewall()}
              >
                {t("ssh.firewall.enableBtn")}
              </ActionButton>
            ) : null}
            <ActionButton size="sm" variant="ghost" busy={fwLoading} onClick={() => void loadFirewall()}>
              {t("ssh.firewall.refreshBtn")}
            </ActionButton>
          </>
        }
      >
        <div className="workspace-stack">
          {fw && fw.backend !== "none" ? (
            <div className="toolbar-row">
              <Select
                label={t("ssh.firewall.actionAria")}
                value={opMode}
                onChange={(v) => setOpMode(v as "allow" | "deny")}
                options={[
                  { value: "allow", label: t("ssh.firewall.allowOption") },
                  { value: "deny", label: t("ssh.firewall.denyOption") },
                ]}
              />
              <TextField
                className="tabular-nums"
                style={{ flex: 1 }}
                aria-label={t("ssh.firewall.portSpecAria")}
                placeholder={t("ssh.firewall.portSpecPlaceholder")}
                value={portSpec}
                onChange={(e) => setPortSpec(e.target.value)}
              />
              <Select
                label={t("ssh.firewall.protoAria")}
                value={proto}
                onChange={setProto}
                options={[
                  { value: "tcp", label: "TCP" },
                  { value: "udp", label: "UDP" },
                  { value: "both", label: "TCP + UDP" },
                ]}
              />
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "applyFw"}
                disabled={!portSpec.trim()}
                onClick={() => void handleApplyRule()}
              >
                {t("ssh.firewall.addRuleBtn")}
              </ActionButton>
            </div>
          ) : null}

          {fwLoading && !fw ? (
            <SkeletonRows rows={3} />
          ) : !fw || fw.backend === "none" ? (
            <EmptyState summary={t("ssh.firewall.noneDetectedEmpty")} />
          ) : fw.rules.length === 0 ? (
            <EmptyState summary={t("ssh.firewall.noRulesEmpty")} />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="col-num">#</th>
                    <th>{t("ssh.firewall.colPortService")}</th>
                    <th className="col-center">{t("ssh.firewall.colPolicy")}</th>
                    <th>{t("ssh.firewall.colFrom")}</th>
                    <th className="col-actions">{t("ssh.common.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {fw.rules.map((r, idx) => (
                    <tr key={`${r.number ?? idx}:${r.target}:${r.from}`}>
                      <td className="col-num tabular-nums">{r.number ?? idx + 1}</td>
                      <td className="tabular-nums">
                        <strong>{r.target}</strong>
                        {r.ssh_guard ? <span className="slot-role-pill">{t("ssh.firewall.currentSshPill")}</span> : null}
                      </td>
                      <td className="col-center">
                        <StatusBadge tone={r.action === "ALLOW" ? "ok" : "danger"} label={r.action} />
                      </td>
                      <td>
                        <span className="collection-note">{r.from || "Anywhere"}</span>
                      </td>
                      <td className="col-actions">
                        {r.ssh_guard ? (
                          <span className="collection-note">{t("ssh.firewall.lockoutProtected")}</span>
                        ) : (
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `delFw:${r.number || r.target}`}
                            onClick={() => void handleDeleteRule(r.number ?? 0, r.target)}
                          >
                            {t("ssh.common.remove")}
                          </ActionButton>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </SurfacePanel>

      <SurfacePanel
        title={t("ssh.firewall.portsTitle")}
        meta={ops?.sampled_at ? t("ssh.firewall.sampledAt", { time: ops.sampled_at }) : t("ssh.firewall.portsMetaHint")}
        actions={
          <ActionButton size="sm" variant="ghost" busy={opsLoading} onClick={onRefreshOps}>
            {t("ssh.firewall.refreshPortsBtn")}
          </ActionButton>
        }
      >
        {opsLoading && !ops ? (
          <SkeletonRows rows={3} />
        ) : !ops || ops.ports.length === 0 ? (
          <EmptyState summary={t("ssh.firewall.portsEmpty")} actionLabel={t("ssh.firewall.collectPortsBtn")} onAction={onRefreshOps} />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t("ssh.firewall.colProto")}</th>
                  <th>{t("ssh.firewall.colBindAddr")}</th>
                  <th className="col-num">{t("ssh.firewall.colPort")}</th>
                  <th>{t("ssh.firewall.colProcess")}</th>
                  <th className="col-actions">{t("ssh.firewall.colLocalMap")}</th>
                </tr>
              </thead>
              <tbody>
                {ops.ports.map((pt, idx) => {
                  const publicBound = pt.local_addr === "0.0.0.0" || pt.local_addr === "*" || pt.local_addr === "::";
                  return (
                    <tr key={`${pt.proto}:${pt.local_addr}:${pt.port}:${idx}`}>
                      <td>
                        <StatusBadge tone="neutral" label={pt.proto} />
                      </td>
                      <td className="tabular-nums">
                        {pt.local_addr}{" "}
                        {publicBound ? (
                          <StatusBadge tone="warn" label={t("ssh.firewall.publicBound")} />
                        ) : (
                          <StatusBadge tone="ok" label={t("ssh.firewall.privateBound")} />
                        )}
                      </td>
                      <td className="col-num tabular-nums">
                        <strong>:{pt.port}</strong>
                      </td>
                      <td>
                        <span className="collection-note">{pt.process || "—"}</span>
                      </td>
                      <td className="col-actions">
                        {pt.proto.startsWith("tcp") ? (
                          <ActionButton
                            size="sm"
                            variant="secondary"
                            busy={busyKey === `map:${pt.port}`}
                            onClick={() => void handleTunnelPort(pt.port, pt.process)}
                          >
                            {t("ssh.firewall.mapToLocal")}
                          </ActionButton>
                        ) : (
                          <span className="collection-note">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </SurfacePanel>
    </div>
  );
}
