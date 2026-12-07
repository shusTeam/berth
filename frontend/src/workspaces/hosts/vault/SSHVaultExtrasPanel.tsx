import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { SSHKnownHostEntryView, SSHManagedKeyInfo, SSHTunnelView } from "../../../api/types";
import { shortenMiddlePath } from "../../../api/viewModels";
import { useHosts } from "../../../state/hosts";
import { useFeedback } from "../../../state/feedback";
import { CopyPill, StatusBadge } from "../../../ui/readouts";
import { FormPair, FormRow, Select, TextField } from "../../../ui/form";
import { ActionButton } from "../../../ui/buttons";
import { DataTable, Toolbar, ToolbarSpacer } from "../../../ui/data";
import { InspectorSection, KeyValueRow } from "../../../ui/inspector";
import { ConfirmDialog, EmptyState, FeedbackBanner, InlineActivity } from "../../../ui/overlays";
import { formatRemoteBytes } from "../shared/sshFormatting";
import { useI18n } from "../../../i18n";

export function SSHVaultKeychainPanel({ onClose }: { onClose?: () => void }) {
  const { t } = useI18n();
  const feedbackStore = useFeedback();
  const [keys, setKeys] = useState<SSHManagedKeyInfo[] | null>(null);
  const [knownHosts, setKnownHosts] = useState<SSHKnownHostEntryView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<StructuredUIError | null>(null);
  const [removeTarget, setRemoveTarget] = useState<SSHKnownHostEntryView | null>(null);

  const loadAll = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      const [k, kh] = await Promise.all([berthApi.listSSHManagedKeys(), berthApi.listSSHKnownHosts()]);
      setKeys(k);
      setKnownHosts(kh);
    } catch (e) {
      setErr(classifyError(e as Error));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  return (
    <div className="workspace-stack">
      <Toolbar ariaLabel={t("ssh.v2.vaultExtras.keysToolbarAria")}>
        <ActionButton
          size="sm"
          variant="secondary"
          icon="plus"
          onClick={async () => {
            try {
              const imported = await berthApi.pickAndImportSSHKey("");
              if (imported) {
                feedbackStore.showToast(t("ssh.vaultExtras.importedKeyToast", { name: imported.file_name }));
                await loadAll();
              }
            } catch (e) {
              setErr(classifyError(e as Error));
            }
          }}
        >
          {t("ssh.v2.vaultExtras.importKeyShort")}
        </ActionButton>
        <ToolbarSpacer />
        <ActionButton size="sm" variant="ghost" busy={busy} onClick={() => void loadAll()}>{t("ssh.common.refresh")}</ActionButton>
        {onClose ? <ActionButton size="sm" variant="ghost" onClick={onClose}>{t("ssh.common.collapse")}</ActionButton> : null}
      </Toolbar>
      <FeedbackBanner error={err} onDismiss={() => setErr(null)} />
      {busy && !keys ? <InlineActivity label={t("ssh.vaultExtras.loadingKeys")} /> : null}

      <InspectorSection title={t("ssh.v2.vaultExtras.keysHeadingShort")} meta={t("ssh.vaultExtras.localKeysNote")}>
        <KeyValueRow label={t("ssh.v2.vaultExtras.managedKeysLabel")} value={t("ssh.v2.vaultExtras.keyCountVal", { count: keys?.length ?? 0 })} mono />
        <KeyValueRow label={t("ssh.v2.hostFingerprintLabel")} value={t("ssh.v2.vaultExtras.khCountVal", { count: knownHosts?.length ?? 0 })} mono />
      </InspectorSection>

      <InspectorSection title={t("ssh.vaultExtras.localKeysHeading", { count: keys?.length ?? 0 })}>
        {!keys || keys.length === 0 ? (
          <EmptyState summary={t("ssh.vaultExtras.keysEmpty")} />
        ) : (
          <DataTable
            ariaLabel={t("ssh.v2.vaultExtras.localKeysTableAria")}
            rows={keys}
            getRowId={(k) => k.path}
            selectionMode="single"
            compact
            columns={[
              {
                key: "name",
                header: t("ssh.vaultExtras.colKeyName"),
                width: "minmax(121px,1.1fr)",
                render: (k) => (
                  <span className="workspace-stack hs-gap-1">
                    <span className="toolbar-row"><strong>{k.name}</strong><StatusBadge tone={k.managed ? "ok" : "neutral"} label={k.managed ? t("ssh.v2.vaultExtras.managedShort") : "~/.ssh"} /></span>
                    <span className="collection-note">{shortenMiddlePath(k.path, 38)}</span>
                  </span>
                ),
                sortValue: (k) => k.name,
              },
              {
                key: "fingerprint",
                header: t("ssh.vaultExtras.colAlgoFp"),
                width: "minmax(141px,1fr)",
                mono: true,
                render: (k) => (
                  <span className="workspace-stack hs-gap-1">
                    <code className="collection-note">{k.key_type || "SSH Key"}</code>
                    <span className="collection-note tabular-nums">{k.fingerprint || t("ssh.vaultExtras.encryptedKey")}</span>
                  </span>
                ),
              },
              { key: "used", header: t("ssh.vaultExtras.colBoundHosts"), width: "minmax(81px,0.7fr)", render: (k) => k.used_by.length > 0 ? k.used_by.join("、") : <span className="collection-note">{t("ssh.vaultExtras.unbound")}</span> },
            ]}
            rowActions={(k) => k.public_key ? <CopyPill label={t("ssh.vaultExtras.copyPubBtn")} value={k.public_key} /> : <span className="collection-note">—</span>}
          />
        )}
      </InspectorSection>

      <InspectorSection title={t("ssh.v2.vaultExtras.recordedFpHeading", { count: knownHosts?.length ?? 0 })}>
        {!knownHosts || knownHosts.length === 0 ? (
          <EmptyState summary={t("ssh.vaultExtras.knownHostsEmpty")} />
        ) : (
          <DataTable
            ariaLabel={t("ssh.v2.vaultExtras.trustedFpAria")}
            rows={knownHosts}
            getRowId={(kh) => `${kh.line_number}-${kh.fingerprint}`}
            selectionMode="single"
            compact
            columns={[
              { key: "hosts", header: t("ssh.vaultExtras.colHostRecord"), width: "minmax(121px,1fr)", render: (kh) => <span><strong>{kh.hosts}</strong><span className="collection-note tabular-nums hs-inline-offset">#{kh.line_number}</span></span> },
              { key: "type", header: t("ssh.vaultExtras.colKeyType"), width: "81px", mono: true, render: (kh) => kh.key_type },
              { key: "fingerprint", header: t("ssh.vaultExtras.colFingerprint"), width: "minmax(141px,1fr)", mono: true, render: (kh) => kh.fingerprint },
            ]}
            rowActions={(kh) => <ActionButton size="sm" variant="ghost" onClick={() => setRemoveTarget(kh)}>{t("ssh.vaultExtras.removeFpBtn")}</ActionButton>}
          />
        )}
      </InspectorSection>

      <ConfirmDialog
        open={Boolean(removeTarget)}
        title={t("ssh.vaultExtras.removeFpTitle")}
        items={removeTarget ? [`${removeTarget.hosts} (${removeTarget.fingerprint})`] : []}
        consequence={t("ssh.vaultExtras.removeFpConsequence")}
        confirmLabel={t("ssh.common.confirmRemove")}
        onCancel={() => setRemoveTarget(null)}
        onConfirm={() => {
          const target = removeTarget;
          setRemoveTarget(null);
          if (!target) return;
          void berthApi.removeSSHKnownHost(target.line_number, target.fingerprint, true)
            .then(() => {
              feedbackStore.showToast(t("ssh.vaultExtras.removedFpToast"));
              void loadAll();
            })
            .catch((e) => setErr(classifyError(e as Error)));
        }}
      />
    </div>
  );
}

export function SSHVaultTunnelsPanel({ onClose, initialHostId }: { onClose?: () => void; initialHostId?: string }) {
  const { t } = useI18n();
  const hostsStore = useHosts();
  const feedbackStore = useFeedback();
  const hosts = hostsStore.sshHosts ?? [];
  const [tunnels, setTunnels] = useState<SSHTunnelView[]>([]);
  const [hostId, setHostId] = useState(initialHostId || hosts[0]?.id || "");
  const [remoteHost, setRemoteHost] = useState("127.0.0.1");
  const [remotePort, setRemotePort] = useState("");
  const [localPort, setLocalPort] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<StructuredUIError | null>(null);

  const loadTunnels = useCallback(async () => {
    try {
      setTunnels(await berthApi.listSSHTunnels());
    } catch (e) {
      setErr(classifyError(e as Error));
    }
  }, []);

  useEffect(() => {
    void loadTunnels();
  }, [loadTunnels]);

  useEffect(() => {
    if (!hostId && hosts.length > 0) setHostId(hosts[0].id);
  }, [hostId, hosts]);

  const startTunnel = async () => {
    const rp = Number.parseInt(remotePort.trim(), 10);
    const lp = Number.parseInt(localPort.trim(), 10) || 0;
    if (!hostId || !Number.isFinite(rp) || rp <= 0) {
      setErr({ kind: "business", message: t("ssh.vaultExtras.errInvalidPort") });
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const created = await berthApi.startSSHTunnel({
        host_id: hostId,
        remote_host: remoteHost.trim() || "127.0.0.1",
        remote_port: rp,
        local_port: lp > 0 ? lp : undefined,
        label: label.trim() || undefined,
      }, true);
      setRemotePort("");
      setLocalPort("");
      setLabel("");
      feedbackStore.showToast(t("ssh.vaultExtras.tunnelReadyToast", { local: created.local_addr, remote: created.remote_addr }));
      await loadTunnels();
    } catch (e) {
      setErr(classifyError(e as Error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="workspace-stack">
      <Toolbar ariaLabel={t("ssh.v2.vaultExtras.tunnelsToolbarAria")}>
        <span className="collection-note">{t("ssh.v2.vaultExtras.tunnelsBindHint")}</span>
        <ToolbarSpacer />
        <ActionButton size="sm" variant="ghost" onClick={() => void loadTunnels()}>{t("ssh.common.refresh")}</ActionButton>
        {onClose ? <ActionButton size="sm" variant="ghost" onClick={onClose}>{t("ssh.common.collapse")}</ActionButton> : null}
      </Toolbar>
      <FeedbackBanner error={err} onDismiss={() => setErr(null)} />

      <InspectorSection title={t("ssh.v2.vaultExtras.newTunnelHeading")} meta={t("ssh.v2.vaultExtras.activeTunnelsMeta", { count: tunnels.length })}>
        {hosts.length > 0 ? (
          <div className="workspace-stack hs-gap-2">
            <FormRow label={t("ssh.monitor.colHost")}>
              <Select label={t("ssh.vaultExtras.selectHostLabel")} value={hostId} options={hosts.map((h) => ({ value: h.id, label: h.name }))} onChange={setHostId} />
            </FormRow>
            <FormRow label={t("ssh.vaultExtras.colRemoteTarget")}>
              <FormPair
                secondaryLabel={t("ssh.firewall.colPort")}
                secondary={<TextField type="number" aria-label={t("ssh.vaultExtras.remotePortAria")} placeholder="6379" value={remotePort} onChange={(e) => setRemotePort(e.target.value)} />}
              >
                <TextField aria-label={t("ssh.vaultExtras.remoteHostAria")} placeholder="127.0.0.1" value={remoteHost} onChange={(e) => setRemoteHost(e.target.value)} />
              </FormPair>
            </FormRow>
            <FormRow label={t("ssh.v2.vaultExtras.localPortLabel")}>
              <FormPair
                secondaryLabel={t("ssh.v2.vaultExtras.tagLabel")}
                secondary={<TextField aria-label={t("ssh.vaultExtras.labelAria")} placeholder={t("ssh.form.optionalMeta")} value={label} onChange={(e) => setLabel(e.target.value)} />}
              >
                <TextField type="number" aria-label={t("ssh.vaultExtras.localPortAria")} placeholder={t("ssh.v2.vaultExtras.autoPortPlaceholder")} value={localPort} onChange={(e) => setLocalPort(e.target.value)} />
              </FormPair>
            </FormRow>
            <div className="toolbar-row hs-row-end">
              <ActionButton size="sm" variant="primary" busy={busy} disabled={!hostId || !remotePort.trim()} onClick={() => void startTunnel()}>{t("ssh.vaultExtras.startTunnelBtn")}</ActionButton>
            </div>
          </div>
        ) : <EmptyState summary={t("ssh.v2.vaultExtras.needHostEmpty")} />}
      </InspectorSection>

      <InspectorSection title={t("ssh.v2.vaultExtras.activeTunnelsHeading", { count: tunnels.length })}>
        {tunnels.length === 0 ? (
          <EmptyState summary={t("ssh.vaultExtras.tunnelsEmpty")} />
        ) : (
          <DataTable
            ariaLabel={t("ssh.v2.vaultExtras.activeTunnelsTableAria")}
            rows={tunnels}
            getRowId={(tun) => tun.id}
            selectionMode="single"
            compact
            columns={[
              { key: "host", header: t("ssh.vaultExtras.colHostLabel"), width: "minmax(101px,0.9fr)", render: (tun) => <span><strong>{tun.host_name}</strong>{tun.label ? <span className="collection-note hs-block">{tun.label}</span> : null}</span> },
              { key: "local", header: t("ssh.v2.vaultExtras.colLocalShort"), width: "minmax(111px,0.9fr)", mono: true, render: (tun) => <CopyPill value={tun.local_addr} /> },
              { key: "remote", header: t("ssh.vaultExtras.colRemoteTarget"), width: "minmax(111px,0.9fr)", mono: true, render: (tun) => tun.remote_addr },
              { key: "traffic", header: t("ssh.vaultExtras.colConnsTraffic"), width: "91px", align: "right", mono: true, render: (tun) => `${tun.active_conns} · ${formatRemoteBytes(tun.bytes_transferred)}` },
            ]}
            rowActions={(tun) => (
              <>
                <ActionButton size="sm" variant="ghost" onClick={() => void berthApi.openLocalURL(tun.local_port).catch((e) => setErr(classifyError(e as Error)))}>{t("ssh.workbench.openBtn")}</ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={async () => { await berthApi.stopSSHTunnel(tun.id); await loadTunnels(); }}>{t("ssh.common.stop")}</ActionButton>
              </>
            )}
          />
        )}
      </InspectorSection>
    </div>
  );
}
