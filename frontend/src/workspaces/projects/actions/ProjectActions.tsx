import { useEffect, useMemo, useState } from "react";
import { actionApi, berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../../../api/client";
import type { ActionPreview, ActionRequest, ActionRun, ProjectBackup, ProjectExtensions } from "../../../api/actions";
import type { CreateWorktreeOptions, WorktreeInfo } from "../../../api/types";
import { Disclosure } from "../../../ui/form";
import { ConfirmDialog, FeedbackBanner } from "../../../ui/overlays";
import { mergeRuns } from "./actionUtils";
import { useActivity } from "../../../state/activity";
import { useFeedback } from "../../../state/feedback";
import { ActionList } from "./ActionList";
import { WorktreeSection } from "./WorktreeSection";
import { RunHistoryAndBackups } from "./RunHistoryAndBackups";
import { ProjectConfigEditor } from "./ProjectConfigEditor";
import { useI18n } from "../../../i18n";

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
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const { t, locale } = useI18n();
  const [data, setData] = useState<ProjectExtensions>();
  const [loadingExt, setLoadingExt] = useState(true);
  const [trees, setTrees] = useState<WorktreeInfo[]>([]);
  const [tree, setTree] = useState("");
  const [backups, setBackups] = useState<ProjectBackup[]>([]);
  const [runs, setRuns] = useState<ActionRun[]>([]);
  const [paramValues, setParamValues] = useState<Record<string, Record<string, string>>>({});
  const [previews, setPreviews] = useState<Record<string, ActionPreview>>({});
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmActionId, setConfirmActionId] = useState<string | null>(null);
  const [open, setOpen] = useState(flat);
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
    void berthApi.listProjectWorktrees(path || project).then((value) => { if (active) setTrees(value ?? []); }).catch(() => { if (active) setTrees([]); });
    void actionApi.runs(project).then((value) => { if (active) setRuns((current) => mergeRuns(current, value)); }).catch((reason) => { if (active) fail(reason); });
    const off = onDesktopEvent<ActionRun>("job:changed", (run) => {
      if (run.project_id === project) setRuns((rows) => mergeRuns([run], rows));
    });
    return () => { active = false; off(); };
  }, [open, flat, project, path]);

  useEffect(() => {
    if (!open && !flat) return;
    let active = true;
    void actionApi.backups(project, tree).then((value) => { if (active) setBackups(value); }).catch((reason) => { if (active) fail(reason); });
    return () => { active = false; };
  }, [open, flat, project, tree]);

  const actionRows = useMemo(
    () => Object.entries(data?.actions ?? {})
      .sort(([, a], [, b]) => a.title.localeCompare(b.title, locale))
      .map(([id, def]) => ({ id, def })),
    [data?.actions, locale],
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

  const changeParam = (actionId: string, name: string, value: string) => {
    setParamValues((prev) => ({
      ...prev,
      [actionId]: { ...(prev[actionId] ?? {}), [name]: value },
    }));
    setPreviews((prev) => {
      const copy = { ...prev };
      delete copy[actionId];
      return copy;
    });
  };

  const previewAction = (actionId: string) => {
    void perform(async () => {
      const preview = await actionApi.preview(buildRequest(actionId));
      setPreviews((current) => ({ ...current, [actionId]: preview }));
    });
  };

  const selectTree = (next: string) => {
    setTree(next);
    setPreviews({});
  };

  const createTree = async (opts: CreateWorktreeOptions) => {
    const created = await berthApi.createProjectWorktree(path || project, opts);
    setTrees(await berthApi.listProjectWorktrees(path || project));
    setBackups(await actionApi.backups(project, ""));
    feedbackStore.showToast(t("projects.v2.toastCreatedManagedWt", { slug: created.slug, slot: created.slot }));
    void activityStore.refreshActivityData();
  };

  const removeTree = async (target: WorktreeInfo) => {
    await berthApi.removeProjectWorktree(path || project, target.path, false, false);
    if (target.id === tree || target.path === tree) setTree("");
    setTrees(await berthApi.listProjectWorktrees(path || project));
    setBackups(await actionApi.backups(project, ""));
    feedbackStore.showToast(t("projects.v2.toastRemovedWorktree", { name: target.slug || target.path }));
    void activityStore.refreshActivityData();
  };

  const confirmAction = confirmActionId ? data?.actions[confirmActionId] : undefined;

  const body = (
    <div className="pj-actions-content">
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />

      <ActionList
        rows={actionRows}
        loading={loadingExt && !data}
        busy={busy}
        previews={previews}
        resolvedParams={resolvedParams}
        onParamChange={changeParam}
        onPreview={previewAction}
        onRun={setConfirmActionId}
      />

      <WorktreeSection
        trees={trees}
        tree={tree}
        busy={busy}
        perform={perform}
        onTreeSelect={selectTree}
        onCreateTree={createTree}
        onRemoveTree={removeTree}
      />

      <RunHistoryAndBackups
        project={project}
        tree={tree}
        runs={runs}
        backups={backups}
        perform={perform}
      />

      <ProjectConfigEditor
        project={project}
        path={path}
        tree={tree}
        agents={agents}
        data={data}
        busy={busy}
        perform={perform}
        onExtensionsChange={setData}
        onBackupsChange={setBackups}
        onConfigSaved={() => setPreviews({})}
      />

      <ConfirmDialog
        open={Boolean(confirmActionId)}
        title={confirmAction?.title ?? t("projects.actions.execActionFallbackTitle")}
        items={confirmActionId ? Object.entries(resolvedParams(confirmActionId)).map(([key, value]) => `${key}=${value}`) : []}
        consequence={t("projects.actions.execActionConsequence")}
        confirmLabel={t("projects.actions.execBtn")}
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
            await activityStore.refreshActivityData();
            await actionApi.show(run.run_id);
          });
        }}
      />
    </div>
  );

  if (flat) return body;

  return (
    <Disclosure title={t("projects.actions.panelDisclosureTitle")} onOpenChange={setOpen}>
      {open ? body : null}
    </Disclosure>
  );
}
