import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { SSHHostOpsSnapshot, SSHHostProbe, SSHHostView, SSHRemoteDirListing, SSHRemoteFileContent, SSHTunnelView } from "../../../api/types";
import { useHosts } from "../../../state/hosts";
import { useFeedback } from "../../../state/feedback";
import { ActionButton } from "../../../ui/buttons";
import { Checkbox, DirectoryPicker, FormPair, FormRow, SegmentedPicker, TextAreaField, TextField, ToolbarToggle } from "../../../ui/form";
import { DataTable, Toolbar, ToolbarSpacer } from "../../../ui/data";
import { InspectorSection, KeyValueRow } from "../../../ui/inspector";
import { StatusBadge, TagPill } from "../../../ui/readouts";
import { EmptyState, InlineActivity } from "../../../ui/overlays";
import { useHostActionGuard } from "../inspector/hostDetailShared";
import { SSHHardeningPanel } from "../shared/SSHHardeningPanel";
import { formatRemoteBytes, parentPosixPath } from "../shared/sshFormatting";
import { useI18n } from "../../../i18n";

export type WorkbenchSideTabKey = "ops" | "sftp" | "security";

export function SSHWorkbenchSidePanel({
  activeHost,
  activeProbe,
  sideTab,
  setSideTab,
  detached,
  terminalCwd,
  followCwd = true,
  onToggleFollowCwd,
  onExpandDualSftp,
  onCwdDetected,
  onError,
}: {
  activeHost: SSHHostView;
  activeProbe?: SSHHostProbe;
  sideTab: WorkbenchSideTabKey;
  setSideTab: (tab: WorkbenchSideTabKey) => void;
  detached: boolean;
  terminalCwd?: string | null;
  followCwd?: boolean;
  onToggleFollowCwd?: (next: boolean) => void;
  onExpandDualSftp?: () => void;
  onCwdDetected?: (cwd: string) => void;
  onError: (error: StructuredUIError | null) => void;
}) {
  const { t } = useI18n();
  const hostsStore = useHosts();
  const feedbackStore = useFeedback();
  const { runGuarded, confirmDialog } = useHostActionGuard(activeHost, onError);
  const [opsSnap, setOpsSnap] = useState<SSHHostOpsSnapshot | null>(null);
  const [opsBusy, setOpsBusy] = useState(false);
  const [tunnels, setTunnels] = useState<SSHTunnelView[]>([]);
  const [tunnelRemotePort, setTunnelRemotePort] = useState("");
  const [tunnelLocalPort, setTunnelLocalPort] = useState("");
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [quickCmd, setQuickCmd] = useState("");
  const [statefulMode, setStatefulMode] = useState(true);
  const [quickOut, setQuickOut] = useState<{ cwd?: string; exitCode: number; output: string } | null>(null);
  const [quickBusy, setQuickBusy] = useState(false);
  const [pushLocalFile, setPushLocalFile] = useState("");
  const [pushPostCmd, setPushPostCmd] = useState("");
  const [pushBusy, setPushBusy] = useState(false);
  const [compDir, setCompDir] = useState<SSHRemoteDirListing | null>(null);
  const [compBusy, setCompBusy] = useState(false);
  const [compFile, setCompFile] = useState<SSHRemoteFileContent | null>(null);
  const [compDraft, setCompDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [noteSaving, setNoteSaving] = useState(false);

  useEffect(() => {
    setNoteDraft(activeHost.note ?? "");
    setQuickOut(null);
    setCompFile(null);
  }, [activeHost.id, activeHost.note]);

  const loadCompanionOps = useCallback(async (hostId: string) => {
    if (!hostId) return;
    setOpsBusy(true);
    try {
      const [ops, tuns] = await Promise.all([berthApi.inspectSSHHostOps(hostId), berthApi.listSSHTunnels().catch(() => [])]);
      setOpsSnap(ops);
      setTunnels(tuns);
    } catch (err) {
      onError(classifyError(err as Error));
    } finally {
      setOpsBusy(false);
    }
  }, [onError]);

  const loadCompanionSftp = useCallback(async (hostId: string, path = ".") => {
    if (!hostId) return;
    setCompBusy(true);
    try {
      setCompDir(await berthApi.listSSHRemoteDir(hostId, path));
    } catch (err) {
      onError(classifyError(err as Error));
    } finally {
      setCompBusy(false);
    }
  }, [onError]);

  useEffect(() => {
    if (sideTab === "ops") void loadCompanionOps(activeHost.id);
    else if (sideTab === "sftp") {
      const initPath = followCwd && terminalCwd && terminalCwd.startsWith("/") ? terminalCwd : ".";
      void loadCompanionSftp(activeHost.id, initPath);
    }
  }, [activeHost.id, sideTab, followCwd, terminalCwd, loadCompanionOps, loadCompanionSftp]);

  const executeQuickCmd = async (cmd: string) => {
    setQuickBusy(true);
    onError(null);
    try {
      if (statefulMode) {
        const res = await berthApi.execSSHStateful(activeHost.id, cmd, true);
        setQuickOut({ cwd: res.cwd, exitCode: res.exit_code, output: res.output });
        if (res.cwd && res.cwd.startsWith("/")) onCwdDetected?.(res.cwd);
      } else {
        const res = await berthApi.execSSHHost(activeHost.id, cmd, true);
        setQuickOut({ exitCode: res.exit_code, output: res.output });
      }
    } catch (err) {
      onError(classifyError(err as Error));
    } finally {
      setQuickBusy(false);
    }
  };

  const handleRunQuickCmd = () => {
    const trimmed = quickCmd.trim();
    if (!trimmed) return;
    runGuarded(t("ssh.detail.quickExecTitle"), trimmed, () => executeQuickCmd(trimmed));
  };

  const handleStartTunnel = async (remotePort: number, localPort = 0) => {
    if (remotePort <= 0) return;
    setTunnelBusy(true);
    onError(null);
    try {
      const tun = await berthApi.startSSHTunnel({ host_id: activeHost.id, remote_port: remotePort, local_port: localPort > 0 ? localPort : undefined }, true);
      setTunnels(await berthApi.listSSHTunnels());
      setTunnelRemotePort("");
      setTunnelLocalPort("");
      feedbackStore.showToast(t("ssh.workbench.tunnelCreatedToast", { local: tun.local_addr, remote: tun.remote_addr }));
    } catch (err) {
      onError(classifyError(err as Error));
    } finally {
      setTunnelBusy(false);
    }
  };

  const restartUnit = async (kind: "systemd" | "docker", target: string) => {
    try {
      await berthApi.controlSSHHostUnit(activeHost.id, kind, "restart", target, true);
      feedbackStore.showToast(t("ssh.workbench.restartedServiceToast", { unit: target }));
      await loadCompanionOps(activeHost.id);
    } catch (err) {
      onError(classifyError(err as Error));
    }
  };

  const pushScript = async () => {
    setPushBusy(true);
    try {
      const run = await berthApi.pushAndRunSSHScript(activeHost.id, pushLocalFile.trim(), "", pushPostCmd.trim(), true);
      feedbackStore.showToast(t("ssh.workbench.pushStartedToast", { title: run.title }));
    } catch (err) {
      onError(classifyError(err as Error));
    } finally {
      setPushBusy(false);
    }
  };

  const openRemoteEntry = async (entry: SSHRemoteDirListing["entries"][number]) => {
    if (entry.is_dir) {
      void loadCompanionSftp(activeHost.id, entry.path);
      return;
    }
    try {
      const file = await berthApi.readSSHRemoteFile(activeHost.id, entry.path);
      if (!file.binary) {
        setCompFile(file);
        setCompDraft(file.content);
      }
    } catch (err) {
      onError(classifyError(err as Error));
    }
  };

  const saveCompanionFile = async () => {
    if (!compFile) return;
    try {
      await berthApi.writeSSHRemoteFile(activeHost.id, compFile.path, compDraft, true, true);
      feedbackStore.showToast(t("ssh.workbench.savedConfigToast"));
      setCompFile(null);
    } catch (err) {
      onError(classifyError(err as Error));
    }
  };

  const saveNote = async () => {
    setNoteSaving(true);
    try {
      await berthApi.saveSSHHost({ ...activeHost, note: noteDraft }, "");
      await hostsStore.refreshSSH();
      feedbackStore.showToast(t("ssh.workbench.notesSavedToast"));
    } catch (err) {
      onError(classifyError(err as Error));
    } finally {
      setNoteSaving(false);
    }
  };

  const hostTunnels = tunnels.filter((tun) => tun.host_id === activeHost.id);
  const allServices = opsSnap?.services ?? [];
  const activeServices = allServices.filter((svc) => svc.sub === "running" || svc.active === "failed" || svc.active === "activating" || svc.active === "reloading" || svc.active === "deactivating");
  const displayServices = activeServices.length > 0 ? activeServices : allServices;
  const approvedSec = hostsStore.sshPoolStats?.approved_hosts?.[activeHost.id] ?? 0;

  return (
    <aside className="hs-workbench-side" aria-label={t("ssh.workbench.sideAria")}>
      <Toolbar ariaLabel={t("ssh.v2.workbench.sideToolbarAria")}>
        <SegmentedPicker
          ariaLabel={t("ssh.workbench.sideTabsAria")}
          value={sideTab}
          options={[{ value: "ops", label: t("ssh.v2.workbench.tabOpsShort") }, { value: "sftp", label: t("ssh.detail.tagFile") }, { value: "security", label: t("ssh.v2.workbench.tabSecShort") }]}
          onChange={setSideTab}
        />
        <ToolbarSpacer />
        {sideTab === "ops" ? <ActionButton size="sm" variant="ghost" busy={opsBusy} onClick={() => void loadCompanionOps(activeHost.id)}>{t("ssh.common.refresh")}</ActionButton> : null}
      </Toolbar>

      {sideTab === "ops" ? (
        <div className="workspace-stack hs-gap-3">
          <InspectorSection title={t("ssh.workbench.quickCmdTitle")} meta={<Checkbox checked={statefulMode} onChange={setStatefulMode} label={t("ssh.workbench.statefulLabel")} />}>
            <FormRow label={t("ssh.cron.colCommand")}>
              <FormPair
                secondaryLabel=" "
                secondaryWidth="auto"
                secondary={<ActionButton size="sm" variant="primary" busy={quickBusy} disabled={!quickCmd.trim()} onClick={() => void handleRunQuickCmd()}>{t("ssh.workbench.runBtn")}</ActionButton>}
              >
                <TextField aria-label={t("ssh.workbench.quickCmdAria")} placeholder={t("ssh.workbench.quickCmdPlaceholder")} className="hs-mono" value={quickCmd} onChange={(e) => setQuickCmd(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void handleRunQuickCmd(); }} />
              </FormPair>
            </FormRow>
            {quickOut ? (
              <div className="workspace-stack hs-gap-2">
                <KeyValueRow label={t("ssh.v2.exitCodeLabel")} value={quickOut.exitCode} mono tone={quickOut.exitCode === 0 ? "ok" : "danger"} end={quickOut.cwd ? <code className="collection-note">{quickOut.cwd}</code> : null} />
                <pre className="log-terminal hs-log-limit">{quickOut.output || t("ssh.common.noOutput")}</pre>
              </div>
            ) : null}
          </InspectorSection>

          <InspectorSection title={t("ssh.v2.workbench.localForwardShort")} meta={t("ssh.v2.workbench.loopbackOnly")}>
            <FormRow label={t("ssh.v2.workbench.remotePortLabel")}>
              <FormPair
                secondaryLabel={t("ssh.v2.workbench.localLabel")}
                secondary={<TextField type="number" aria-label={t("ssh.workbench.tunnelLocalAria")} placeholder={t("ssh.v2.workbench.autoPlaceholder")} value={tunnelLocalPort} onChange={(e) => setTunnelLocalPort(e.target.value)} />}
              >
                <TextField type="number" aria-label={t("ssh.workbench.tunnelRemoteAria")} placeholder={t("ssh.v2.workbench.portExamplePlaceholder")} value={tunnelRemotePort} onChange={(e) => setTunnelRemotePort(e.target.value)} />
              </FormPair>
            </FormRow>
            <div className="toolbar-row hs-row-end">
              <ActionButton size="sm" variant="secondary" busy={tunnelBusy} disabled={!tunnelRemotePort.trim()} onClick={() => void handleStartTunnel(Number.parseInt(tunnelRemotePort, 10) || 0, Number.parseInt(tunnelLocalPort, 10) || 0)}>{t("ssh.workbench.forwardBtn")}</ActionButton>
            </div>
            {hostTunnels.length > 0 ? (
              <DataTable
                ariaLabel={t("ssh.v2.workbench.hostTunnelsAria")}
                rows={hostTunnels}
                getRowId={(tun) => tun.id}
                selectionMode="single"
                compact
                columns={[
                  { key: "local", header: t("ssh.v2.workbench.localLabel"), width: "minmax(91px,0.8fr)", mono: true, render: (tun) => tun.local_addr },
                  { key: "remote", header: t("ssh.v2.workbench.remoteLabel"), width: "minmax(91px,0.8fr)", mono: true, render: (tun) => tun.remote_addr },
                ]}
                rowActions={(tun) => (
                  <>
                    <ActionButton size="sm" variant="ghost" onClick={() => void berthApi.openLocalURL(tun.local_port).catch((e) => onError(classifyError(e)))}>{t("ssh.workbench.openBtn")}</ActionButton>
                    <ActionButton size="sm" variant="ghost" onClick={async () => { await berthApi.stopSSHTunnel(tun.id); setTunnels(await berthApi.listSSHTunnels()); }}>{t("ssh.workbench.disconnectBtn")}</ActionButton>
                  </>
                )}
              />
            ) : <EmptyState summary={t("ssh.v2.workbench.noHostTunnels")} />}
          </InspectorSection>

          {opsSnap?.ports && opsSnap.ports.length > 0 ? (
            <InspectorSection title={t("ssh.v2.workbench.listenersTitle", { count: opsSnap.ports.length })} meta={t("ssh.v2.workbench.clickMapHint")}>
              <DataTable
                ariaLabel={t("ssh.v2.workbench.listenersTableAria")}
                rows={opsSnap.ports}
                getRowId={(pt, ) => `${pt.proto}-${pt.local_addr}-${pt.port}`}
                selectionMode="single"
                compact
                columns={[
                  { key: "port", header: t("ssh.firewall.colPort"), width: "61px", align: "right", mono: true, render: (pt) => `:${pt.port}`, sortValue: (pt) => pt.port },
                  { key: "process", header: t("ssh.v2.workbench.procColShort"), width: "minmax(91px,1fr)", render: (pt) => pt.process || pt.proto },
                ]}
                rowActions={(pt) => <ActionButton size="sm" variant="ghost" disabled={tunnelBusy} onClick={() => void handleStartTunnel(pt.port)}>{t("ssh.v2.workbench.mapColBtn")}</ActionButton>}
              />
            </InspectorSection>
          ) : null}

          <InspectorSection title={t("ssh.workbench.systemdHeading", { count: displayServices.length })}>
            {displayServices.length === 0 ? <EmptyState summary={t("ssh.workbench.noServices")} /> : (
              <DataTable
                ariaLabel={t("ssh.v2.workbench.servicesTableAria")}
                rows={displayServices}
                getRowId={(svc) => svc.unit}
                selectionMode="single"
                compact
                columns={[
                  { key: "unit", header: t("ssh.detail.colUnit"), width: "minmax(111px,1fr)", mono: true, render: (svc) => svc.unit },
                  { key: "state", header: t("ssh.common.colStatus"), width: "71px", render: (svc) => <StatusBadge tone={svc.sub === "running" ? "ok" : svc.active === "failed" ? "danger" : "warn"} label={svc.sub || svc.active} /> },
                ]}
                rowActions={(svc) => <ActionButton size="sm" variant="ghost" onClick={() => void restartUnit("systemd", svc.unit)}>{t("ssh.common.restart")}</ActionButton>}
              />
            )}
          </InspectorSection>

          {opsSnap && opsSnap.containers.length > 0 ? (
            <InspectorSection title={t("ssh.workbench.dockerHeading", { count: opsSnap.containers.length })}>
              <DataTable
                ariaLabel={t("ssh.v2.workbench.containersTableAria")}
                rows={opsSnap.containers}
                getRowId={(c) => c.id || c.name}
                selectionMode="single"
                compact
                columns={[
                  { key: "name", header: t("ssh.detail.kindContainer"), width: "minmax(111px,1fr)", render: (c) => c.name },
                  { key: "state", header: t("ssh.common.colStatus"), width: "71px", render: (c) => <StatusBadge tone={c.state === "running" ? "ok" : "neutral"} label={c.state} /> },
                ]}
                rowActions={(c) => <ActionButton size="sm" variant="ghost" onClick={() => void restartUnit("docker", c.name)}>{t("ssh.common.restart")}</ActionButton>}
              />
            </InspectorSection>
          ) : null}

          <InspectorSection title={t("ssh.v2.workbench.pushTitleSpaced")}>
            <FormRow label={t("ssh.v2.workbench.localPathLabel")}>
              <FormPair secondaryLabel=" " secondaryWidth="auto" secondary={<DirectoryPicker label={t("ssh.workbench.pickDirLabel")} onPick={(dir) => setPushLocalFile(dir)} />}>
                <TextField aria-label={t("ssh.workbench.pushFileAria")} placeholder={t("ssh.v2.workbench.absPathPlaceholder")} value={pushLocalFile} onChange={(e) => setPushLocalFile(e.target.value)} />
              </FormPair>
            </FormRow>
            <FormRow label={t("ssh.cron.cmdLabel")}>
              <TextField aria-label={t("ssh.workbench.pushCmdAria")} placeholder={t("ssh.v2.workbench.pushCmdPlaceholder")} value={pushPostCmd} onChange={(e) => setPushPostCmd(e.target.value)} />
            </FormRow>
            <div className="toolbar-row hs-row-end"><ActionButton size="sm" variant="secondary" busy={pushBusy} disabled={!pushLocalFile.trim()} onClick={() => void pushScript()}>{t("ssh.workbench.pushBtn")}</ActionButton></div>
          </InspectorSection>
        </div>
      ) : sideTab === "sftp" ? (
        <div className="workspace-stack hs-gap-3">
          <Toolbar ariaLabel={t("ssh.v2.workbench.filesToolbarAria")}>
            <code className="collection-note">{compDir?.path ?? "."}</code>
            <ToolbarSpacer />
            <ActionButton size="sm" variant="ghost" disabled={!compDir || compDir.path === "/"} onClick={() => compDir && void loadCompanionSftp(activeHost.id, parentPosixPath(compDir.path))}>{t("ssh.common.parentDir")}</ActionButton>
            {onToggleFollowCwd ? (
              <ToolbarToggle pressed={Boolean(followCwd)} onPressedChange={onToggleFollowCwd} icon="link" label={t("ssh.v2.sessions.followCwd")} />
            ) : null}
            <ActionButton size="sm" variant="secondary" onClick={() => {
              if (detached) void berthApi.openSSHSFTPWindow(activeHost.id);
              else onExpandDualSftp?.();
            }}>{t("ssh.workbench.dualViewBtn")}</ActionButton>
          </Toolbar>

          {compFile ? (
            <InspectorSection title={t("ssh.v2.files.editRemoteTitle")} meta={compFile.path}>
              <div className="workspace-stack hs-gap-2">
                <TextAreaField rows={12} aria-label={t("ssh.workbench.sideEditorAria")} className="hs-mono" value={compDraft} onChange={(e) => setCompDraft(e.target.value)} />
                <div className="toolbar-row hs-row-end">
                  <ActionButton size="sm" variant="ghost" onClick={() => setCompFile(null)}>{t("ssh.common.back")}</ActionButton>
                  <ActionButton size="sm" variant="primary" onClick={() => void saveCompanionFile()}>{t("ssh.common.backupAndSave")}</ActionButton>
                </div>
              </div>
            </InspectorSection>
          ) : compBusy && !compDir ? <InlineActivity label={t("ssh.workbench.loadingDir")} /> : (
            <InspectorSection title={t("ssh.workbench.tabSftp")} meta={compDir?.path ?? "."}>
              {!compDir || compDir.entries.length === 0 ? <EmptyState summary={t("ssh.v2.workbench.remoteDirEmpty")} /> : (
                <DataTable
                  ariaLabel={t("ssh.v2.workbench.remoteDirTableAria")}
                  rows={compDir.entries}
                  getRowId={(entry) => entry.path}
                  selectionMode="single"
                  compact
                  onActivate={(entry) => void openRemoteEntry(entry)}
                  columns={[
                    { key: "name", header: t("ssh.detail.colFileName"), width: "minmax(111px,1fr)", render: (entry) => <strong>{entry.name}</strong> },
                    { key: "kind", header: t("ssh.v2.workbench.colKind"), width: "51px", render: (entry) => <TagPill tone={entry.is_dir ? "accent" : "neutral"} label={entry.is_dir ? t("ssh.common.directory") : t("ssh.detail.tagFile")} /> },
                    { key: "size", header: t("ssh.detail.colSize"), width: "71px", align: "right", mono: true, render: (entry) => entry.is_dir ? "—" : formatRemoteBytes(entry.size) },
                  ]}
                  rowActions={(entry) => <ActionButton size="sm" variant="ghost" onClick={() => void openRemoteEntry(entry)}>{entry.is_dir ? t("ssh.common.enter") : t("ssh.common.edit")}</ActionButton>}
                />
              )}
            </InspectorSection>
          )}
        </div>
      ) : (
        <div className="workspace-stack hs-gap-3">
          <SSHHardeningPanel host={activeHost} probe={activeProbe} />
          {activeHost.env_tag === "prod" || activeHost.require_confirm ? (
            <InspectorSection title={t("ssh.workbench.agentApprovalTitle")}>
              <KeyValueRow label={t("ssh.v2.currentStatus")} value={approvedSec > 0 ? t("ssh.workbench.hostApproved") : t("ssh.workbench.hostConfirmEach")} tone={approvedSec > 0 ? "ok" : "muted"} end={<TagPill tone={approvedSec > 0 ? "accent" : "neutral"} label={approvedSec > 0 ? `${Math.ceil(approvedSec / 60)}m` : t("ssh.v2.workbench.controlledBadge")} />} />
              <div className="toolbar-row hs-row-end">
                <ActionButton size="sm" variant="secondary" onClick={async () => {
                  await berthApi.grantSSHSessionApproval(30, `host:${activeHost.id}`);
                  await hostsStore.refreshSSH();
                  feedbackStore.showToast(t("ssh.workbench.grant30Toast", { name: activeHost.name }));
                }}>{t("ssh.workbench.grant30Btn")}</ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={async () => {
                  await berthApi.revokeSSHSessionApproval(`host:${activeHost.id}`);
                  await hostsStore.refreshSSH();
                  feedbackStore.showToast(t("ssh.workbench.revokedToast"), "info");
                }}>{t("ssh.workbench.revokeNowBtn")}</ActionButton>
              </div>
            </InspectorSection>
          ) : null}

          <InspectorSection title={t("ssh.workbench.notesTitle")} meta={t("ssh.v2.workbench.agentAutoRead")}>
            <FormRow label={t("ssh.v2.notesShort")}>
              <TextAreaField rows={5} aria-label={t("ssh.workbench.notesAria")} value={noteDraft} onChange={(e) => setNoteDraft(e.target.value)} />
            </FormRow>
            <div className="toolbar-row hs-row-end"><ActionButton size="sm" variant="primary" busy={noteSaving} onClick={() => void saveNote()}>{t("ssh.workbench.saveNotesBtn")}</ActionButton></div>
          </InspectorSection>
        </div>
      )}
      {confirmDialog}
    </aside>
  );
}
