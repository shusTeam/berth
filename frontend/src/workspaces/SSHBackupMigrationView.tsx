import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  SSHBackupPolicy,
  SSHBackupSnapshot,
  SSHHostView,
  SSHMigrationCandidate,
  SSHMigrationSpec,
} from "../api/types";
import { useI18n } from "../i18n";
import { useBerthStore } from "../state/BerthStore";
import { Checkbox, InlineCollapse, Select, SettingRow, TextField } from "../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  IconButton,
  SegmentedPicker,
  SkeletonRows,
  StatusBadge,
  SurfacePanel,
} from "../ui/primitives";
import { formatRemoteBytes } from "./sshFormatting";

const BACKUP_CHANGED_EVENT = "berth:ssh-backup-changed";

function notifyBackupChanged() {
  window.dispatchEvent(new CustomEvent(BACKUP_CHANGED_EVENT));
}

export function SSHBackupRightPane({
  hosts: hostsProp,
  mode,
  policyId,
  onSelectPolicy,
}: {
  hosts?: SSHHostView[];
  mode: "create" | "snaps" | "migrate";
  policyId?: string;
  onSelectPolicy?: (id: string) => void;
}) {
  const { t } = useI18n();
  const store = useBerthStore();
  const hosts = hostsProp ?? store.sshHosts ?? [];

  const [policies, setPolicies] = useState<SSHBackupPolicy[]>([]);
  const [loadingPolicies, setLoadingPolicies] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  // Create Backup Policy state
  const [title, setTitle] = useState("");
  const [sourceHostId, setSourceHostId] = useState(() => store.activeSSHHostId || hosts[0]?.id || "");
  const [targetKind, setTargetKind] = useState<"remote_host" | "local_vault">("remote_host");
  const [targetHostId, setTargetHostId] = useState("");
  const [targetDir, setTargetDir] = useState("");
  const [schedule, setSchedule] = useState("20 3 * * *");
  const [keepCount, setKeepCount] = useState(14);
  const [dumpDatabases, setDumpDatabases] = useState(true);
  const [extraPathsText, setExtraPathsText] = useState("/opt/stacks, /etc/caddy, /etc/nginx");

  // Snapshot inspection & failover restore
  const [selectedPolicyId, setSelectedPolicyId] = useState(policyId ?? "");
  const [snaps, setSnaps] = useState<SSHBackupSnapshot[]>([]);
  const [loadingSnaps, setLoadingSnaps] = useState(false);
  const [restoreConfirm, setRestoreConfirm] = useState<{
    policy: SSHBackupPolicy;
    snap: SSHBackupSnapshot;
    targetHostId: string;
  } | null>(null);

  // Zero-downtime migration state
  const [migSourceId, setMigSourceId] = useState(() => store.activeSSHHostId || hosts[0]?.id || "");
  const [migTargetId, setMigTargetId] = useState("");
  const [migCandidate, setMigCandidate] = useState<SSHMigrationCandidate | null>(null);
  const [selectedSiteDomains, setSelectedSiteDomains] = useState<Set<string>>(() => new Set());
  const [selectedStackDirs, setSelectedStackDirs] = useState<Set<string>>(() => new Set());
  const [migDumpDB, setMigDumpDB] = useState(true);
  const [migRewriteGateway, setMigRewriteGateway] = useState<"preserve" | "caddy">("caddy");
  const [migVerifySmoke, setMigVerifySmoke] = useState(true);
  const lastMigCandidateRef = useRef<SSHMigrationCandidate | null>(null);

  useEffect(() => {
    if (migCandidate) {
      lastMigCandidateRef.current = migCandidate;
    }
  }, [migCandidate]);

  useEffect(() => {
    if (policyId !== undefined) {
      setSelectedPolicyId(policyId);
    }
  }, [policyId]);

  const loadPolicies = useCallback(async () => {
    setLoadingPolicies(true);
    try {
      const list = await berthApi.listSSHBackupPolicies();
      setPolicies(list);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoadingPolicies(false);
    }
  }, []);

  useEffect(() => {
    if (store.sshHosts === null) void store.refreshSSH();
    if (mode === "snaps") {
      void loadPolicies();
    }
  }, [loadPolicies, mode, store]);

  useEffect(() => {
    if (mode !== "snaps") return;
    const onChanged = () => void loadPolicies();
    window.addEventListener(BACKUP_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(BACKUP_CHANGED_EVENT, onChanged);
  }, [loadPolicies, mode]);

  useEffect(() => {
    if (!sourceHostId && hosts.length > 0) {
      setSourceHostId(hosts[0].id);
    }
    if (!targetHostId && hosts.length > 1) {
      const other = hosts.find((h) => h.id !== (sourceHostId || hosts[0]?.id));
      if (other) setTargetHostId(other.id);
    }
    if (!migSourceId && hosts.length > 0) {
      setMigSourceId(hosts[0].id);
    }
    if (!migTargetId && hosts.length > 1) {
      const other = hosts.find((h) => h.id !== (migSourceId || hosts[0]?.id));
      if (other) setMigTargetId(other.id);
    }
  }, [hosts, sourceHostId, targetHostId, migSourceId, migTargetId]);

  const hostOptions = useMemo(
    () => hosts.map((h) => ({ value: h.id, label: `${h.name} (${h.host})` })),
    [hosts],
  );

  const activePolicy = useMemo(() => {
    const targetId = policyId || selectedPolicyId;
    return policies.find((p) => p.id === targetId) ?? policies[0] ?? null;
  }, [policies, policyId, selectedPolicyId]);

  const loadSnapshots = useCallback(async (pid: string) => {
    if (!pid) {
      setSnaps([]);
      return;
    }
    setLoadingSnaps(true);
    setLocalError(null);
    try {
      const list = await berthApi.listSSHBackupSnapshots(pid);
      setSnaps(list);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoadingSnaps(false);
    }
  }, []);

  useEffect(() => {
    if (mode !== "snaps" || !activePolicy?.id) return;
    void loadSnapshots(activePolicy.id);
  }, [activePolicy?.id, loadSnapshots, mode]);

  const handleSavePolicy = async () => {
    setBusyKey("savePolicy");
    setLocalError(null);
    try {
      const paths = extraPathsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = await berthApi.saveSSHBackupPolicy(
        {
          id: "",
          title:
            title.trim() ||
            t("ssh.backup.defaultPolicyTitle", {
              name: hosts.find((h) => h.id === sourceHostId)?.name ?? sourceHostId,
            }),
          source_host_id: sourceHostId,
          target_kind: targetKind,
          target_host_id: targetKind === "remote_host" ? targetHostId : undefined,
          target_dir: targetDir.trim() || (targetKind === "local_vault" ? "@vault" : ""),
          schedule: schedule.trim() || "20 3 * * *",
          keep_count: keepCount,
          include_stacks: ["*"],
          include_sites: ["*"],
          extra_paths: paths,
          dump_databases: dumpDatabases,
          enabled: true,
        },
        true,
      );
      setTitle("");
      store.showToast(t("ssh.backup.savedPolicyToast", { title: saved.title }));
      notifyBackupChanged();
      if (onSelectPolicy) {
        onSelectPolicy(saved.id);
      } else {
        store.focusRightDock({
          entityType: "ssh-backup-snaps",
          entityId: saved.id,
          title: saved.title,
          workspace: "hosts",
          forceOpen: true,
        });
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunNow = async (p: SSHBackupPolicy) => {
    setBusyKey(`run:${p.id}`);
    setLocalError(null);
    try {
      const run = await berthApi.runSSHBackupNow(p.id, true);
      store.showToast(t("ssh.backup.startedBackupToast", { title: run.title }));
      notifyBackupChanged();
      await store.refreshActivityData();
      void actionApi.show(run.run_id);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleInspectMigration = async () => {
    if (!migSourceId) return;
    setBusyKey("inspectMig");
    setLocalError(null);
    try {
      const cand = await berthApi.inspectSSHMigrationCandidate(migSourceId);
      setMigCandidate(cand);
      setSelectedSiteDomains(new Set(cand.sites.map((s) => s.domain)));
      setSelectedStackDirs(new Set(cand.stacks.map((s) => s.dir)));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleStartMigration = async () => {
    if (!migSourceId || !migTargetId) return;
    setBusyKey("runMig");
    setLocalError(null);
    try {
      const spec: SSHMigrationSpec = {
        source_host_id: migSourceId,
        target_host_id: migTargetId,
        mode:
          selectedSiteDomains.size > 0 && selectedStackDirs.size > 0
            ? "full"
            : selectedSiteDomains.size > 0
              ? "site"
              : "stack",
        transfer_mode: "berth_relay",
        stack_dirs: [...selectedStackDirs],
        site_domains: [...selectedSiteDomains],
        include_db_dumps: migDumpDB,
        rewrite_gateway: migRewriteGateway,
        start_on_target: true,
        verify_smoke: migVerifySmoke,
      };
      const run = await berthApi.runSSHHostMigration(spec, true);
      store.showToast(t("ssh.backup.startedMigrationToast", { title: run.title }));
      await store.refreshActivityData();
      void actionApi.show(run.run_id);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const activeMigCandidate = migCandidate ?? lastMigCandidateRef.current;

  return (
    <div key={`${mode}:${policyId ?? ""}`} className="workspace-stack pane-stage-enter">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {mode === "create" ? (
        <SurfacePanel title={t("ssh.backup.createPanelTitle")}>
          <div className="workspace-stack">
            <div className="host-form-grid">
              <div className="host-form-field">
                <span className="host-form-label">{t("ssh.backup.sourceHostLabel")}</span>
                <Select
                  label={t("ssh.backup.sourceHostLabel")}
                  value={sourceHostId}
                  onChange={setSourceHostId}
                  options={hostOptions.length > 0 ? hostOptions : [{ value: "", label: t("ssh.backup.noHostsOption") }]}
                />
              </div>
              <div className="host-form-field">
                <span className="host-form-label">{t("ssh.backup.targetLabel")}</span>
                <SegmentedPicker
                  size="sm"
                  ariaLabel={t("ssh.backup.targetTypeAria")}
                  value={targetKind}
                  onChange={(v) => setTargetKind(v)}
                  options={[
                    { value: "remote_host", label: t("ssh.backup.targetRemote") },
                    { value: "local_vault", label: t("ssh.backup.targetLocal") },
                  ]}
                />
              </div>

              <div className="host-form-span">
                <InlineCollapse open={targetKind === "remote_host"}>
                  <div className="host-form-field">
                    <span className="host-form-label">{t("ssh.backup.remoteTargetLabel")}</span>
                    <Select
                      label={t("ssh.backup.remoteTargetAria")}
                      value={targetHostId}
                      onChange={setTargetHostId}
                      options={hostOptions.filter((o) => o.value !== sourceHostId)}
                    />
                  </div>
                </InlineCollapse>
              </div>

              <label className="host-form-field">
                <span className="host-form-label">
                  {targetKind === "remote_host" ? t("ssh.backup.remoteDirLabel") : t("ssh.backup.localDirLabel")}
                </span>
                <TextField
                  className="tabular-nums"
                  aria-label={t("ssh.backup.storagePathAria")}
                  placeholder={targetKind === "remote_host" ? "/var/backups/berth/prod" : t("ssh.backup.localDirPlaceholder")}
                  value={targetDir}
                  onChange={(e) => setTargetDir(e.target.value)}
                />
              </label>

              <label className="host-form-field">
                <span className="host-form-label">{t("ssh.backup.cronLabel")}</span>
                <TextField
                  className="tabular-nums"
                  aria-label={t("ssh.backup.cronAria")}
                  placeholder="20 3 * * *"
                  value={schedule}
                  onChange={(e) => setSchedule(e.target.value)}
                />
              </label>

              <label className="host-form-field">
                <span className="host-form-label">{t("ssh.backup.keepLabel")}</span>
                <TextField
                  type="number"
                  className="tabular-nums"
                  aria-label={t("ssh.backup.keepAria")}
                  min={1}
                  max={365}
                  value={keepCount}
                  onChange={(e) => setKeepCount(Math.max(1, Number.parseInt(e.target.value, 10) || 14))}
                />
              </label>

              <label className="host-form-field">
                <span className="host-form-label">{t("ssh.backup.policyNameLabel")}</span>
                <TextField
                  aria-label={t("ssh.backup.policyNameAria")}
                  placeholder={t("ssh.backup.policyNamePlaceholder")}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>

              <label className="host-form-field">
                <span className="host-form-label">{t("ssh.backup.extraPathsLabel")}</span>
                <TextField
                  className="tabular-nums"
                  aria-label={t("ssh.backup.extraPathsAria")}
                  value={extraPathsText}
                  onChange={(e) => setExtraPathsText(e.target.value)}
                />
              </label>
            </div>

            <SettingRow
              title={t("ssh.backup.dumpDbTitle")}
              description={t("ssh.backup.dumpDbDesc")}
            >
              <Checkbox checked={dumpDatabases} onChange={setDumpDatabases} label={t("ssh.backup.dumpDbLabel")} />
            </SettingRow>

            <div className="host-form-footer">
              {!onSelectPolicy ? (
                <ActionButton size="sm" variant="ghost" onClick={() => store.clearRightDockFocus()}>
                  {t("ssh.common.cancel")}
                </ActionButton>
              ) : null}
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "savePolicy"}
                disabled={!sourceHostId || (targetKind === "remote_host" && !targetHostId)}
                onClick={() => void handleSavePolicy()}
              >
                {t("ssh.backup.savePolicyBtn")}
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      ) : null}

      {mode === "migrate" ? (
        <SurfacePanel
          title={t("ssh.backup.migTitle")}
          meta={t("ssh.backup.migMeta")}
        >
          <div className="workspace-stack">
            <div className="host-form-grid">
              <div className="host-form-field">
                <span className="host-form-label">{t("ssh.backup.migSourceLabel")}</span>
                <Select
                  label={t("ssh.backup.migSourceAria")}
                  value={migSourceId}
                  onChange={(v) => {
                    setMigSourceId(v);
                    setMigCandidate(null);
                  }}
                  options={hostOptions}
                />
              </div>
              <div className="host-form-field">
                <span className="host-form-label">{t("ssh.backup.migTargetLabel")}</span>
                <Select
                  label={t("ssh.backup.migTargetAria")}
                  value={migTargetId}
                  onChange={setMigTargetId}
                  options={hostOptions.filter((o) => o.value !== migSourceId)}
                />
              </div>
            </div>

            <div className="toolbar-row">
              <ActionButton
                size="sm"
                variant="secondary"
                busy={busyKey === "inspectMig"}
                disabled={!migSourceId}
                onClick={() => void handleInspectMigration()}
              >
                {t("ssh.backup.scanAssetsBtn")}
              </ActionButton>
              {migCandidate ? (
                <span className="collection-note">
                  {t("ssh.backup.scanSummary", {
                    sites: migCandidate.sites.length,
                    stacks: migCandidate.stacks.length,
                    dbs: migCandidate.db_containers.length,
                  })}
                </span>
              ) : null}
            </div>

            <InlineCollapse open={Boolean(migCandidate)}>
              {activeMigCandidate ? (
                <div className="workspace-stack">
                  {activeMigCandidate.sites.length > 0 ? (
                    <div className="panel-inset">
                      <strong>{t("ssh.backup.migSitesHeading")}</strong>
                      <div className="workspace-stack" style={{ marginTop: "var(--space-2)" }}>
                        {activeMigCandidate.sites.map((site) => (
                          <Checkbox
                            key={site.domain}
                            checked={selectedSiteDomains.has(site.domain)}
                            onChange={(checked) => {
                              const next = new Set(selectedSiteDomains);
                              if (checked) {
                                next.add(site.domain);
                                if (site.matched_stack) {
                                  setSelectedStackDirs((prev) => new Set([...prev, site.matched_stack!]));
                                }
                              } else {
                                next.delete(site.domain);
                              }
                              setSelectedSiteDomains(next);
                            }}
                            label={`${site.domain} (${site.engine} -> ${site.target}${site.matched_stack ? t("ssh.backup.linkedStackSuffix", { dir: site.matched_stack }) : ""})`}
                          />
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {activeMigCandidate.stacks.length > 0 ? (
                    <div className="panel-inset">
                      <strong>{t("ssh.backup.migStacksHeading")}</strong>
                      <div className="workspace-stack" style={{ marginTop: "var(--space-2)" }}>
                        {activeMigCandidate.stacks.map((st) => (
                          <Checkbox
                            key={st.dir}
                            checked={selectedStackDirs.has(st.dir)}
                            onChange={(checked) => {
                              const next = new Set(selectedStackDirs);
                              if (checked) next.add(st.dir);
                              else next.delete(st.dir);
                              setSelectedStackDirs(next);
                            }}
                            label={`${st.name} (${st.dir} · ${st.source})`}
                          />
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <SettingRow
                    title={t("ssh.backup.gatewayModeTitle")}
                    description={t("ssh.backup.gatewayModeDesc")}
                  >
                    <SegmentedPicker
                      size="sm"
                      ariaLabel={t("ssh.backup.gatewayModeAria")}
                      value={migRewriteGateway}
                      onChange={setMigRewriteGateway}
                      options={[
                        { value: "caddy", label: t("ssh.backup.gatewayCaddy") },
                        { value: "preserve", label: t("ssh.backup.gatewayPreserve") },
                      ]}
                    />
                  </SettingRow>

                  <SettingRow title={t("ssh.backup.migOptionsTitle")}>
                    <Checkbox checked={migDumpDB} onChange={setMigDumpDB} label={t("ssh.backup.migDumpLabel")} />
                    <Checkbox checked={migVerifySmoke} onChange={setMigVerifySmoke} label={t("ssh.backup.migSmokeLabel")} />
                  </SettingRow>

                  <div className="host-form-footer">
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={busyKey === "runMig"}
                      disabled={
                        !migTargetId ||
                        migSourceId === migTargetId ||
                        (selectedSiteDomains.size === 0 && selectedStackDirs.size === 0)
                      }
                      onClick={() => void handleStartMigration()}
                    >
                      {t("ssh.backup.startMigBtn")}
                    </ActionButton>
                  </div>
                </div>
              ) : null}
            </InlineCollapse>
          </div>
        </SurfacePanel>
      ) : null}

      {mode === "snaps" ? (
        <>
          {loadingPolicies && policies.length === 0 ? (
            <SkeletonRows rows={3} />
          ) : !activePolicy ? (
            <EmptyState
              summary={t("ssh.backup.snapsEmptyPolicy")}
              actionLabel={t("ssh.backup.newPolicyBtn")}
              onAction={() =>
                store.focusRightDock({
                  entityType: "ssh-backup-create",
                  entityId: "new",
                  workspace: "hosts",
                  forceOpen: true,
                })
              }
            />
          ) : (
            <SurfacePanel
              title={t("ssh.backup.snapsTitle", { title: activePolicy.title })}
              meta={t("ssh.backup.snapsMeta", { count: snaps.length })}
              actions={
                <>
                  {policies.length > 1 ? (
                    <Select
                      label={t("ssh.backup.switchPolicyAria")}
                      value={activePolicy.id}
                      onChange={(nextId) => {
                        setSelectedPolicyId(nextId);
                        if (onSelectPolicy) {
                          onSelectPolicy(nextId);
                        } else {
                          const nextPolicy = policies.find((p) => p.id === nextId);
                          store.focusRightDock({
                            entityType: "ssh-backup-snaps",
                            entityId: nextId,
                            title: nextPolicy?.title,
                            workspace: "hosts",
                            forceOpen: true,
                          });
                        }
                      }}
                      options={policies.map((p) => ({ value: p.id, label: p.title }))}
                    />
                  ) : null}
                  <IconButton
                    icon="refresh"
                    label={t("ssh.backup.refreshSnapsAria")}
                    spinning={loadingSnaps}
                    onClick={() => void loadSnapshots(activePolicy.id)}
                  />
                  <ActionButton
                    size="sm"
                    variant="primary"
                    busy={busyKey === `run:${activePolicy.id}`}
                    onClick={() => void handleRunNow(activePolicy)}
                  >
                    {t("ssh.backup.backupNowBtn")}
                  </ActionButton>
                </>
              }
            >
              {loadingSnaps && snaps.length === 0 ? (
                <SkeletonRows rows={3} />
              ) : snaps.length === 0 ? (
                <EmptyState
                  summary={t("ssh.backup.snapsEmpty")}
                  actionLabel={t("ssh.backup.backupNowBtn")}
                  onAction={() => void handleRunNow(activePolicy)}
                />
              ) : (
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>{t("ssh.backup.colSnapId")}</th>
                        <th>{t("ssh.backup.colCreatedAt")}</th>
                        <th className="col-num">{t("ssh.backup.colSizeDelta")}</th>
                        <th className="col-center">{t("ssh.backup.colDbDump")}</th>
                        <th className="col-actions">{t("ssh.backup.colRestore")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snaps.map((sn) => (
                        <tr key={sn.id}>
                          <td className="tabular-nums">
                            <strong>{sn.id}</strong> {sn.is_latest ? <StatusBadge tone="ok" label={t("ssh.backup.latestBadge")} /> : null}
                          </td>
                          <td className="tabular-nums">{sn.created_at}</td>
                          <td className="col-num tabular-nums">
                            {formatRemoteBytes(sn.total_bytes)}
                            {sn.delta_bytes !== undefined
                              ? t("ssh.backup.deltaSize", { size: formatRemoteBytes(sn.delta_bytes) })
                              : ""}
                          </td>
                          <td className="col-center">
                            <StatusBadge
                              tone={sn.has_db_dump ? "ok" : "neutral"}
                              label={sn.has_db_dump ? t("ssh.backup.hasDbDump") : t("ssh.backup.filesOnly")}
                            />
                          </td>
                          <td className="col-actions">
                            <ActionButton
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                setRestoreConfirm({
                                  policy: activePolicy,
                                  snap: sn,
                                  targetHostId: activePolicy.source_host_id,
                                })
                              }
                            >
                              {t("ssh.backup.restoreBtn")}
                            </ActionButton>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </SurfacePanel>
          )}

          <ConfirmDialog
            open={Boolean(restoreConfirm)}
            danger
            title={t("ssh.backup.restoreDialogTitle")}
            items={
              restoreConfirm
                ? [
                    t("ssh.backup.restoreDialogItem", {
                      id: restoreConfirm.snap.id,
                      size: formatRemoteBytes(restoreConfirm.snap.total_bytes),
                    }),
                  ]
                : []
            }
            consequence={
              restoreConfirm ? (
                <div className="workspace-stack">
                  <span>{t("ssh.backup.restoreDialogHint")}</span>
                  <Select
                    label={t("ssh.backup.restoreTargetAria")}
                    value={restoreConfirm.targetHostId}
                    onChange={(val) => setRestoreConfirm((cur) => (cur ? { ...cur, targetHostId: val } : null))}
                    options={hostOptions}
                  />
                </div>
              ) : null
            }
            confirmLabel={t("ssh.backup.restoreConfirmBtn")}
            busy={busyKey === "restoreSnap"}
            onCancel={() => setRestoreConfirm(null)}
            onConfirm={() => {
              const rc = restoreConfirm;
              if (!rc) return;
              setBusyKey("restoreSnap");
              void berthApi
                .restoreSSHBackupSnapshot(rc.policy.id, rc.snap.id, rc.targetHostId, true)
                .then((run) => {
                  setRestoreConfirm(null);
                  store.showToast(t("ssh.backup.restoringToast", { title: run.title }));
                  void actionApi.show(run.run_id);
                  return store.refreshActivityData();
                })
                .catch((err) => setLocalError(classifyError(err as Error)))
                .finally(() => setBusyKey(null));
            }}
          />
        </>
      ) : null}
    </div>
  );
}

export function SSHBackupMigrationView({
  hosts: hostsProp,
  initialHostId,
  detached = false,
}: {
  hosts?: SSHHostView[];
  initialHostId?: string;
  detached?: boolean;
} = {}) {
  const { t } = useI18n();
  const store = useBerthStore();
  const { refreshSSH, refreshActivityData } = store;
  useEffect(() => {
    if (!detached) return;
    void refreshSSH();
    void refreshActivityData();
  }, [detached, refreshSSH, refreshActivityData]);

  const hosts = hostsProp ?? store.sshHosts ?? [];
  const [policies, setPolicies] = useState<SSHBackupPolicy[]>([]);
  const [loadingPolicies, setLoadingPolicies] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  // Detached window local state
  const [detachedMode, setDetachedMode] = useState<"snaps" | "create" | "migrate">("snaps");
  const [detachedPolicyId, setDetachedPolicyId] = useState<string>("");

  const loadPolicies = useCallback(async () => {
    setLoadingPolicies(true);
    try {
      const list = await berthApi.listSSHBackupPolicies();
      setPolicies(list);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoadingPolicies(false);
    }
  }, []);

  useEffect(() => {
    if (store.sshHosts === null) void store.refreshSSH();
    void loadPolicies();
  }, [loadPolicies, store]);

  useEffect(() => {
    const onChanged = () => void loadPolicies();
    window.addEventListener(BACKUP_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(BACKUP_CHANGED_EVENT, onChanged);
  }, [loadPolicies]);

  useEffect(() => {
    if (!detached || detachedPolicyId || policies.length === 0) return;
    const matched = initialHostId ? policies.find((p) => p.source_host_id === initialHostId) : undefined;
    setDetachedPolicyId(matched?.id ?? policies[0].id);
  }, [detached, detachedPolicyId, initialHostId, policies]);

  const handleRunNow = async (p: SSHBackupPolicy) => {
    setBusyKey(`run:${p.id}`);
    setLocalError(null);
    try {
      const run = await berthApi.runSSHBackupNow(p.id, true);
      store.showToast(t("ssh.backup.startedBackupToast", { title: run.title }));
      await store.refreshActivityData();
      void actionApi.show(run.run_id);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeletePolicy = (p: SSHBackupPolicy) => {
    setBusyKey(`del:${p.id}`);
    void berthApi
      .deleteSSHBackupPolicy(p.id, true)
      .then(() => {
        store.showToast(t("ssh.backup.deletedPolicyToast", { title: p.title }));
        if (!detached && store.rightDockFocus?.entityType === "ssh-backup-snaps" && store.rightDockFocus?.entityId === p.id) {
          store.clearRightDockFocus();
        }
        if (detached && detachedPolicyId === p.id) {
          setDetachedPolicyId("");
        }
        notifyBackupChanged();
        return loadPolicies();
      })
      .catch((err) => setLocalError(classifyError(err as Error)))
      .finally(() => setBusyKey(null));
  };

  const openPolicySnaps = (p: SSHBackupPolicy) => {
    if (detached) {
      setDetachedPolicyId(p.id);
      setDetachedMode("snaps");
      return;
    }
    store.focusRightDock({
      entityType: "ssh-backup-snaps",
      entityId: p.id,
      title: p.title,
      workspace: "hosts",
      forceOpen: true,
    });
  };

  const openCreatePolicy = () => {
    if (detached) {
      setDetachedMode("create");
      return;
    }
    store.focusRightDock({
      entityType: "ssh-backup-create",
      entityId: "new",
      workspace: "hosts",
      forceOpen: true,
    });
  };

  const renderPolicyTable = () => {
    if (loadingPolicies && policies.length === 0) {
      return <SkeletonRows rows={3} />;
    }
    if (policies.length === 0) {
      return (
        <EmptyState
          summary={t("ssh.backup.policiesEmpty")}
          actionLabel={t("ssh.backup.createFirstPolicyBtn")}
          onAction={openCreatePolicy}
        />
      );
    }
    return (
      <div className="surface-card">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>{t("ssh.backup.colPolicy")}</th>
                <th>{t("ssh.backup.colTopology")}</th>
                <th>{t("ssh.backup.colScheduleKeep")}</th>
                <th className="col-center">{t("ssh.backup.colLastStatus")}</th>
                <th className="col-actions">{t("ssh.common.colActions")}</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((p) => {
                const srcName = hosts.find((h) => h.id === p.source_host_id)?.name ?? p.source_host_id;
                const dstName =
                  p.target_kind === "local_vault"
                    ? t("ssh.backup.localVaultName")
                    : (hosts.find((h) => h.id === p.target_host_id)?.name ?? p.target_host_id);
                const isSelected = detached
                  ? detachedMode === "snaps" && detachedPolicyId === p.id
                  : store.rightDockFocus?.entityType === "ssh-backup-snaps" &&
                    store.rightDockFocus?.entityId === p.id;
                return (
                  <tr
                    key={p.id}
                    data-selected={isSelected ? "true" : undefined}
                    style={{ cursor: "pointer" }}
                    onClick={() => openPolicySnaps(p)}
                  >
                    <td>
                      <strong>{p.title}</strong>
                      {p.last_summary ? <div className="collection-note">{p.last_summary}</div> : null}
                    </td>
                    <td>
                      <span>
                        {srcName} → <strong>{dstName}</strong>
                      </span>
                      <div className="collection-note tabular-nums">{p.target_dir}</div>
                    </td>
                    <td className="tabular-nums">
                      <span className="slot-role-pill">{p.schedule}</span>
                      <span className="collection-note">{t("ssh.backup.keepCountLabel", { count: p.keep_count })}</span>
                    </td>
                    <td className="col-center">
                      <StatusBadge
                        tone={
                          p.last_status === "succeeded"
                            ? "ok"
                            : p.last_status === "failed"
                              ? "danger"
                              : p.last_status === "pending_provision"
                                ? "warn"
                                : "neutral"
                        }
                        label={
                          p.last_status === "succeeded"
                            ? t("ssh.backup.statusSucceeded")
                            : p.last_status === "failed"
                              ? t("ssh.backup.statusFailed")
                              : p.last_status === "pending_provision"
                                ? t("ssh.backup.statusPending")
                                : t("ssh.backup.statusIdle")
                        }
                      />
                    </td>
                    <td className="col-actions">
                      <span className="table-row-actions" onClick={(e) => e.stopPropagation()}>
                        <ActionButton
                          size="sm"
                          variant="primary"
                          busy={busyKey === `run:${p.id}`}
                          onClick={() => void handleRunNow(p)}
                        >
                          {t("ssh.backup.backupNowBtn")}
                        </ActionButton>
                        <ActionButton size="sm" variant="secondary" onClick={() => openPolicySnaps(p)}>
                          {t("ssh.backup.snapsActionBtn")}
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={busyKey === `del:${p.id}`}
                          onClick={() => handleDeletePolicy(p)}
                        >
                          {t("ssh.common.remove")}
                        </ActionButton>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  if (detached) {
    return (
      <div className="workspace-stack" style={{ padding: "var(--space-4)" }}>
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        <div className="desktop-toolbar">
          <div className="desktop-toolbar-lead">
            <SegmentedPicker
              size="sm"
              ariaLabel={t("ssh.backup.detachedTabAria")}
              value={detachedMode}
              onChange={setDetachedMode}
              options={[
                { value: "snaps", label: t("ssh.backup.detachedTabSnaps", { count: policies.length }) },
                { value: "create", label: t("ssh.backup.detachedTabCreate") },
                { value: "migrate", label: t("ssh.backup.detachedTabMigrate") },
              ]}
            />
          </div>
          <div className="desktop-toolbar-actions">
            <IconButton
              icon="refresh"
              label={t("ssh.backup.refreshPoliciesAria")}
              spinning={loadingPolicies}
              onClick={() => void loadPolicies()}
            />
          </div>
        </div>

        {detachedMode !== "migrate" ? renderPolicyTable() : null}

        <SSHBackupRightPane
          hosts={hosts}
          mode={detachedMode}
          policyId={detachedPolicyId}
          onSelectPolicy={(id) => {
            setDetachedPolicyId(id);
            setDetachedMode("snaps");
            void loadPolicies();
          }}
        />
      </div>
    );
  }

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <div className="desktop-toolbar">
        <div className="desktop-toolbar-lead">
          <StatusBadge tone="neutral" label={t("ssh.backup.summaryBadge", { count: policies.length })} />
        </div>
        <div className="desktop-toolbar-actions">
          <IconButton
            icon="refresh"
            label={t("ssh.backup.refreshPoliciesAria")}
            spinning={loadingPolicies}
            onClick={() => void loadPolicies()}
          />
          <ActionButton
            size="sm"
            variant={store.rightDockFocus?.entityType === "ssh-migrate" ? "secondary" : "ghost"}
            onClick={() =>
              store.focusRightDock({
                entityType: "ssh-migrate",
                entityId: "migrate",
                workspace: "hosts",
                forceOpen: true,
              })
            }
          >
            {t("ssh.backup.migrateBtn")}
          </ActionButton>
          <ActionButton size="sm" variant="primary" onClick={openCreatePolicy}>
            {t("ssh.backup.detachedTabCreate")}
          </ActionButton>
          <IconButton
            icon="external"
            label={t("ssh.backup.openWindowAria")}
            onClick={() =>
              void berthApi.openSSHBackupWindow().catch((e) => setLocalError(classifyError(e as Error)))
            }
          />
        </div>
      </div>

      {renderPolicyTable()}
    </div>
  );
}
