import { useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { GitHubRepoReadme } from "../../../api/types";
import { useFeedback } from "../../../state/feedback";
import { useNav } from "../../../state/nav";
import { useProjects } from "../../../state/projects";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { InspectorActions, InspectorBody, InspectorSection, KeyValueRow } from "../../../ui/inspector";
import { EmptyState, FeedbackBanner, InlineActivity } from "../../../ui/overlays";
import { PluginActionSlot } from "../../../features/plugins/PluginActionSlot";
import { PathChip, StatusBadge, TagPill, MarkdownView } from "../../../ui/readouts";
import { useI18n } from "../../../i18n";

export function RemoteRepoRightPane({ fullName, source }: { fullName: string; source: "remote" | "starred" }) {
  const navStore = useNav();
  const projectsStore = useProjects();
  const feedbackStore = useFeedback();
  const { t } = useI18n();
  const [readmeData, setReadmeData] = useState<GitHubRepoReadme | null>(null);
  const [readmeLoading, setReadmeLoading] = useState(false);
  const [readmeError, setReadmeError] = useState<StructuredUIError | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const managed = projectsStore.githubRepos.find((r) => r.name_with_owner === fullName) ?? null;
  const starred = projectsStore.starredRepos.find((s) => s.full_name === fullName) ?? null;
  const info = useMemo(() => {
    if (managed && (source === "remote" || !starred)) {
      return { repo: managed.name_with_owner, description: managed.description, language: managed.primary_language, stars: managed.stargazer_count, forks: managed.fork_count, topics: managed.topics, homepage: managed.homepage_url, license: managed.license, defaultBranch: managed.default_branch, htmlUrl: managed.url, archived: managed.is_archived, isPrivate: managed.is_private, canUnstar: Boolean(starred) };
    }
    if (starred) {
      return { repo: starred.full_name, description: starred.description, language: starred.language, stars: starred.stars, forks: starred.forks, topics: starred.topics, homepage: starred.homepage_url, license: starred.license, defaultBranch: starred.default_branch, htmlUrl: starred.html_url, archived: starred.archived, isPrivate: false, canUnstar: true };
    }
    return null;
  }, [managed, starred, source]);

  const clonedProject = useMemo(
    () => (projectsStore.fleet?.projects ?? []).find((p) => (p.remote_url ?? "").toLowerCase().includes(fullName.toLowerCase())) ?? null,
    [projectsStore.fleet?.projects, fullName],
  );

  useEffect(() => {
    if (!info) return;
    let active = true;
    setReadmeData(null);
    setReadmeError(null);
    setReadmeLoading(true);
    void berthApi.getGitHubRepoReadme(info.repo)
      .then((res) => { if (active) setReadmeData(res); })
      .catch((e) => { if (active) setReadmeError(classifyError(e as Error)); })
      .finally(() => { if (active) setReadmeLoading(false); });
    return () => { active = false; };
  }, [info?.repo]);

  if (!info) {
    return (
      <EmptyState
        summary={t("projects.v2.repoNotFound", { repo: fullName })}
        actionLabel={t("projects.v2.reloadRepoCatalog")}
        onAction={() => void projectsStore.refreshGitHubCatalog().catch((e) => setLocalError(classifyError(e as Error)))}
      />
    );
  }

  return (
    <InspectorBody>
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <InspectorSection title={t("projects.v2.repoSectionTitle")} meta={info.archived ? <TagPill tone="muted" label={t("projects.fleet.groupArchived")} /> : clonedProject ? <StatusBadge tone="ok" label={t("projects.fleet.badgeCloned")} /> : undefined}>
        <KeyValueRow label={t("projects.v2.colVisibility")} value={info.isPrivate ? t("projects.fleet.visibilityPrivate") : t("projects.fleet.visibilityPublic")} />
        <KeyValueRow label={t("projects.v2.colLanguage")} value={info.language || t("projects.common.unknown")} />
        <KeyValueRow label={t("projects.v2.starsForksLabel")} value={<span className="tabular-nums">★ {info.stars ?? 0} · Fork {info.forks ?? 0}</span>} />
        <KeyValueRow label={t("projects.v2.defaultBranchLabel")} value={info.defaultBranch || t("projects.common.unknown")} />
        <KeyValueRow label={t("projects.v2.licenseLabel")} value={info.license || t("projects.common.unknown")} />
        {info.description ? <KeyValueRow label={t("projects.v2.descriptionLabel")} value={info.description} /> : null}
        {clonedProject ? <KeyValueRow label={t("projects.v2.localPathLabel")} value={<PathChip path={clonedProject.local_path} />} /> : null}
        {info.topics && info.topics.length > 0 ? <KeyValueRow label={t("projects.v2.topicsLabel")} value={info.topics.slice(0, 8).join(" · ")} /> : null}
      </InspectorSection>

      <InspectorActions
        trailing={
          <>
            <PluginActionSlot menu="github_repo" args={{ repo: info.repo, url: info.htmlUrl ?? "" }} onError={setLocalError} />
            {info.htmlUrl ? <IconButton icon="external" label={t("projects.v2.openOnGitHub")} onClick={() => void berthApi.openExternalURL(info.htmlUrl!).catch((e) => setLocalError(classifyError(e as Error)))} /> : null}
          </>
        }
      >
        {clonedProject ? (
          <ActionButton size="sm" variant="primary" onClick={() => navStore.navigate({ workspace: "projects", openProjectId: clonedProject.id })}>{t("projects.v2.openLocalProjectBtn")}</ActionButton>
        ) : (
          <ActionButton size="sm" variant="primary" onClick={() => {
            navStore.setProjectsTab("local");
            navStore.focusRightDock({ entityType: "project-import", entityId: "import", workspace: "projects", extra: { mode: "clone", cloneUrl: info.htmlUrl || info.repo }, forceOpen: true });
          }}>{t("projects.v2.cloneToLocalBtn")}</ActionButton>
        )}
        {info.canUnstar ? (
          <ActionButton size="sm" variant="ghost" busy={busyKey === `unstar:${info.repo}`} onClick={() => {
            setBusyKey(`unstar:${info.repo}`);
            void berthApi.mutateRemoteGitHubRepo(info.repo, "unstar")
              .then(() => { feedbackStore.showToast(t("projects.fleet.toastUnstarred", { name: info.repo })); return projectsStore.refreshGitHubCatalog(); })
              .catch((e) => setLocalError(classifyError(e as Error)))
              .finally(() => setBusyKey(null));
          }}>{t("projects.fleet.unstarBtn")}</ActionButton>
        ) : null}
      </InspectorActions>

      <InspectorSection title="README" meta={readmeData?.path || undefined}>
        {readmeLoading ? (
          <InlineActivity label={t("projects.v2.loadingReadme", { repo: info.repo })} />
        ) : readmeError ? (
          <FeedbackBanner error={readmeError} onDismiss={() => setReadmeError(null)} />
        ) : readmeData?.missing ? (
          <EmptyState summary={t("projects.fleet.readmeMissing")} />
        ) : readmeData?.content ? (
          <div className="pj-readme-preview">
            <MarkdownView content={readmeData.content} repo={info.repo} defaultBranch={info.defaultBranch} />
            {readmeData.truncated ? <span className="pj-note">{t("projects.fleet.readmeTruncated")}</span> : null}
          </div>
        ) : (
          <EmptyState summary={t("projects.v2.readmeEmpty")} />
        )}
      </InspectorSection>
    </InspectorBody>
  );
}
