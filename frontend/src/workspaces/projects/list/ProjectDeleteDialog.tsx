import { useEffect, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { ProjectSummary } from "../../../api/types";
import { useActivity } from "../../../state/activity";
import { useFeedback } from "../../../state/feedback";
import { useProjects } from "../../../state/projects";
import { Checkbox, SettingRow } from "../../../ui/form";
import { ConfirmDialog } from "../../../ui/overlays";
import { GitHubDeviceAuth } from "../../../features/github/GitHubDeviceAuth";
import { extractRepoSlug } from "./utils";
import { useI18n } from "../../../i18n";

export function ProjectDeleteDialog({
  project,
  onClose,
}: {
  project: ProjectSummary | null;
  onClose: () => void;
}) {
  const projectsStore = useProjects();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const { t } = useI18n();
  const [delMirror, setDelMirror] = useState(true);
  const [delLocal, setDelLocal] = useState(true);
  const [delRemote, setDelRemote] = useState(false);
  const [delRepoConfirm, setDelRepoConfirm] = useState("");
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [busy, setBusy] = useState(false);
  const handledDeleteFlow = useRef(projectsStore.githubAuth?.device_flow?.started_at ?? "");
  const deleteFlow = projectsStore.githubAuth?.device_flow;

  useEffect(() => {
    if (!project || !deleteFlow) return;
    if (deleteFlow.purpose !== "delete_scope" || deleteFlow.status !== "authorized") return;
    const key = deleteFlow.started_at ?? "";
    if (handledDeleteFlow.current === key) return;
    handledDeleteFlow.current = key;
    setDelRemote(true);
  }, [deleteFlow, project]);

  useEffect(() => {
    if (!project) return;
    setError(null);
    setDelMirror(true);
    setDelLocal(project.git.dirty_count === 0 && project.git.unpushed_count === 0);
    setDelRemote(false);
    setDelRepoConfirm("");
  }, [project?.id]);

  const repoSlug = project ? extractRepoSlug(project.remote_url) : "";
  const hasUnsavedGit = project ? project.git.dirty_count > 0 || project.git.unpushed_count > 0 : false;
  const hasDeleteScope = Boolean(projectsStore.githubAuth?.has_delete_scope);

  const close = () => {
    setError(null);
    onClose();
  };

  return (
    <ConfirmDialog
      open={Boolean(project)}
      danger
      title={t("projects.fleet.deleteProjectTitle")}
      items={project ? [project.name, ...(repoSlug ? [repoSlug] : [])] : []}
      consequence={
        delRemote
          ? t("projects.fleet.deleteConsequenceRemote")
          : delLocal && !hasUnsavedGit
            ? t("projects.fleet.deleteConsequenceTrash")
            : hasUnsavedGit
              ? t("projects.fleet.deleteConsequenceBlocked")
              : t("projects.fleet.deleteConsequenceNone")
      }
      confirmation={delRemote && repoSlug ? {
        label: t("projects.fleet.confirmRepoInputLabel", { repo: repoSlug }),
        expected: repoSlug,
        value: delRepoConfirm,
        onChange: setDelRepoConfirm,
      } : undefined}
      confirmLabel={delRemote ? (delLocal ? t("projects.fleet.confirmDeleteBoth") : t("projects.fleet.deleteRemoteTitle")) : t("projects.fleet.confirmMoveToTrash")}
      disabled={(!delLocal && !delRemote) || (delRemote && (!repoSlug || !hasDeleteScope))}
      busy={busy}
      error={error}
      onCancel={close}
      onConfirm={() => {
        if (!project) return;
        setBusy(true);
        setError(null);
        void berthApi
          .deleteProjectLifecycle({
            project_id: project.id,
            mirror_backup: delMirror,
            trash_local: delLocal,
            delete_remote: delRemote,
            confirm_repo: delRepoConfirm.trim(),
            confirm: { confirmed: true },
          })
          .then(() => {
            close();
            feedbackStore.showToast(t("projects.fleet.toastDeleteStarted"));
            return Promise.all([projectsStore.refreshFleet(true), activityStore.refreshActivityData()]).then(() => undefined);
          })
          .catch((e) => setError(classifyError(e as Error)))
          .finally(() => setBusy(false));
      }}
    >
      <SettingRow
        title={hasUnsavedGit ? t("projects.fleet.deleteDirtyHint") : t("projects.fleet.deleteCleanHint")}
      >
        <Checkbox label={t("projects.fleet.optMirrorBackup")} checked={delMirror} onChange={setDelMirror} />
        <Checkbox label={t("projects.fleet.optTrashLocal")} checked={delLocal} disabled={hasUnsavedGit} onChange={setDelLocal} />
        {repoSlug ? (
          <Checkbox label={t("projects.fleet.optDeleteRemote")} checked={delRemote} disabled={!hasDeleteScope} onChange={setDelRemote} />
        ) : null}
      </SettingRow>
      {repoSlug && !hasDeleteScope ? (
        <GitHubDeviceAuth
          purpose="delete_scope"
          session={projectsStore.githubAuth?.device_flow}
          idleText={t("projects.fleet.idleDeleteProjectScope")}
          startLabel={t("projects.fleet.startAuthBtn")}
          onStart={() => projectsStore.startGitHubDeviceAuth("delete_scope")}
          onCancel={projectsStore.cancelGitHubDeviceAuth}
        />
      ) : null}
    </ConfirmDialog>
  );
}
