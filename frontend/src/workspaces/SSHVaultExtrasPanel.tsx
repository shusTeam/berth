import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  SSHKnownHostEntryView,
  SSHManagedKeyInfo,
  SSHTunnelView,
} from "../api/types";
import { shortenMiddlePath } from "../api/viewModels";
import { useI18n } from "../i18n";
import { useBerthStore } from "../state/BerthStore";
import { CopyPill } from "../ui/CopyPill";
import { Select, TextField } from "../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  InlineActivity,
  StatusBadge,
  SurfacePanel,
} from "../ui/primitives";
import { formatRemoteBytes, splitInlineCode } from "./sshFormatting";

export function SSHVaultKeychainPanel({ onClose }: { onClose?: () => void }) {
  const { t } = useI18n();
  const store = useBerthStore();
  const [keys, setKeys] = useState<SSHManagedKeyInfo[] | null>(null);
  const [knownHosts, setKnownHosts] = useState<SSHKnownHostEntryView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<StructuredUIError | null>(null);
  const [removeTarget, setRemoveTarget] = useState<SSHKnownHostEntryView | null>(null);

  const loadAll = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      const [k, kh] = await Promise.all([
        berthApi.listSSHManagedKeys(),
        berthApi.listSSHKnownHosts(),
      ]);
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
    <SurfacePanel
      title={t("ssh.vaultExtras.keysPanelTitle")}
      actions={
        <>
          <ActionButton
            size="sm"
            variant="secondary"
            onClick={async () => {
              try {
                const imported = await berthApi.pickAndImportSSHKey("");
                if (imported) {
                  store.showToast(t("ssh.vaultExtras.importedKeyToast", { name: imported.file_name }));
                  await loadAll();
                }
              } catch (e) {
                setErr(classifyError(e as Error));
              }
            }}
          >
            {t("ssh.vaultExtras.importKeyBtn")}
          </ActionButton>
          <ActionButton size="sm" variant="ghost" busy={busy} onClick={() => void loadAll()}>
            {t("ssh.common.refresh")}
          </ActionButton>
          {onClose ? (
            <ActionButton size="sm" variant="ghost" onClick={onClose}>
              {t("ssh.common.collapse")}
            </ActionButton>
          ) : null}
        </>
      }
    >
      <div className="workspace-stack">
        <FeedbackBanner error={err} onDismiss={() => setErr(null)} />
        {busy && !keys ? (
          <InlineActivity label={t("ssh.vaultExtras.loadingKeys")} />
        ) : (
          <>
            <div>
              <strong>{t("ssh.vaultExtras.localKeysHeading", { count: keys?.length ?? 0 })}</strong>
              <span className="collection-note" style={{ marginLeft: "var(--space-2)" }}>
                {t("ssh.vaultExtras.localKeysNote")}
              </span>
            </div>
            {!keys || keys.length === 0 ? (
              <EmptyState summary={t("ssh.vaultExtras.keysEmpty")} />
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>{t("ssh.vaultExtras.colKeyName")}</th>
                      <th>{t("ssh.vaultExtras.colAlgoFp")}</th>
                      <th>{t("ssh.vaultExtras.colBoundHosts")}</th>
                      <th style={{ textAlign: "right" }}>{t("ssh.vaultExtras.colCopyPub")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {keys.map((k) => (
                      <tr key={k.path}>
                        <td>
                          <div className="toolbar-row">
                            <strong>{k.name}</strong>
                            <StatusBadge tone={k.managed ? "ok" : "neutral"} label={k.managed ? t("ssh.vaultExtras.managedBadge") : "~/.ssh"} />
                          </div>
                          <div className="collection-note">{shortenMiddlePath(k.path, 42)}</div>
                        </td>
                        <td>
                          <code className="collection-note">{k.key_type || "SSH Key"}</code>
                          <div className="collection-note tabular-nums">{k.fingerprint || t("ssh.vaultExtras.encryptedKey")}</div>
                        </td>
                        <td>
                          {k.used_by.length > 0 ? k.used_by.join("、") : <span className="collection-note">{t("ssh.vaultExtras.unbound")}</span>}
                        </td>
                        <td style={{ textAlign: "right" }}>
                          {k.public_key ? <CopyPill label={t("ssh.vaultExtras.copyPubBtn")} value={k.public_key} /> : <span className="collection-note">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div>
              <strong>{t("ssh.vaultExtras.knownHostsHeading", { count: knownHosts?.length ?? 0 })}</strong>
            </div>
            {!knownHosts || knownHosts.length === 0 ? (
              <EmptyState summary={t("ssh.vaultExtras.knownHostsEmpty")} />
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>{t("ssh.vaultExtras.colHostRecord")}</th>
                      <th>{t("ssh.vaultExtras.colKeyType")}</th>
                      <th>{t("ssh.vaultExtras.colFingerprint")}</th>
                      <th style={{ textAlign: "right" }}>{t("ssh.common.colActions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {knownHosts.map((kh) => (
                      <tr key={`${kh.line_number}-${kh.fingerprint}`}>
                        <td>
                          <strong>{kh.hosts}</strong>
                          <span className="collection-note tabular-nums" style={{ marginLeft: "var(--space-2)" }}>
                            #{kh.line_number}
                          </span>
                        </td>
                        <td><code>{kh.key_type}</code></td>
                        <td><code className="collection-note tabular-nums">{kh.fingerprint}</code></td>
                        <td style={{ textAlign: "right" }}>
                          <ActionButton size="sm" variant="ghost" onClick={() => setRemoveTarget(kh)}>
                            {t("ssh.vaultExtras.removeFpBtn")}
                          </ActionButton>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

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
          void berthApi
            .removeSSHKnownHost(target.line_number, target.fingerprint, true)
            .then(() => {
              store.showToast(t("ssh.vaultExtras.removedFpToast"));
              void loadAll();
            })
            .catch((e) => setErr(classifyError(e as Error)));
        }}
      />
    </SurfacePanel>
  );
}

export function SSHVaultTunnelsPanel({
  onClose,
  initialHostId,
}: {
  onClose?: () => void;
  initialHostId?: string;
}) {
  const { t } = useI18n();
  const store = useBerthStore();
  const hosts = store.sshHosts ?? [];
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

  return (
    <SurfacePanel
      title={t("ssh.vaultExtras.tunnelsPanelTitle")}
      actions={
        <>
          <ActionButton size="sm" variant="ghost" onClick={() => void loadTunnels()}>
            {t("ssh.common.refresh")}
          </ActionButton>
          {onClose ? (
            <ActionButton size="sm" variant="ghost" onClick={onClose}>
              {t("ssh.common.collapse")}
            </ActionButton>
          ) : null}
        </>
      }
    >
      <div className="workspace-stack">
        <FeedbackBanner error={err} onDismiss={() => setErr(null)} />
        <span className="collection-note">
          {splitInlineCode(t("ssh.vaultExtras.tunnelsDesc")).map((seg, idx) =>
            seg.code ? <code key={idx}>{seg.text}</code> : seg.text,
          )}
        </span>

        {hosts.length > 0 ? (
          <div className="toolbar-row">
            <Select
              label={t("ssh.vaultExtras.selectHostLabel")}
              value={hostId}
              options={hosts.map((h) => ({ value: h.id, label: h.name }))}
              onChange={setHostId}
            />
            <TextField
              aria-label={t("ssh.vaultExtras.remoteHostAria")}
              placeholder={t("ssh.vaultExtras.remoteHostPlaceholder")}
              style={{ width: "var(--col-actions)" }}
              value={remoteHost}
              onChange={(e) => setRemoteHost(e.target.value)}
            />
            <TextField
              type="number"
              aria-label={t("ssh.vaultExtras.remotePortAria")}
              placeholder={t("ssh.vaultExtras.remotePortPlaceholder")}
              style={{ width: "var(--col-metric)" }}
              value={remotePort}
              onChange={(e) => setRemotePort(e.target.value)}
            />
            <TextField
              type="number"
              aria-label={t("ssh.vaultExtras.localPortAria")}
              placeholder={t("ssh.vaultExtras.localPortPlaceholder")}
              style={{ width: "var(--col-actions)" }}
              value={localPort}
              onChange={(e) => setLocalPort(e.target.value)}
            />
            <TextField
              aria-label={t("ssh.vaultExtras.labelAria")}
              placeholder={t("ssh.vaultExtras.labelPlaceholder")}
              style={{ width: "var(--col-metric)" }}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <ActionButton
              size="sm"
              variant="primary"
              busy={busy}
              onClick={async () => {
                const rp = Number.parseInt(remotePort.trim(), 10);
                const lp = Number.parseInt(localPort.trim(), 10) || 0;
                if (!hostId || !Number.isFinite(rp) || rp <= 0) {
                  setErr({ kind: "business", message: t("ssh.vaultExtras.errInvalidPort") });
                  return;
                }
                setBusy(true);
                setErr(null);
                try {
                  const created = await berthApi.startSSHTunnel(
                    {
                      host_id: hostId,
                      remote_host: remoteHost.trim() || "127.0.0.1",
                      remote_port: rp,
                      local_port: lp > 0 ? lp : undefined,
                      label: label.trim() || undefined,
                    },
                    true,
                  );
                  setRemotePort("");
                  setLocalPort("");
                  setLabel("");
                  store.showToast(
                    t("ssh.vaultExtras.tunnelReadyToast", { local: created.local_addr, remote: created.remote_addr }),
                  );
                  await loadTunnels();
                } catch (e) {
                  setErr(classifyError(e as Error));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t("ssh.vaultExtras.startTunnelBtn")}
            </ActionButton>
          </div>
        ) : null}

        {tunnels.length === 0 ? (
          <EmptyState summary={t("ssh.vaultExtras.tunnelsEmpty")} />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t("ssh.vaultExtras.colHostLabel")}</th>
                  <th>{t("ssh.vaultExtras.colLocalAddr")}</th>
                  <th>{t("ssh.vaultExtras.colRemoteTarget")}</th>
                  <th style={{ textAlign: "right" }}>{t("ssh.vaultExtras.colConnsTraffic")}</th>
                  <th style={{ textAlign: "right" }}>{t("ssh.common.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {tunnels.map((tun) => (
                  <tr key={tun.id}>
                    <td>
                      <strong>{tun.host_name}</strong>
                      {tun.label ? <div className="collection-note">{tun.label}</div> : null}
                    </td>
                    <td><CopyPill value={tun.local_addr} /></td>
                    <td><code className="tabular-nums">{tun.remote_addr}</code></td>
                    <td className="tabular-nums" style={{ textAlign: "right" }}>
                      {t("ssh.vaultExtras.activeConns", {
                        count: tun.active_conns,
                        bytes: formatRemoteBytes(tun.bytes_transferred),
                      })}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <div className="toolbar-row" style={{ justifyContent: "flex-end" }}>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => void berthApi.openLocalURL(tun.local_port).catch((e) => setErr(classifyError(e as Error)))}
                        >
                          {t("ssh.vaultExtras.openInBrowser")}
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={async () => {
                            await berthApi.stopSSHTunnel(tun.id);
                            await loadTunnels();
                          }}
                        >
                          {t("ssh.common.stop")}
                        </ActionButton>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </SurfacePanel>
  );
}
