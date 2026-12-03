import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type {
  SSHComposeStack,
  SSHComposeStackFiles,
  SSHExecResult,
  SSHHostOpsSnapshot,
  SSHHostView,
  SSHStacksOverview,
} from "../../api/types";
import { useI18n } from "../../i18n";
import { useBerthStore } from "../../state/BerthStore";
import { CopyPill } from "../../ui/CopyPill";
import { Checkbox, InlineCollapse, SearchField, Select, TextAreaField, TextField } from "../../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  SegmentedPicker,
  SkeletonRows,
  StatusBadge,
  SurfacePanel,
} from "../../ui/primitives";

export interface HostDockerStacksTabProps {
  host: SSHHostView;
  ops?: SSHHostOpsSnapshot;
  opsLoading: boolean;
  onRefreshOps: () => void;
  onTriggerUnitAction: (
    kind: "systemd" | "docker",
    action: "start" | "stop" | "restart" | "reload",
    target: string,
  ) => void;
  onViewUnitLog: (kind: "systemd" | "docker", target: string) => void;
}

export function HostDockerStacksTab({
  host,
  ops,
  opsLoading,
  onRefreshOps,
  onTriggerUnitAction,
  onViewUnitLog,
}: HostDockerStacksTabProps) {
  const { t } = useI18n();
  const store = useBerthStore();
  const [subView, setSubView] = useState<"stacks" | "containers">("stacks");
  const [overview, setOverview] = useState<SSHStacksOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [lastOutput, setLastOutput] = useState<{ title: string; result: SSHExecResult } | null>(null);
  const [containerQuery, setContainerQuery] = useState("");

  // Inline Compose editor state
  const [editingStack, setEditingStack] = useState<(SSHComposeStackFiles & { yamlDraft: string; envDraft: string }) | null>(null);

  // Create stack from template state
  const [createOpen, setCreateOpen] = useState(false);
  const [tplId, setTplId] = useState("");
  const [newStackName, setNewStackName] = useState("");
  const [newStackDir, setNewStackDir] = useState("");
  const [newComposeYAML, setNewComposeYAML] = useState("");
  const [newEnvContent, setNewEnvContent] = useState("");
  const [startImmediately, setStartImmediately] = useState(true);

  const [removeTarget, setRemoveTarget] = useState<string | null>(null);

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
    const tpl = overview?.templates.find((tplItem) => tplItem.id === nextTplId);
    if (!tpl) return;
    const baseName = tpl.id.replace(/[^a-zA-Z0-9_-]/g, "-");
    setNewStackName(baseName);
    setNewStackDir(tpl.default_dir);
    setNewComposeYAML(tpl.compose_yaml);
    setNewEnvContent(tpl.default_env ?? "");
  };

  const handleStackControl = async (st: SSHComposeStack, action: "up" | "stop" | "restart" | "pull_up" | "down") => {
    const key = `stack:${st.dir}:${action}`;
    setBusyKey(key);
    setLocalError(null);
    try {
      const res = await berthApi.controlSSHComposeStack(host.id, st.dir, action, true);
      setLastOutput({ title: `Compose ${action} · ${st.name}`, result: res });
      store.showToast(t("ssh.docker.stackActionDone", { name: st.name, action }));
      await Promise.all([loadStacks(), Promise.resolve(onRefreshOps())]);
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
      setEditingStack({
        ...files,
        yamlDraft: files.compose_yaml,
        envDraft: files.env_content,
      });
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
        host.id,
        editingStack.stack_dir,
        editingStack.compose_path,
        editingStack.yamlDraft,
        editingStack.envDraft,
        true,
      );
      setLastOutput({ title: t("ssh.docker.editSavedTitle", { dir: editingStack.stack_dir }), result: res });
      setEditingStack(null);
      store.showToast(t("ssh.docker.editSavedToast"));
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
        host.id,
        newStackName.trim(),
        newStackDir.trim(),
        newComposeYAML,
        newEnvContent,
        startImmediately,
        true,
      );
      setLastOutput({ title: t("ssh.docker.createTitle", { name: newStackName }), result: res });
      setCreateOpen(false);
      store.showToast(t("ssh.docker.createToast", { name: newStackName }));
      await Promise.all([loadStacks(), Promise.resolve(onRefreshOps())]);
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
        host.id,
        "",
        "curl -fsSL https://get.docker.com | sudo sh && sudo systemctl enable --now docker",
        {},
        true,
      );
      store.showToast(t("ssh.docker.installToast", { title: run.title }));
      await store.refreshActivityData();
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
      store.showToast(t("ssh.docker.pruneToast"));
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
        return (
          c.name.toLowerCase().includes(q) ||
          c.image.toLowerCase().includes(q) ||
          (c.stack_name ?? "").toLowerCase().includes(q) ||
          c.ports.toLowerCase().includes(q)
        );
      })
    : containers;

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <div className="toolbar-row">
        <SegmentedPicker
          size="sm"
          ariaLabel={t("ssh.docker.viewPickerAria", { name: host.name })}
          value={subView}
          onChange={setSubView}
          options={[
            { value: "stacks", label: t("ssh.docker.tabStacks", { count: overview?.stacks.length ?? 0 }) },
            { value: "containers", label: t("ssh.docker.tabContainers", { count: containers.length }) },
          ]}
        />
        <span className="toolbar-spacer" />
        {subView === "containers" ? (
          <SearchField
            value={containerQuery}
            onChange={setContainerQuery}
            label={t("ssh.docker.searchAria")}
            placeholder={t("ssh.docker.searchPlaceholder")}
          />
        ) : null}
        <ActionButton size="sm" variant="ghost" busy={busyKey === "pruneImages"} onClick={() => void handlePruneImages()}>
          {t("ssh.docker.pruneBtn")}
        </ActionButton>
        <ActionButton
          size="sm"
          variant="ghost"
          busy={loading || opsLoading}
          onClick={() => {
            void loadStacks();
            onRefreshOps();
          }}
        >
          {t("ssh.common.refresh")}
        </ActionButton>
        <ActionButton
          size="sm"
          variant="primary"
          onClick={() => {
            if (!createOpen && overview?.templates.length && !tplId) {
              applyTemplate(overview.templates[0].id);
            }
            setCreateOpen((v) => !v);
          }}
        >
          {createOpen ? t("ssh.docker.collapseCreate") : t("ssh.docker.newStackBtn")}
        </ActionButton>
      </div>

      <InlineCollapse open={createOpen}>
        <SurfacePanel title={t("ssh.docker.newStackPanelTitle")}>
          <div className="workspace-stack">
            <div className="host-form-grid">
              {(overview?.templates.length ?? 0) > 0 ? (
                <div className="host-form-field">
                  <span className="host-form-label">{t("ssh.docker.presetTplLabel")}</span>
                  <Select
                    label={t("ssh.docker.selectTplAria")}
                    value={tplId}
                    onChange={applyTemplate}
                    options={[
                      { value: "", label: t("ssh.docker.blankTpl") },
                      ...(overview?.templates ?? []).map((tplItem) => ({ value: tplItem.id, label: `${tplItem.title}` })),
                    ]}
                  />
                </div>
              ) : null}
              <label className="host-form-field">
                <span className="host-form-label">{t("ssh.docker.stackNameLabel")}</span>
                <TextField
                  aria-label={t("ssh.docker.stackNameAria")}
                  placeholder={t("ssh.docker.stackNamePlaceholder")}
                  value={newStackName}
                  onChange={(e) => {
                    const v = e.target.value;
                    setNewStackName(v);
                    if (!newStackDir || newStackDir.startsWith("/opt/stacks/")) {
                      setNewStackDir(v.trim() ? `/opt/stacks/${v.trim()}` : "");
                    }
                  }}
                />
              </label>
              <label className="host-form-field host-form-span">
                <span className="host-form-label">{t("ssh.docker.stackDirLabel")}</span>
                <TextField
                  className="tabular-nums"
                  aria-label={t("ssh.docker.stackDirLabel")}
                  placeholder="/opt/stacks/app"
                  value={newStackDir}
                  onChange={(e) => setNewStackDir(e.target.value)}
                />
              </label>
              <label className="host-form-field host-form-span">
                <span className="host-form-label">docker-compose.yml</span>
                <TextAreaField
                  rows={8}
                  className="project-config-editor tabular-nums"
                  aria-label={t("ssh.docker.stackYamlAria")}
                  value={newComposeYAML}
                  onChange={(e) => setNewComposeYAML(e.target.value)}
                  spellCheck={false}
                />
              </label>
              <label className="host-form-field host-form-span">
                <span className="host-form-label">{t("ssh.docker.envFileLabel")}</span>
                <TextAreaField
                  rows={3}
                  className="project-config-editor tabular-nums"
                  aria-label={t("ssh.docker.envFileAria")}
                  placeholder="KEY=VALUE"
                  value={newEnvContent}
                  onChange={(e) => setNewEnvContent(e.target.value)}
                  spellCheck={false}
                />
              </label>
            </div>
            <div className="host-form-footer">
              <Checkbox
                checked={startImmediately}
                onChange={setStartImmediately}
                label={t("ssh.docker.startAfterSave")}
              />
              <span className="toolbar-spacer" />
              <ActionButton size="sm" variant="ghost" onClick={() => setCreateOpen(false)}>
                {t("ssh.common.cancel")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "createStack"}
                disabled={!newStackName.trim() || !newComposeYAML.trim()}
                onClick={() => void handleCreateStack()}
              >
                {t("ssh.docker.validateCreateBtn")}
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      </InlineCollapse>

      <InlineCollapse open={Boolean(editingStack)}>
        {editingStack ? (
          <SurfacePanel
            title={t("ssh.docker.editPanelTitle", { dir: editingStack.stack_dir })}
            meta={t("ssh.docker.editPanelMeta")}
            actions={
              <>
                <ActionButton size="sm" variant="ghost" onClick={() => setEditingStack(null)}>
                  {t("ssh.common.close")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "saveStackFiles"}
                  onClick={() => void saveStackEditor()}
                >
                  {t("ssh.docker.validateSaveBtn")}
                </ActionButton>
              </>
            }
          >
            <div className="workspace-stack">
              <label className="host-form-field">
                <span className="host-form-label">{editingStack.compose_path}</span>
                <TextAreaField
                  rows={10}
                  className="project-config-editor tabular-nums"
                  aria-label={t("ssh.docker.editYamlAria")}
                  value={editingStack.yamlDraft}
                  onChange={(e) => setEditingStack((cur) => (cur ? { ...cur, yamlDraft: e.target.value } : null))}
                  spellCheck={false}
                />
              </label>
              <label className="host-form-field">
                <span className="host-form-label">{t("ssh.docker.envPathMode", { path: editingStack.env_path })}</span>
                <TextAreaField
                  rows={4}
                  className="project-config-editor tabular-nums"
                  aria-label={t("ssh.docker.editEnvAria")}
                  value={editingStack.envDraft}
                  onChange={(e) => setEditingStack((cur) => (cur ? { ...cur, envDraft: e.target.value } : null))}
                  spellCheck={false}
                />
              </label>
            </div>
          </SurfacePanel>
        ) : null}
      </InlineCollapse>

      {subView === "stacks" ? (
        loading && !overview ? (
          <SkeletonRows rows={3} />
        ) : overview && !overview.docker_installed ? (
          <EmptyState
            summary={t("ssh.docker.notInstalledSummary")}
            actionLabel={t("ssh.docker.installBtn")}
            onAction={() => void handleInstallDocker()}
          />
        ) : !overview || overview.stacks.length === 0 ? (
          <EmptyState
            summary={t("ssh.docker.stacksEmpty")}
            actionLabel={t("ssh.docker.stacksEmptyAction")}
            onAction={() => setCreateOpen(true)}
          />
        ) : (
          <div className="surface-card">
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>{t("ssh.docker.colStack")}</th>
                    <th className="col-center">{t("ssh.docker.colSource")}</th>
                    <th className="col-center">{t("ssh.common.colStatus")}</th>
                    <th>{t("ssh.docker.colDirPorts")}</th>
                    <th className="col-actions">{t("ssh.common.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.stacks.map((st) => (
                    <tr key={st.dir}>
                      <td>
                        <strong>{st.name}</strong>
                        {st.services.length > 0 ? (
                          <div className="collection-note">{st.services.join(", ")}</div>
                        ) : null}
                      </td>
                      <td className="col-center">
                        <StatusBadge
                          tone={st.source === "1panel" || st.source === "bt-panel" ? "info" : "neutral"}
                          label={
                            st.source === "1panel"
                              ? t("ssh.docker.source1Panel")
                              : st.source === "bt-panel"
                                ? t("ssh.docker.sourceBt")
                                : t("ssh.docker.sourceNative")
                          }
                        />
                      </td>
                      <td className="col-center">
                        <StatusBadge
                          tone={st.status === "running" ? "ok" : st.status === "partial" ? "warn" : "neutral"}
                          label={
                            st.total_count > 0
                              ? t("ssh.docker.statusCount", { running: st.running_count, total: st.total_count })
                              : st.status === "running"
                                ? t("ssh.docker.statusRunning")
                                : t("ssh.docker.statusStopped")
                          }
                        />
                      </td>
                      <td>
                        <div className="toolbar-row">
                          <CopyPill label={st.dir} value={st.dir} />
                          {st.has_env ? <span className="slot-role-pill">.env</span> : null}
                        </div>
                      </td>
                      <td className="col-actions">
                        <span className="table-row-actions">
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `stack:${st.dir}:up`}
                            onClick={() => void handleStackControl(st, "up")}
                          >
                            {t("ssh.common.start")}
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `stack:${st.dir}:restart`}
                            onClick={() => void handleStackControl(st, "restart")}
                          >
                            {t("ssh.common.restart")}
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `stack:${st.dir}:pull_up`}
                            onClick={() => void handleStackControl(st, "pull_up")}
                          >
                            {t("ssh.docker.pullUp")}
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `stack:${st.dir}:stop`}
                            onClick={() => void handleStackControl(st, "stop")}
                          >
                            {t("ssh.common.stop")}
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="secondary"
                            busy={busyKey === `edit:${st.dir}`}
                            onClick={() => void openStackEditor(st)}
                          >
                            {t("ssh.docker.editConfigBtn")}
                          </ActionButton>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : opsLoading && !ops ? (
        <SkeletonRows rows={3} />
      ) : filteredContainers.length === 0 ? (
        <EmptyState
          summary={
            containerQuery
              ? t("ssh.docker.containersNoMatch", { query: containerQuery })
              : t("ssh.docker.containersEmpty")
          }
          actionLabel={t("ssh.docker.refreshContainers")}
          onAction={onRefreshOps}
        />
      ) : (
        <div className="surface-card">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t("ssh.docker.colContainer")}</th>
                  <th>{t("ssh.docker.colImageStack")}</th>
                  <th className="col-center">{t("ssh.common.colStatus")}</th>
                  <th className="col-num">{t("ssh.docker.colCpuMem")}</th>
                  <th>{t("ssh.docker.colPorts")}</th>
                  <th className="col-actions">{t("ssh.common.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {filteredContainers.map((c) => {
                  const target = c.name || c.id;
                  return (
                    <tr key={c.id || c.name}>
                      <td>
                        <strong>{target}</strong>
                      </td>
                      <td>
                        <div className="collection-note">{c.image || "—"}</div>
                        {c.stack_name ? <span className="slot-role-pill">{c.stack_name}</span> : null}
                      </td>
                      <td className="col-center">
                        <StatusBadge
                          tone={c.state === "running" ? "ok" : c.state === "exited" ? "danger" : "neutral"}
                          label={c.state || "unknown"}
                        />
                      </td>
                      <td className="col-num tabular-nums">
                        <div>{c.cpu_pct || "—"}</div>
                        <div className="collection-note">{c.mem_usage || ""}</div>
                      </td>
                      <td>
                        <span className="collection-note tabular-nums">{c.ports || "—"}</span>
                      </td>
                      <td className="col-actions">
                        <span className="table-row-actions">
                          {c.state === "running" ? (
                            <ActionButton
                              size="sm"
                              variant="secondary"
                              onClick={() => store.openContainerWorkbench(host.id, target)}
                            >
                              {t("ssh.docker.execShell")}
                            </ActionButton>
                          ) : (
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => onTriggerUnitAction("docker", "start", target)}
                            >
                              {t("ssh.common.start")}
                            </ActionButton>
                          )}
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => onTriggerUnitAction("docker", "restart", target)}
                          >
                            {t("ssh.common.restart")}
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => onTriggerUnitAction("docker", "stop", target)}
                          >
                            {t("ssh.common.stop")}
                          </ActionButton>
                          <ActionButton size="sm" variant="ghost" onClick={() => onViewUnitLog("docker", target)}>
                            {t("ssh.docker.logs")}
                          </ActionButton>
                          {c.state !== "running" ? (
                            <ActionButton size="sm" variant="ghost" onClick={() => setRemoveTarget(target)}>
                              {t("ssh.common.remove")}
                            </ActionButton>
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {lastOutput ? (
        <div className="sunken-groove" style={{ padding: "var(--space-3) var(--space-4)" }}>
          <div className="workspace-stack">
            <div className="toolbar-row">
              <strong>{lastOutput.title}</strong>
              <StatusBadge
                tone={lastOutput.result.exit_code === 0 ? "ok" : "danger"}
                label={t("ssh.common.exitCode", { code: lastOutput.result.exit_code })}
              />
              <span className="toolbar-spacer" />
              <ActionButton size="sm" variant="ghost" onClick={() => setLastOutput(null)}>
                {t("ssh.common.collapse")}
              </ActionButton>
            </div>
            <pre className="log-terminal">{lastOutput.result.output || t("ssh.common.noOutput")}</pre>
          </div>
        </div>
      ) : null}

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
              store.showToast(t("ssh.docker.rmToast", { target }));
              onRefreshOps();
            })
            .catch((err) => setLocalError(classifyError(err as Error)))
            .finally(() => setBusyKey(null));
        }}
      />
    </div>
  );
}
