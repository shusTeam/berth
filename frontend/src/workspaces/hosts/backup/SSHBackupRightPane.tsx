import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { SSHBackupPolicy, SSHBackupSnapshot, SSHHostView, SSHMigrationCandidate, SSHMigrationSpec } from "../../../api/types";
import { useNav } from "../../../state/nav";
import { useHosts } from "../../../state/hosts";
import { useActivity } from "../../../state/activity";
import { useFeedback } from "../../../state/feedback";
import { Select } from "../../../ui/form";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { Toolbar, ToolbarSpacer } from "../../../ui/data";
import { InspectorSection } from "../../../ui/inspector";
import { ConfirmDialog, EmptyState, FeedbackBanner, SkeletonRows } from "../../../ui/overlays";
import { formatRemoteBytes } from "../shared/sshFormatting";
import { MigrationPanel } from "./MigrationPanel";
import { BackupPolicyForm } from "./BackupPolicyForm";
import { BackupSnapshotTable } from "./BackupSnapshotTable";
import { BACKUP_CHANGED_EVENT, notifyBackupChanged } from "./backupUtils";
import { useI18n } from "../../../i18n";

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
  const navStore = useNav();
  const hostsStore = useHosts();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const hosts = hostsProp ?? hostsStore.sshHosts ?? [];

  const [policies, setPolicies] = useState<SSHBackupPolicy[]>([]);
  const [loadingPolicies, setLoadingPolicies] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  // Create Backup Policy state
  const [title, setTitle] = useState("");
  const [sourceHostId, setSourceHostId] = useState(() => navStore.activeSSHHostId || hosts[0]?.id || "");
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
  const [migSourceId, setMigSourceId] = useState(() => navStore.activeSSHHostId || hosts[0]?.id || "");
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
    if (hostsStore.sshHosts === null) void hostsStore.refreshSSH();
    if (mode === "snaps") {
      void loadPolicies();
    }
  }, [loadPolicies, mode, hostsStore]);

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
          title: title.trim() || t("ssh.backup.defaultPolicyTitle", { name: hosts.find((h) => h.id === sourceHostId)?.name ?? sourceHostId }),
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
      feedbackStore.showToast(t("ssh.backup.savedPolicyToast", { title: saved.title }));
      notifyBackupChanged();
      if (onSelectPolicy) {
        onSelectPolicy(saved.id);
      } else {
        navStore.focusRightDock({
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
      feedbackStore.showToast(t("ssh.backup.startedBackupToast", { title: run.title }));
      notifyBackupChanged();
      await activityStore.refreshActivityData();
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
      feedbackStore.showToast(t("ssh.backup.startedMigrationToast", { title: run.title }));
      await activityStore.refreshActivityData();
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
        <BackupPolicyForm
          hostOptions={hostOptions}
          sourceHostId={sourceHostId}
          setSourceHostId={setSourceHostId}
          targetKind={targetKind}
          setTargetKind={setTargetKind}
          targetHostId={targetHostId}
          setTargetHostId={setTargetHostId}
          targetDir={targetDir}
          setTargetDir={setTargetDir}
          schedule={schedule}
          setSchedule={setSchedule}
          keepCount={keepCount}
          setKeepCount={setKeepCount}
          title={title}
          setTitle={setTitle}
          extraPathsText={extraPathsText}
          setExtraPathsText={setExtraPathsText}
          dumpDatabases={dumpDatabases}
          setDumpDatabases={setDumpDatabases}
          busy={busyKey === "savePolicy"}
          showCancel={!onSelectPolicy}
          onSave={() => void handleSavePolicy()}
        />
      ) : null}

        <MigrationPanel
          hostOptions={hostOptions}
          migSourceId={migSourceId}
          setMigSourceId={(value) => {
            setMigSourceId(value);
            setMigCandidate(null);
          }}
          migTargetId={migTargetId}
          setMigTargetId={setMigTargetId}
          migCandidate={migCandidate}
          activeMigCandidate={activeMigCandidate}
          selectedSiteDomains={selectedSiteDomains}
          setSelectedSiteDomains={setSelectedSiteDomains}
          selectedStackDirs={selectedStackDirs}
          setSelectedStackDirs={setSelectedStackDirs}
          migDumpDB={migDumpDB}
          setMigDumpDB={setMigDumpDB}
          migRewriteGateway={migRewriteGateway}
          setMigRewriteGateway={setMigRewriteGateway}
          migVerifySmoke={migVerifySmoke}
          setMigVerifySmoke={setMigVerifySmoke}
          inspectBusy={busyKey === "inspectMig"}
          runBusy={busyKey === "runMig"}
          onInspect={() => void handleInspectMigration()}
          onStart={() => void handleStartMigration()}
        />

      {mode === "snaps" ? (
        <>
          {loadingPolicies && policies.length === 0 ? (
            <SkeletonRows rows={3} />
          ) : !activePolicy ? (
            <EmptyState
              summary={t("ssh.backup.snapsEmptyPolicy")}
              actionLabel={t("ssh.backup.newPolicyBtn")}
              onAction={() =>
                navStore.focusRightDock({
                  entityType: "ssh-backup-create",
                  entityId: "new",
                  workspace: "hosts",
                  forceOpen: true,
                })
              }
            />
          ) : (
            <>
              <Toolbar ariaLabel={t("ssh.v2.backup.snapsToolbarAria")}>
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
                        navStore.focusRightDock({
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
                <ToolbarSpacer />
                <IconButton icon="refresh" label={t("ssh.backup.refreshSnapsAria")} spinning={loadingSnaps} onClick={() => void loadSnapshots(activePolicy.id)} />
                <ActionButton size="sm" variant="primary" busy={busyKey === `run:${activePolicy.id}`} onClick={() => void handleRunNow(activePolicy)}>{t("ssh.backup.backupNowBtn")}</ActionButton>
              </Toolbar>
              <InspectorSection
                title={t("ssh.backup.snapsTitle", { title: activePolicy.title })}
                meta={t("ssh.backup.snapsMeta", { count: snaps.length })}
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
                  <BackupSnapshotTable
                    snaps={snaps}
                    onRestore={(snap) => setRestoreConfirm({ policy: activePolicy, snap, targetHostId: activePolicy.source_host_id })}
                  />
                )}
              </InspectorSection>
            </>
          )}

          <ConfirmDialog
            open={Boolean(restoreConfirm)}
            danger
            title={t("ssh.backup.restoreDialogTitle")}
            items={
              restoreConfirm
                ? [t("ssh.backup.restoreDialogItem", { id: restoreConfirm.snap.id, size: formatRemoteBytes(restoreConfirm.snap.total_bytes) })]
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
                  feedbackStore.showToast(t("ssh.backup.restoringToast", { title: run.title }));
                  void actionApi.show(run.run_id);
                  return activityStore.refreshActivityData();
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

