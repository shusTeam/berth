import { useEffect, useState } from "react";
import { actionApi, berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../api/client";
import type { ActionPreview, ActionRequest, ActionRun, ProjectBackup, ProjectExtensionKind, ProjectExtensions, Worktree } from "../api/actions";
import { t, useI18n } from "../i18n";
import { Disclosure, Select, TextField, TextAreaField } from "../ui/controls";
import { ActionButton, ConfirmDialog, EmptyState, FeedbackBanner, PathChip, SkeletonPanel, StatusBadge } from "../ui/primitives";
import { useBerthStore } from "../state/BerthStore";

function getExtensionLabels(): Record<ProjectExtensionKind, string> {
  return {
    action: t("projects.actions.extAction"),
    attribution: t("projects.actions.extAttribution"),
    backups: t("projects.actions.extBackups"),
  };
}

export function ProjectActions({
  project,
  path,
  registered: _registered,
  flat = false,
  agents,
}: {
  project: string;
  path: string;
  registered?: boolean;
  flat?: boolean;
  agents: { id: string; label: string }[];
}) {
  const { t: tr, locale } = useI18n();
  const store = useBerthStore();
  const [data, setData] = useState<ProjectExtensions>();
  const [loadingExt, setLoadingExt] = useState(true);
  const [trees, setTrees] = useState<Worktree[]>([]);
  const [tree, setTree] = useState("");
  const [backups, setBackups] = useState<ProjectBackup[]>([]);
  const [runs, setRuns] = useState<ActionRun[]>([]);
  const [paramValues, setParamValues] = useState<Record<string, Record<string, string>>>({});
  const [previews, setPreviews] = useState<Record<string, ActionPreview>>({});
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmActionId, setConfirmActionId] = useState<string | null>(null);
  const [kind, setKind] = useState<ProjectExtensionKind>("action");
  const [editID, setEditID] = useState("");
  const [toml, setToml] = useState("");
  const [matches, setMatches] = useState<{ matches: string[]; conflicts: string[] }>();
  const [open, setOpen] = useState(flat);
  const [agent, setAgent] = useState("");
  const [treePath, setTreePath] = useState("");
  const [treeRef, setTreeRef] = useState("");
  const [treeChange, setTreeChange] = useState<{ mode: "create" | "archive"; targetTree?: Worktree } | undefined>();
  const fail = (reason: unknown) => setError(classifyError(reason instanceof Error ? reason : String(reason)));

  useEffect(() => {
    if (!open && !flat) return;
    let active = true;
    setLoadingExt(true);
    void actionApi
      .extensions(project)
      .then((value) => { if (active) setData(value); })
      .catch((reason) => { if (active) fail(reason); })
      .finally(() => { if (active) setLoadingExt(false); });
    void actionApi.trees(project).then((value) => { if (active) setTrees(value ?? []); }).catch(() => { if (active) setTrees([]); });
    void actionApi.runs(project).then((value) => { if (active) setRuns((current) => mergeRuns(current, value)); }).catch((reason) => { if (active) fail(reason); });
    const off = onDesktopEvent<ActionRun>("job:changed", (run) => {
      if (run.project_id === project) setRuns((rows) => mergeRuns([run], rows));
    });
    return () => { active = false; off(); };
  }, [open, flat, project]);

  useEffect(() => {
    if (!open && !flat) return;
    let active = true;
    void actionApi.backups(project, tree).then((value) => { if (active) setBackups(value); }).catch((reason) => { if (active) fail(reason); });
    return () => { active = false; };
  }, [open, flat, project, tree]);

  const actions = Object.entries(data?.actions ?? {}).sort(([, a], [, b]) =>
    a.title.localeCompare(b.title, locale === "en-US" ? "en" : "zh"),
  );

  const resolvedParams = (actionId: string): Record<string, string> => {
    const def = data?.actions[actionId];
    const current = paramValues[actionId] ?? {};
    const out: Record<string, string> = {};
    for (const [name, param] of Object.entries(def?.parameters ?? {})) {
      out[name] = current[name] ?? param.default ?? param.choices[0] ?? "";
    }
    return out;
  };

  const buildRequest = (actionId: string): ActionRequest => ({
    project_id: project,
    worktree_id: tree || undefined,
    action_id: actionId,
    parameters: resolvedParams(actionId),
  });

  const perform = async (operation: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await operation();
    } catch (reason) {
      fail(reason);
    } finally {
      setBusy(false);
    }
  };

  const confirmAction = confirmActionId ? data?.actions[confirmActionId] : undefined;

  const body = (
    <div className="project-action-content">
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />

      {loadingExt && !data ? (
        <SkeletonPanel variant="table" rows={3} />
      ) : actions.length > 0 ? (
        <div className="surface-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>{tr("projects.actions.colAction")}</th>
                <th className="col-center">{tr("projects.actions.colCategory")}</th>
                <th>{tr("projects.actions.colParams")}</th>
                <th className="col-actions">{tr("projects.common.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {actions.map(([actionId, def]) => {
                const params = Object.entries(def.parameters ?? {});
                const currentValues = resolvedParams(actionId);
                const preview = previews[actionId];
                return (
                  <tr key={actionId}>
                    <td title={def.source.file}>
                      <strong>{def.title}</strong>{" "}
                      <span className="collection-note">{actionId}</span>
                    </td>
                    <td className="col-center">
                      <span className="slot-role-pill">{def.category}</span>
                    </td>
                    <td>
                      {params.length > 0 ? (
                        <div className="toolbar-row">
                          {params.map(([name, parameter]) =>
                            parameter.choices.length > 0 ? (
                              <Select
                                key={name}
                                label={name}
                                value={currentValues[name] ?? ""}
                                onChange={(choice) => {
                                  setParamValues((prev) => ({
                                    ...prev,
                                    [actionId]: { ...(prev[actionId] ?? {}), [name]: choice },
                                  }));
                                  setPreviews((prev) => {
                                    const copy = { ...prev };
                                    delete copy[actionId];
                                    return copy;
                                  });
                                }}
                                options={parameter.choices.map((choice) => ({ value: choice, label: choice }))}
                              />
                            ) : (
                              <TextField
                                key={name}
                                type="text"
                                aria-label={name}
                                placeholder={name}
                                value={currentValues[name] ?? ""}
                                onChange={(e) => {
                                  const nextVal = e.target.value;
                                  setParamValues((prev) => ({
                                    ...prev,
                                    [actionId]: { ...(prev[actionId] ?? {}), [name]: nextVal },
                                  }));
                                }}
                              />
                            ),
                          )}
                        </div>
                      ) : (
                        <span className="collection-note">—</span>
                      )}
                    </td>
                    <td className="col-actions">
                      {def.preview_args?.length ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void perform(async () => {
                              const prev = await actionApi.preview(buildRequest(actionId));
                              setPreviews((cur) => ({ ...cur, [actionId]: prev }));
                            })
                          }
                        >
                          {tr("projects.actions.previewBtn")}
                        </ActionButton>
                      ) : null}
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        disabled={busy || (def.category === "release" && !preview)}
                        onClick={() => setConfirmActionId(actionId)}
                      >
                        {tr("projects.actions.runBtn")}
                      </ActionButton>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState summary={tr("projects.actions.emptyActions")} />
      )}

      {Object.entries(previews).map(([actionId, preview]) =>
        preview.result ? (
          <div key={actionId} className="sunken-groove">
            <div className="groove-row">
              <strong>{tr("projects.actions.previewResultTitle", { title: data?.actions[actionId]?.title ?? actionId })}</strong>
              <span className="collection-note tabular-nums">{tr("projects.actions.digestPrefix", { digest: preview.plan.digest.slice(0, 12) })}</span>
            </div>
            <pre className="activity-output">{JSON.stringify(preview.result, null, 2)}</pre>
          </div>
        ) : null,
      )}

      {trees.length > 0 ? (
        <div className="workspace-stack">
          <div className="toolbar-row">
            <strong className="panel-title">{tr("projects.actions.worktreesTitle", { count: trees.filter((t) => !t.prunable).length })}</strong>
            <span className="toolbar-spacer" />
            <Select
              label={tr("projects.actions.selectWorktree")}
              value={tree || "default"}
              onChange={(next) => {
                setTree(next === "default" ? "" : next);
                setPreviews({});
              }}
              options={[
                { value: "default", label: tr("projects.actions.useMainDir") },
                ...trees
                  .filter((entry) => !entry.prunable)
                  .map((entry) => ({
                    value: entry.id,
                    label: `${entry.branch || entry.head?.slice(0, 8) || tr("projects.actions.worktreeFallback")} · ${entry.path}`,
                  })),
              ]}
            />
          </div>
          <div className="surface-card">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{tr("projects.actions.colBranchCommit")}</th>
                  <th>{tr("projects.actions.colDirectory")}</th>
                  <th className="col-center">{tr("projects.common.status")}</th>
                  <th className="col-actions">{tr("projects.common.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {trees.filter((t) => !t.prunable).map((entry) => (
                  <tr key={entry.id}>
                    <td>
                      <strong>{entry.branch || entry.head?.slice(0, 8) || tr("projects.actions.worktreeFallback")}</strong>
                      {entry.main ? <span className="slot-role-pill">{tr("projects.actions.mainWorktreeTag")}</span> : null}
                    </td>
                    <td>
                      <PathChip path={entry.path} maxChars={34} />
                    </td>
                    <td className="col-center">
                      {entry.status_known ? (
                        <StatusBadge
                          tone={entry.dirty || entry.unpushed > 0 ? "warn" : "ok"}
                          label={
                            entry.dirty
                              ? tr("projects.actions.badgeDirty")
                              : entry.unpushed > 0
                                ? tr("projects.actions.badgeUnpushed", { count: entry.unpushed })
                                : tr("projects.actions.badgeClean")
                          }
                        />
                      ) : (
                        <span className="collection-note">{tr("projects.common.unknown")}</span>
                      )}
                    </td>
                    <td className="col-actions">
                      {store
                        .activeMenuActions("git")
                        .filter(({ action }) => ["open-git", "diff-git"].includes(action.id))
                        .map(({ plugin, action }) => (
                          <ActionButton
                            key={plugin.id + action.id}
                            size="sm"
                            variant="ghost"
                            onClick={() => void perform(() => berthApi.invokeExtPluginAction(plugin.id, action.id, { path: entry.path }))}
                          >
                            {action.title}
                          </ActionButton>
                        ))}
                      {!entry.main && !entry.locked ? (
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => setTreeChange({ mode: "archive", targetTree: entry })}
                        >
                          {tr("projects.common.archive")}
                        </ActionButton>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Disclosure title={tr("projects.actions.newWorktreeDisclosure")}>
            <div className="toolbar-row">
              <TextField
                style={{ flex: 1 }}
                aria-label={tr("projects.actions.worktreeAbsPath")}
                placeholder={tr("projects.actions.worktreeAbsPath")}
                value={treePath}
                onChange={(event) => setTreePath(event.currentTarget.value)}
              />
              <TextField
                aria-label={tr("projects.actions.commitOrBranch")}
                placeholder="HEAD"
                value={treeRef}
                onChange={(event) => setTreeRef(event.currentTarget.value)}
              />
              <ActionButton
                size="sm"
                variant="primary"
                disabled={busy || !treePath.trim()}
                onClick={() => setTreeChange({ mode: "create" })}
              >
                {tr("projects.actions.createBtn")}
              </ActionButton>
            </div>
          </Disclosure>
        </div>
      ) : null}

      {runs.length > 0 ? (
        <div className="surface-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>{tr("projects.actions.recentRunsCol")}</th>
                <th className="col-center">{tr("projects.common.status")}</th>
                <th className="col-actions">{tr("projects.common.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {runs.slice(0, 5).map((run) => (
                <tr key={run.run_id}>
                  <td>{run.title}</td>
                  <td className="col-center">
                    <StatusBadge
                      tone={run.status === "succeeded" ? "ok" : run.status === "failed" ? "danger" : run.status === "running" ? "starting" : "warn"}
                      label={runStatus(run.status)}
                    />
                  </td>
                  <td className="col-actions">
                    <ActionButton size="sm" variant="ghost" onClick={() => void perform(() => actionApi.show(run.run_id))}>
                      {tr("projects.common.viewOutput")}
                    </ActionButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {backups.length > 0 ? (
        <div className="toolbar-row">
          <span className="collection-note">{tr("projects.actions.backupsLabel")}</span>
          {backups.map((backup) => (
            <ActionButton
              key={backup.id + backup.path}
              size="sm"
              variant="ghost"
              disabled={!backup.exists}
              onClick={() => void perform(() => actionApi.openBackup(project, tree, backup.id))}
            >
              {backup.label}
            </ActionButton>
          ))}
        </div>
      ) : null}

      <Disclosure title={tr("projects.actions.editConfigDisclosure")}>
        <div className="workspace-stack">
          {agents.length ? (
            <div className="toolbar-row">
              <Select
                label={tr("projects.actions.selectAgent")}
                value={agent || agents[0].id}
                options={agents.map(({ id, label }) => ({ value: id, label }))}
                onChange={setAgent}
              />
              <ActionButton
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    await berthApi.invokeAgent(agent || agents[0].id, path, tr("projects.actions.agentReason"));
                    setData(await actionApi.extensions(project));
                    setBackups(await actionApi.backups(project, tree));
                    store.showToast(tr("projects.actions.toastReloadedConfig"));
                  })
                }
              >
                {tr("projects.actions.askAgentConfig")}
              </ActionButton>
            </div>
          ) : null}
          <div className="toolbar-row">
            <Select
              label={tr("projects.actions.configKind")}
              value={kind}
              options={Object.entries(getExtensionLabels()).map(([key, label]) => ({ value: key, label }))}
              onChange={(key) => {
                if (key === "action" || key === "attribution" || key === "backups") setKind(key);
              }}
            />
            {kind === "action" ? (
              <TextField
                aria-label={tr("projects.actions.actionIdAria")}
                placeholder={tr("projects.actions.actionIdPlaceholder")}
                value={editID}
                onChange={(event) => setEditID(event.currentTarget.value)}
              />
            ) : null}
            <ActionButton
              size="sm"
              variant="ghost"
              disabled={busy || (kind === "action" && !editID.trim())}
              onClick={() =>
                void perform(async () => {
                  setMatches(undefined);
                  setToml(await actionApi.read(project, kind, editID.trim()));
                })
              }
            >
              {tr("projects.actions.loadConfigBtn")}
            </ActionButton>
            {kind === "attribution" ? (
              <ActionButton
                size="sm"
                variant="ghost"
                busy={busy}
                disabled={!toml.trim()}
                onClick={() => void perform(async () => setMatches(await actionApi.attributionPreview(project, toml)))}
              >
                {tr("projects.attribution.previewHit")}
              </ActionButton>
            ) : null}
            <ActionButton
              size="sm"
              variant="primary"
              busy={busy}
              disabled={!toml.trim() || (kind === "action" && !editID.trim())}
              onClick={() =>
                void perform(async () => {
                  await actionApi.save(project, kind, editID.trim(), toml);
                  setData(await actionApi.extensions(project));
                  setBackups(await actionApi.backups(project, tree));
                  setPreviews({});
                  store.showToast(tr("projects.actions.toastConfigSaved"));
                })
              }
            >
              {tr("projects.actions.saveTomlBtn")}
            </ActionButton>
          </div>
          <TextAreaField
            className="project-config-editor"
            aria-label={tr("projects.actions.tomlConfigAria")}
            value={toml}
            onChange={(event) => {
              setMatches(undefined);
              setToml(event.currentTarget.value);
            }}
            spellCheck={false}
          />
          {matches ? (
            <ul className="volume-sources" aria-label={tr("projects.attribution.previewAria")}>
              {matches.matches.map((match) => <li key={match}>{match}</li>)}
              {matches.conflicts.map((match) => <li key={match}>{tr("projects.attribution.conflictItem", { name: match })}</li>)}
              {!matches.matches.length && !matches.conflicts.length ? <li>{tr("projects.attribution.noMatches")}</li> : null}
            </ul>
          ) : null}
          {kind === "attribution"
            ? Object.values(data?.attribution ?? {}).map((rule) => (
                <div key={rule.id} className="groove-row" title={rule.source.file}>
                  {rule.label} · {rule.path}
                  {rule.disabled ? tr("projects.actions.disabledSuffix") : ""}
                </div>
              ))
            : null}
        </div>
      </Disclosure>

      <ConfirmDialog
        open={Boolean(treeChange)}
        title={treeChange?.mode === "archive" ? tr("projects.actions.archiveWorktreeTitle") : tr("projects.actions.newWorktreeTitle")}
        items={[treeChange?.mode === "archive" ? treeChange.targetTree?.path ?? "" : treePath]}
        consequence={
          treeChange?.mode === "archive"
            ? tr("projects.actions.archiveWorktreeConsequence")
            : tr("projects.actions.newWorktreeConsequence")
        }
        confirmLabel={tr("projects.common.confirm")}
        onCancel={() => setTreeChange(undefined)}
        onConfirm={() => {
          const currentChange = treeChange;
          setTreeChange(undefined);
          if (!currentChange) return;
          const archive = currentChange.mode === "archive";
          const targetId = archive ? currentChange.targetTree?.id ?? tree : "";
          void perform(async () => {
            setTrees(await actionApi.changeTree(project, targetId, treePath.trim(), treeRef.trim(), archive));
            if (archive && targetId === tree) setTree("");
            setTreePath("");
            setBackups(await actionApi.backups(project, ""));
          });
        }}
      />

      <ConfirmDialog
        open={Boolean(confirmActionId)}
        title={confirmAction?.title ?? tr("projects.actions.execActionFallbackTitle")}
        items={confirmActionId ? Object.entries(resolvedParams(confirmActionId)).map(([k, v]) => `${k}=${v}`) : []}
        consequence={tr("projects.actions.execActionConsequence")}
        confirmLabel={tr("projects.actions.execBtn")}
        onCancel={() => setConfirmActionId(null)}
        onConfirm={() => {
          const actionId = confirmActionId;
          setConfirmActionId(null);
          if (!actionId) return;
          const plan = previews[actionId]?.plan;
          void perform(async () => {
            const run = await actionApi.start({
              ...buildRequest(actionId),
              request_id: crypto.randomUUID(),
              confirm: { confirmed: true, plan_id: plan?.plan_id, plan_digest: plan?.digest },
            });
            setPreviews((prev) => {
              const copy = { ...prev };
              delete copy[actionId];
              return copy;
            });
            await store.refreshActivityData();
            await actionApi.show(run.run_id);
          });
        }}
      />
    </div>
  );

  if (flat) return body;

  return (
    <Disclosure title={tr("projects.actions.panelDisclosureTitle")} onOpenChange={setOpen}>
      {open ? body : null}
    </Disclosure>
  );
}

export function mergeRuns(current: ActionRun[], incoming: ActionRun[]): ActionRun[] {
  const byID = new Map(incoming.map((run) => [run.run_id, run]));
  for (const run of current) byID.set(run.run_id, run);
  return [...byID.values()].sort((a, b) => b.started_at.localeCompare(a.started_at)).slice(0, 100);
}

export function runStatus(status: ActionRun["status"]) {
  return {
    running: t("projects.common.running"),
    succeeded: t("projects.actions.statusSucceeded"),
    failed: t("projects.actions.statusFailed"),
    canceled: t("projects.actions.statusCanceled"),
    interrupted: t("projects.actions.statusInterrupted"),
  }[status];
}
