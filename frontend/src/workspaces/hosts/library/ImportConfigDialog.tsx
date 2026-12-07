import { useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { SSHConfigCandidate, SSHHostEntry } from "../../../api/types";
import { shortenMiddlePath } from "../../../api/viewModels";
import { useFeedback } from "../../../state/feedback";
import { useHosts } from "../../../state/hosts";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { DataTable } from "../../../ui/data";
import { Checkbox } from "../../../ui/form";
import { EmptyState, FeedbackBanner, OverlayDialog, SkeletonRows } from "../../../ui/overlays";
import { CopyPill, StatusBadge } from "../../../ui/readouts";
import { candidateKey, deriveHostDisplayName, isCandidateExisting } from "../shared/hostUtils";
import { useI18n } from "../../../i18n";

function toHostEntry(cand: SSHConfigCandidate): SSHHostEntry {
  return {
    id: "",
    name: cand.alias || deriveHostDisplayName(cand.host),
    host: cand.host,
    port: cand.port || 22,
    user: cand.user || "root",
    auth_mode: cand.identity_file ? "key" : "agent",
    key_path: cand.identity_file ?? "",
    proxy_jump: cand.proxy_jump ?? "",
    env_tag: "dev",
    require_confirm: false,
    note: "",
  };
}

export function ImportConfigDialog({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported?: () => void;
}) {
  const { t } = useI18n();
  const hostsStore = useHosts();
  const feedbackStore = useFeedback();
  const hosts = hostsStore.sshHosts ?? [];
  const [candidates, setCandidates] = useState<SSHConfigCandidate[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<StructuredUIError | null>(null);

  const scanConfig = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await berthApi.discoverSSHConfigHosts();
      setCandidates(list);
      const nextSelected = new Set<string>();
      for (const c of list) {
        if (!isCandidateExisting(hosts, c)) nextSelected.add(candidateKey(c));
      }
      setSelectedKeys(nextSelected);
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void scanConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const unimportedCandidates = useMemo(
    () => candidates.filter((c) => !isCandidateExisting(hosts, c)),
    [candidates, hosts],
  );
  const selectedUnimported = useMemo(
    () => unimportedCandidates.filter((c) => selectedKeys.has(candidateKey(c))),
    [unimportedCandidates, selectedKeys],
  );

  const importCandidate = async (cand: SSHConfigCandidate) => {
    const key = `importCand:${cand.alias}:${cand.host}`;
    setBusyKey(key);
    setError(null);
    try {
      const entry = toHostEntry(cand);
      await berthApi.saveSSHHost(entry, "");
      await hostsStore.refreshSSH();
      feedbackStore.showToast(t("ssh.import.importedOneToast", { name: entry.name }));
      onImported?.();
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const importSelected = async () => {
    if (selectedUnimported.length === 0) return;
    setBusyKey("importSelectedConfig");
    setError(null);
    try {
      for (const cand of selectedUnimported) await berthApi.saveSSHHost(toHostEntry(cand), "");
      await hostsStore.refreshSSH();
      feedbackStore.showToast(t("ssh.import.importedManyToast", { count: selectedUnimported.length }));
      onImported?.();
      onClose();
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <OverlayDialog
      open={open}
      label={t("ssh.import.panelTitle")}
      title={t("ssh.import.panelTitle")}
      width="lg"
      onCancel={onClose}
      footerStart={(
        <>
          <IconButton icon="refresh" label={t("ssh.import.rescanAria")} spinning={loading} onClick={() => void scanConfig()} />
          {candidates.length > 0 ? <span className="hs-dialog-meta">{t("ssh.import.foundMeta", { count: candidates.length })}</span> : null}
        </>
      )}
      footer={(
        <>
          <ActionButton disabled={busyKey === "importSelectedConfig"} onClick={onClose}>{t("ssh.common.cancel")}</ActionButton>
          <ActionButton
            variant="primary"
            busy={busyKey === "importSelectedConfig"}
            disabled={selectedUnimported.length === 0}
            onClick={() => void importSelected()}
          >
            {t("ssh.import.importSelected", { count: selectedUnimported.length })}
          </ActionButton>
        </>
      )}
    >
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      {loading ? (
        <SkeletonRows rows={4} />
      ) : candidates.length === 0 ? (
        <EmptyState summary={t("ssh.import.empty")} actionLabel={t("ssh.import.rescanBtn")} onAction={() => void scanConfig()} />
      ) : (
        <DataTable
          ariaLabel={t("ssh.v2.import.tableAria")}
          compact
          rows={candidates}
          getRowId={candidateKey}
          selectionMode="multi"
          columns={[
            {
              key: "choose",
              header: (
                <Checkbox
                  label={t("ssh.v2.import.selectAllUnimported")}
                  checked={unimportedCandidates.length > 0 && selectedUnimported.length === unimportedCandidates.length}
                  onChange={(checked) => {
                    setSelectedKeys(checked ? new Set(unimportedCandidates.map(candidateKey)) : new Set());
                  }}
                />
              ),
              width: "61px",
              render: (cand) => {
                const exists = isCandidateExisting(hosts, cand);
                const key = candidateKey(cand);
                return (
                  <Checkbox
                    label={t("ssh.import.selectAliasAria", { alias: cand.alias })}
                    checked={!exists && selectedKeys.has(key)}
                    disabled={exists}
                    onChange={(checked) => {
                      setSelectedKeys((prev) => {
                        const next = new Set(prev);
                        if (checked) next.add(key);
                        else next.delete(key);
                        return next;
                      });
                    }}
                  />
                );
              },
            },
            {
              key: "alias",
              header: t("ssh.import.colAlias"),
              width: "minmax(121px,1fr)",
              render: (cand) => <strong>{cand.alias}</strong>,
              sortValue: (cand) => cand.alias,
            },
            {
              key: "addr",
              header: t("ssh.import.colAddress"),
              width: "minmax(181px,1.4fr)",
              mono: true,
              render: (cand) => <CopyPill value={`${cand.user || "root"}@${cand.host}:${cand.port || 22}`} />,
            },
            {
              key: "key",
              header: t("ssh.import.colKeyJump"),
              width: "minmax(141px,1fr)",
              render: (cand) => (
                <span className="hs-import-keycell" title={[cand.identity_file, cand.proxy_jump].filter(Boolean).join(" · ")}>
                  {cand.identity_file ? shortenMiddlePath(cand.identity_file, 26) : t("ssh.import.agentDefault")}
                  {cand.proxy_jump ? ` · ${t("ssh.tooltip.jump", { jump: cand.proxy_jump })}` : ""}
                </span>
              ),
            },
            {
              key: "state",
              header: t("ssh.import.colStateAction"),
              width: "111px",
              align: "right",
              render: (cand) => {
                const exists = isCandidateExisting(hosts, cand);
                const key = `importCand:${cand.alias}:${cand.host}`;
                return exists ? (
                  <StatusBadge tone="neutral" label={t("ssh.import.existsBadge")} />
                ) : (
                  <ActionButton size="sm" busy={busyKey === key} onClick={() => void importCandidate(cand)}>
                    {t("ssh.import.importBtn")}
                  </ActionButton>
                );
              },
            },
          ]}
        />
      )}
    </OverlayDialog>
  );
}
