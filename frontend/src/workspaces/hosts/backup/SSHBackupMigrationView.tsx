import { useCallback, useEffect, useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type {
  SSHBackupPolicy, SSHHostView, } from "../../../api/types";

import { useNav } from "../../../state/nav";
import { useHosts } from "../../../state/hosts";
import { useActivity } from "../../../state/activity";
import { useFeedback } from "../../../state/feedback";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { DataTable, Toolbar, ToolbarSpacer, type DataTableColumn } from "../../../ui/data";
import { SegmentedPicker } from "../../../ui/form";
import { StatusBadge } from "../../../ui/readouts";
import { EmptyState, FeedbackBanner, SkeletonRows } from "../../../ui/overlays";
import type { AnchoredMenuItem } from "../../../ui/overlays";
import { SSHBackupRightPane } from "./SSHBackupRightPane";
import { BACKUP_CHANGED_EVENT, notifyBackupChanged } from "./backupUtils";
import { useI18n } from "../../../i18n";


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
  const navStore = useNav();
  const hostsStore = useHosts();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const { refreshSSH } = hostsStore;
  const { refreshActivityData } = activityStore;
  useEffect(() => {
    if (!detached) return;
    void refreshSSH();
    void refreshActivityData();
  }, [detached, refreshSSH, refreshActivityData]);

  const hosts = hostsProp ?? hostsStore.sshHosts ?? [];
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
    if (hostsStore.sshHosts === null) void hostsStore.refreshSSH();
    void loadPolicies();
  }, [loadPolicies, hostsStore]);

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
      feedbackStore.showToast(t("ssh.backup.startedBackupToast", { title: run.title }));
      await activityStore.refreshActivityData();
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
        feedbackStore.showToast(t("ssh.backup.deletedPolicyToast", { title: p.title }));
        if (!detached && navStore.rightDockFocus?.entityType === "ssh-backup-snaps" && navStore.rightDockFocus?.entityId === p.id) {
          navStore.clearRightDockFocus();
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
    navStore.focusRightDock({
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
    navStore.focusRightDock({
      entityType: "ssh-backup-create",
      entityId: "new",
      workspace: "hosts",
      forceOpen: true,
    });
  };

  const policyColumns: DataTableColumn<SSHBackupPolicy>[] = [
    {
      key: "title",
      header: t("ssh.backup.colPolicy"),
      width: "minmax(141px,1.1fr)",
      sortValue: (p) => p.title,
      render: (p) => (
        <span className="hs-cell-stack">
          <strong className="hs-ellipsis">{p.title}</strong>
          {p.last_summary ? <span className="hs-ellipsis hs-muted-line" title={p.last_summary}>{p.last_summary}</span> : null}
        </span>
      ),
    },
    {
      key: "topology",
      header: t("ssh.backup.colTopology"),
      width: "minmax(151px,1.2fr)",
      render: (p) => {
        const srcName = hosts.find((h) => h.id === p.source_host_id)?.name ?? p.source_host_id;
        const dstName =
          p.target_kind === "local_vault"
            ? t("ssh.backup.targetLocal")
            : (hosts.find((h) => h.id === p.target_host_id)?.name ?? p.target_host_id);
        return (
          <span className="hs-cell-stack">
            <span className="hs-ellipsis">{srcName} → <strong>{dstName}</strong></span>
            <span className="hs-ellipsis hs-muted-line hs-mono" title={p.target_dir}>{p.target_dir}</span>
          </span>
        );
      },
    },
    {
      key: "schedule",
      header: t("ssh.backup.colScheduleKeep"),
      width: "131px",
      mono: true,
      render: (p) => (
        <span className="hs-cell-cluster">
          <span className="slot-role-pill">{p.schedule}</span>
          <span className="hs-muted-line">{t("ssh.v2.backup.keepShort", { count: p.keep_count })}</span>
        </span>
      ),
    },
    {
      key: "lastStatus",
      header: t("ssh.backup.colLastStatus"),
      width: "81px",
      render: (p) => (
        <StatusBadge
          tone={
            p.last_status === "failed"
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
      ),
    },
  ];

  const policyMenuItems = (rows: SSHBackupPolicy[]): AnchoredMenuItem[] => {
    const p = rows[0];
    if (!p) return [];
    return [
      { label: t("ssh.backup.backupNowBtn"), icon: "play" as const, action: () => void handleRunNow(p) },
      { label: t("ssh.backup.snapsActionBtn"), icon: "storage" as const, shortcut: "Enter", action: () => openPolicySnaps(p) },
      { label: t("ssh.v2.backup.deletePolicyDots", { title: p.title }), icon: "trash" as const, danger: true, dividerBefore: true, action: () => handleDeletePolicy(p) },
    ];
  };

  const selectedPolicyIds = policies
    .filter((p) =>
      detached
        ? detachedMode === "snaps" && detachedPolicyId === p.id
        : navStore.rightDockFocus?.entityType === "ssh-backup-snaps" && navStore.rightDockFocus?.entityId === p.id,
    )
    .map((p) => p.id);

  const renderPolicyTable = () => {
    if (loadingPolicies && policies.length === 0) {
      return <SkeletonRows rows={3} />;
    }
    if (policies.length === 0) {
      return (
        <EmptyState
          summary={t("ssh.backup.policiesEmpty")}
          actionLabel={t("ssh.v2.backup.createFirstShort")}
          onAction={openCreatePolicy}
        />
      );
    }
    return (
      <DataTable
        ariaLabel={t("ssh.v2.backup.policiesTableAria")}
        columns={policyColumns}
        rows={policies}
        getRowId={(p) => p.id}
        selectedIds={selectedPolicyIds}
        selectionMode="single"
        onSelectionChange={(ids) => {
          const target = policies.find((p) => p.id === ids[ids.length - 1]);
          if (target) openPolicySnaps(target);
        }}
        onActivate={(p) => openPolicySnaps(p)}
        rowActions={(p) => (
          <>
            <IconButton icon="play" label={t("ssh.v2.backup.backupNowAria", { title: p.title })} busy={busyKey === `run:${p.id}`} onClick={() => void handleRunNow(p)} />
            <IconButton icon="storage" label={t("ssh.v2.backup.snapsAria", { title: p.title })} onClick={() => openPolicySnaps(p)} />
            <IconButton icon="trash" label={t("ssh.v2.backup.deletePolicyAria", { title: p.title })} busy={busyKey === `del:${p.id}`} onClick={() => handleDeletePolicy(p)} />
          </>
        )}
        contextMenu={policyMenuItems}
      />
    );
  };

  if (detached) {
    return (
      <div className="workspace-stack hs-panel-pad">
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        <Toolbar ariaLabel={t("ssh.v2.backup.detachedToolbarAria")}>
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
          <ToolbarSpacer />
          <IconButton
            icon="refresh"
            label={t("ssh.backup.refreshPoliciesAria")}
            spinning={loadingPolicies}
            onClick={() => void loadPolicies()}
          />
        </Toolbar>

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
      <Toolbar ariaLabel={t("ssh.v2.backup.policiesToolbarAria")}>
        <StatusBadge tone="neutral" label={t("ssh.backup.summaryBadge", { count: policies.length })} />
        <ToolbarSpacer />
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.backup.refreshPoliciesAria")} className="hs-toolbar-item">
          <IconButton
            icon="refresh"
            label={t("ssh.backup.refreshPoliciesAria")}
            spinning={loadingPolicies}
            onClick={() => void loadPolicies()}
          />
        </span>
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.backup.migrateBtn")} className="hs-toolbar-item">
          <ActionButton
            size="sm"
            variant={navStore.rightDockFocus?.entityType === "ssh-migrate" ? "secondary" : "ghost"}
            onClick={() =>
              navStore.focusRightDock({
                entityType: "ssh-migrate",
                entityId: "migrate",
                workspace: "hosts",
                forceOpen: true,
              })
            }
          >
            {t("ssh.backup.migrateBtn")}
          </ActionButton>
        </span>
        <ActionButton size="sm" variant="primary" icon="plus" onClick={openCreatePolicy}>
          {t("ssh.v2.backup.newPolicyShort")}
        </ActionButton>
        <IconButton
          icon="external"
          label={t("ssh.backup.openWindowAria")}
          onClick={() =>
            void berthApi.openSSHBackupWindow().catch((e) => setLocalError(classifyError(e as Error)))
          }
        />
      </Toolbar>

      {renderPolicyTable()}
    </div>
  );
}
