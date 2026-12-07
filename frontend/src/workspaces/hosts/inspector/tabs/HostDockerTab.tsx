import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../../api/client";
import type { SSHComposeStack, SSHExecResult, SSHHostView, SSHStacksOverview } from "../../../../api/types";
import { useActivity } from "../../../../state/activity";
import { useFeedback } from "../../../../state/feedback";
import { CopyPill, StatusBadge } from "../../../../ui/readouts";
import { SearchField, SegmentedPicker } from "../../../../ui/form";
import { DataTable, Toolbar, ToolbarSpacer, type DataTableColumn } from "../../../../ui/data";
import { ActionButton, IconButton } from "../../../../ui/buttons";
import { ConfirmDialog, EmptyState, FeedbackBanner, SkeletonRows } from "../../../../ui/overlays";
import type { AnchoredMenuItem } from "../../../../ui/overlays";
import { useHostActionGuard, useHostOps, useUnitControls } from "../hostDetailShared";
import { HostDockerContainersTable } from "./HostDockerContainersTable";
import { HostDockerCreateStackForm, HostDockerEditStackForm, type EditingComposeStack } from "./HostDockerStackForms";
import { useI18n } from "../../../../i18n";

export function HostDockerTab({ host }: { host: SSHHostView }) {
  const { t } = useI18n();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const { opsSnapshot: ops, opsLoading, refreshOps, error: opsError, setError: setOpsError } = useHostOps(host);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const combinedError = localError ?? opsError;
  const clearError = () => {
    setLocalError(null);
    setOpsError(null);
  };
  const { executeUnitAction, viewUnitLog, unitLogOutput } = useUnitControls(host, refreshOps, setLocalError);
  const { runGuarded, confirmDialog } = useHostActionGuard(host, setLocalError);

  const [subView, setSubView] = useState<"stacks" | "containers">("stacks");
  const [overview, setOverview] = useState<SSHStacksOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [lastOutput, setLastOutput] = useState<{ title: string; result: SSHExecResult } | null>(null);
  const [containerQuery, setContainerQuery] = useState("");
  const [editingStack, setEditingStack] = useState<EditingComposeStack | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [tplId, setTplId] = useState("");
  const [newStackName, setNewStackName] = useState("");
  const [newStackDir, setNewStackDir] = useState("");
  const [newComposeYAML, setNewComposeYAML] = useState("");
  const [newEnvContent, setNewEnvContent] = useState("");
  const [startImmediately, setStartImmediately] = useState(true);
  const [removeTarget, setRemoveTarget] = useState<string | null>(null);

  const onTriggerUnitAction = (
    kind: "systemd" | "docker",
    action: "start" | "stop" | "restart" | "reload",
    target: string,
  ) => {
    runGuarded(`${t("ssh.detail.kindContainer")} ${action} · ${target}`, `docker ${action} ${target}`, () =>
      executeUnitAction(kind, action, target),
    );
  };

  const loadStacks = useCallback(async () => {
    setLoading(true);
    setLocalError(null);
    try {
      const res = await berthApi.listSSHComposeStacks(host.id);
      setOverview(res);
      if (res.stacks.length === 0 && (ops?.containers.length ?? 0) > 0) {
        setSubView("containers");
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoading(false);
    }
  }, [host.id]);

  useEffect(() => {
    void loadStacks();
  }, [loadStacks]);

  const applyTemplate = (nextTplId: string) => {
    setTplId(nextTplId);
    const tpl = overview?.templates.find((item) => item.id === nextTplId);
    if (!tpl) return;
    setNewStackName(tpl.id.replace(/[^a-zA-Z0-9_-]/g, "-"));
    setNewStackDir(tpl.default_dir);
    setNewComposeYAML(tpl.compose_yaml);
    setNewEnvContent(tpl.default_env ?? "");
  };

  const handleStackControl = async (st: SSHComposeStack, action: "up" | "stop" | "restart" | "pull_up" | "down") => {
    setBusyKey(`stack:${st.dir}:${action}`);
    setLocalError(null);
    try {
      const res = await berthApi.controlSSHComposeStack(host.id, st.dir, action, true);
      setLastOutput({ title: `Compose ${action} · ${st.name}`, result: res });
      feedbackStore.showToast(t("ssh.docker.stackActionDone", { name: st.name, action }));
      await Promise.all([loadStacks(), refreshOps()]);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const openStackEditor = async (st: SSHComposeStack) => {
    setBusyKey(`edit:${st.dir}`);
    setLocalError(null);
    try {
      const files = await berthApi.readSSHComposeStackFiles(host.id, st.dir);
      setEditingStack({ ...files, yamlDraft: files.compose_yaml, envDraft: files.env_content });
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const saveStackEditor = async () => {
    if (!editingStack) return;
    setBusyKey("saveStackFiles");
    setLocalError(null);
    try {
      const res = await berthApi.saveSSHComposeStackFiles(
        host.id, editingStack.stack_dir, editingStack.compose_path, editingStack.yamlDraft, editingStack.envDraft, true,
      );
      setLastOutput({ title: t("ssh.docker.editSavedTitle", { dir: editingStack.stack_dir }), result: res });
      setEditingStack(null);
      feedbackStore.showToast(t("ssh.docker.editSavedToast"));
      await loadStacks();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreateStack = async () => {
    setBusyKey("createStack");
    setLocalError(null);
    try {
      const res = await berthApi.createSSHComposeStack(
        host.id, newStackName.trim(), newStackDir.trim(), newComposeYAML, newEnvContent, startImmediately, true,
      );
      setLastOutput({ title: t("ssh.docker.createTitle", { name: newStackName }), result: res });
      setCreateOpen(false);
      feedbackStore.showToast(t("ssh.docker.createToast", { name: newStackName }));
      await Promise.all([loadStacks(), refreshOps()]);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstallDocker = async () => {
    setBusyKey("installDocker");
    setLocalError(null);
    try {
      const run = await berthApi.runRemoteRecipe(
        host.id, "", "curl -fsSL https://get.docker.com | sudo sh && sudo systemctl enable --now docker", {}, true,
      );
      feedbackStore.showToast(t("ssh.docker.installToast", { title: run.title }));
      await activityStore.refreshActivityData();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handlePruneImages = async () => {
    setBusyKey("pruneImages");
    setLocalError(null);
    try {
      const res = await berthApi.pruneSSHDocker(host.id, "images", true);
      setLastOutput({ title: t("ssh.docker.pruneTitle"), result: res });
      feedbackStore.showToast(t("ssh.docker.pruneToast"));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const containers = ops?.containers ?? [];
  const filteredContainers = containerQuery.trim()
    ? containers.filter((c) => {
        const q = containerQuery.trim().toLowerCase();
        return c.name.toLowerCase().includes(q) || c.image.toLowerCase().includes(q) || (c.stack ?? "").toLowerCase().includes(q) || c.ports.toLowerCase().includes(q);
      })
    : containers;

  const stackColumns: DataTableColumn<SSHComposeStack>[] = [
    {
      key: "name",
      header: t("ssh.docker.colStack"),
      width: "minmax(131px,1.1fr)",
      sortValue: (st) => st.name,
      render: (st) => (
        <span className="hs-cell-stack">
          <strong className="hs-ellipsis">{st.name}</strong>
          {st.services.length > 0 ? <span className="hs-ellipsis hs-muted-line" title={st.services.join(", ")}>{st.services.join(", ")}</span> : null}
        </span>
      ),
    },
    {
      key: "source",
      header: t("ssh.docker.colSource"),
      width: "91px",
      render: (st) => (
        <StatusBadge
          tone={st.source === "1panel" || st.source === "bt-panel" ? "info" : "neutral"}
          label={st.source === "1panel" ? t("ssh.docker.source1Panel") : st.source === "bt-panel" ? t("ssh.docker.sourceBt") : t("ssh.docker.sourceNative")}
        />
      ),
    },
    {
      key: "status",
      header: t("ssh.common.colStatus"),
      width: "91px",
      sortValue: (st) => st.running_count,
      render: (st) => (
        <StatusBadge
          tone={st.status === "partial" ? "warn" : "neutral"}
          label={st.total_count > 0 ? t("ssh.docker.statusCount", { running: st.running_count, total: st.total_count }) : st.status === "running" ? t("ssh.docker.statusRunning") : t("ssh.docker.statusStopped")}
        />
      ),
    },
    {
      key: "dir",
      header: t("ssh.common.directory"),
      width: "minmax(141px,1.2fr)",
      render: (st) => (
        <span className="hs-cell-cluster">
          <CopyPill label={st.dir} value={st.dir} />
          {st.has_env ? <span className="slot-role-pill">.env</span> : null}
        </span>
      ),
    },
  ];

  const stackMenuItems = (rows: SSHComposeStack[]): AnchoredMenuItem[] => {
    const st = rows[0];
    if (!st) return [];
    return [
      { label: t("ssh.v2.docker.editStackDots"), icon: "code" as const, shortcut: "Enter", action: () => void openStackEditor(st) },
      { label: t("ssh.v2.docker.startUpD"), icon: "play" as const, dividerBefore: true, action: () => void handleStackControl(st, "up") },
      { label: t("ssh.common.restart"), icon: "refresh" as const, action: () => void handleStackControl(st, "restart") },
      { label: t("ssh.v2.docker.pullRecreate"), action: () => void handleStackControl(st, "pull_up") },
      { label: t("ssh.common.stop"), icon: "stop" as const, danger: true, dividerBefore: true, action: () => void handleStackControl(st, "stop") },
    ];
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={combinedError} onDismiss={clearError} />
      <Toolbar ariaLabel={t("ssh.v2.docker.toolbarAria", { name: host.name })}>
        <SegmentedPicker
          size="sm"
          ariaLabel={t("ssh.docker.viewPickerAria", { name: host.name })}
          value={subView}
          onChange={setSubView}
          options={[
            { value: "stacks", label: t("ssh.v2.docker.tabStacksCount", { count: overview?.stacks.length ?? 0 }) },
            { value: "containers", label: t("ssh.v2.docker.tabContainersCount", { count: containers.length }) },
          ]}
        />
        {subView === "containers" ? (
          <SearchField value={containerQuery} onChange={setContainerQuery} label={t("ssh.docker.searchAria")} placeholder={t("ssh.docker.searchPlaceholder")} />
        ) : null}
        <ToolbarSpacer />
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.docker.pruneBtn")} className="hs-toolbar-item">
          <ActionButton size="sm" variant="ghost" busy={busyKey === "pruneImages"} onClick={() => void handlePruneImages()}>{t("ssh.docker.pruneBtn")}</ActionButton>
        </span>
        <ActionButton size="sm" variant="ghost" icon="refresh" busy={loading || opsLoading} onClick={() => { void loadStacks(); void refreshOps(); }}>
          {t("ssh.common.refresh")}
        </ActionButton>
        <ActionButton
          size="sm"
          variant="primary"
          icon={createOpen ? undefined : "plus"}
          onClick={() => {
            if (!createOpen && overview?.templates.length && !tplId) applyTemplate(overview.templates[0].id);
            setCreateOpen((v) => !v);
          }}
        >
          {createOpen ? t("ssh.docker.collapseCreate") : t("ssh.v2.docker.newStackShort")}
        </ActionButton>
      </Toolbar>

      <HostDockerCreateStackForm
        open={createOpen}
        overview={overview}
        tplId={tplId}
        onApplyTemplate={applyTemplate}
        newStackName={newStackName}
        setNewStackName={setNewStackName}
        newStackDir={newStackDir}
        setNewStackDir={setNewStackDir}
        newComposeYAML={newComposeYAML}
        setNewComposeYAML={setNewComposeYAML}
        newEnvContent={newEnvContent}
        setNewEnvContent={setNewEnvContent}
        startImmediately={startImmediately}
        setStartImmediately={setStartImmediately}
        busyKey={busyKey}
        onCancel={() => setCreateOpen(false)}
        onCreate={() => void handleCreateStack()}
      />

      <HostDockerEditStackForm
        editingStack={editingStack}
        setEditingStack={setEditingStack}
        busyKey={busyKey}
        onClose={() => setEditingStack(null)}
        onSave={() => void saveStackEditor()}
      />

      {subView === "stacks" ? (
        loading && !overview ? (
          <SkeletonRows rows={3} />
        ) : overview && !overview.docker_installed ? (
          <EmptyState summary={t("ssh.docker.notInstalledSummary")} actionLabel={t("ssh.docker.installBtn")} onAction={() => void handleInstallDocker()} />
        ) : !overview || overview.stacks.length === 0 ? (
          <EmptyState summary={t("ssh.docker.stacksEmpty")} actionLabel={t("ssh.docker.stacksEmptyAction")} onAction={() => setCreateOpen(true)} />
        ) : (
          <DataTable
            ariaLabel={t("ssh.v2.docker.stacksTableAria", { name: host.name })}
            columns={stackColumns}
            rows={overview.stacks}
            getRowId={(st) => st.dir}
            onActivate={(st) => void openStackEditor(st)}
            rowActions={(st) => (
              <>
                {st.status === "running" ? (
                  <IconButton icon="stop" label={t("ssh.v2.stopTargetAria", { target: st.name })} busy={busyKey === `stack:${st.dir}:stop`} onClick={() => void handleStackControl(st, "stop")} />
                ) : (
                  <IconButton icon="play" label={t("ssh.v2.startTargetAria", { target: st.name })} busy={busyKey === `stack:${st.dir}:up`} onClick={() => void handleStackControl(st, "up")} />
                )}
                <IconButton icon="refresh" label={t("ssh.v2.restartTargetAria", { target: st.name })} busy={busyKey === `stack:${st.dir}:restart`} onClick={() => void handleStackControl(st, "restart")} />
                <ActionButton size="sm" variant="secondary" busy={busyKey === `edit:${st.dir}`} onClick={() => void openStackEditor(st)}>{t("ssh.docker.editConfigBtn")}</ActionButton>
              </>
            )}
            contextMenu={stackMenuItems}
            rowTone={(st) => (st.status === "running" || st.status === "partial" ? undefined : "off")}
          />
        )
      ) : opsLoading && !ops ? (
        <SkeletonRows rows={3} />
      ) : filteredContainers.length === 0 ? (
        <EmptyState summary={containerQuery ? t("ssh.docker.containersNoMatch", { query: containerQuery }) : t("ssh.docker.containersEmpty")} actionLabel={t("ssh.docker.refreshContainers")} onAction={() => void refreshOps()} />
      ) : (
        <HostDockerContainersTable host={host} containers={filteredContainers} onTriggerUnitAction={onTriggerUnitAction} onViewUnitLog={(k, trg) => void viewUnitLog(k, trg)} onRemove={setRemoveTarget} />
      )}

      {lastOutput ? (
        <div className="sunken-groove hs-panel-pad">
          <div className="workspace-stack">
            <div className="toolbar-row">
              <strong>{lastOutput.title}</strong>
              <StatusBadge tone={lastOutput.result.exit_code === 0 ? "ok" : "danger"} label={t("ssh.common.exitCode", { code: lastOutput.result.exit_code })} />
              <span className="toolbar-spacer" />
              <ActionButton size="sm" variant="ghost" onClick={() => setLastOutput(null)}>{t("ssh.common.collapse")}</ActionButton>
            </div>
            <pre className="log-terminal">{lastOutput.result.output || t("ssh.common.noOutput")}</pre>
          </div>
        </div>
      ) : null}

      {unitLogOutput}
      {confirmDialog}

      <ConfirmDialog
        open={Boolean(removeTarget)}
        danger
        title={t("ssh.docker.rmTitle")}
        items={removeTarget ? [`${host.name} · docker rm ${removeTarget}`] : []}
        consequence={t("ssh.docker.rmConsequence")}
        confirmLabel={t("ssh.common.confirmRemove")}
        busy={busyKey === `rm:${removeTarget}`}
        onCancel={() => setRemoveTarget(null)}
        onConfirm={() => {
          const target = removeTarget;
          if (!target) return;
          setBusyKey(`rm:${target}`);
          void berthApi
            .controlSSHHostUnit(host.id, "docker", "rm", target, true)
            .then(() => {
              setRemoveTarget(null);
              feedbackStore.showToast(t("ssh.docker.rmToast", { target }));
              void refreshOps();
            })
            .catch((err) => setLocalError(classifyError(err as Error)))
            .finally(() => setBusyKey(null));
        }}
      />
    </div>
  );
}
