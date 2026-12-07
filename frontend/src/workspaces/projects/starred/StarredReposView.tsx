import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { StarredRepoItem } from "../../../api/types";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { useFeedback } from "../../../state/feedback";
import { useNav } from "../../../state/nav";
import { useProjects } from "../../../state/projects";
import { ActionButton } from "../../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn } from "../../../ui/data";
import { SearchField, SegmentedPicker } from "../../../ui/form";
import { EmptyState, FeedbackBanner, Tooltip } from "../../../ui/overlays";
import { RelativeTime, StatusBadge, TagPill } from "../../../ui/readouts";
import { GitHubAccountPill, GitHubAuthGate, isGitHubAuthBlocked } from "../remote/GitHubAuthGate";
import { useElementWidth } from "../list/utils";
import { useI18n } from "../../../i18n";

export function StarredReposView() {
  const navStore = useNav();
  const projectsStore = useProjects();
  const feedbackStore = useFeedback();
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [languageFilter, setLanguageFilter] = useState("all");
  const [selected, setSelected] = useState<string[]>([]);
  const [busyBulk, setBusyBulk] = useState(false);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [pageRef, pageWidth] = useElementWidth<HTMLDivElement>();
  const narrowList = pageWidth < 701;

  const languages = useMemo(() => [...new Set(projectsStore.starredRepos.map((repo) => repo.language).filter(Boolean))] as string[], [projectsStore.starredRepos]);
  const rows = useMemo(() => projectsStore.starredRepos.filter((repo) => {
    if (languageFilter !== "all" && repo.language !== languageFilter) return false;
    if (query) {
      const hay = `${repo.full_name} ${repo.description ?? ""} ${repo.language ?? ""} ${(repo.topics ?? []).join(" ")}`.toLowerCase();
      if (!hay.includes(query.toLowerCase())) return false;
    }
    return true;
  }), [projectsStore.starredRepos, languageFilter, query]);
  usePaneVisibleEntities("projects:starred", useMemo(() => rows.map((repo) => repo.full_name), [rows]));

  const githubBlocked = isGitHubAuthBlocked(projectsStore.githubAuth, projectsStore.githubReadError);
  const openInspector = (repo: StarredRepoItem) => navStore.focusRightDock({ entityType: "remote-repo", entityId: repo.full_name, title: repo.full_name, workspace: "projects", extra: { source: "starred", ...(repo.language ? { language: repo.language } : {}) }, forceOpen: true });
  const openClone = (repo: StarredRepoItem) => {
    navStore.setProjectsTab("local");
    navStore.focusRightDock({ entityType: "project-import", entityId: "import", workspace: "projects", extra: { mode: "clone", cloneUrl: repo.html_url || repo.full_name }, forceOpen: true });
  };
  const unstar = (fullName: string) => {
    void berthApi.mutateRemoteGitHubRepo(fullName, "unstar")
      .then(() => { feedbackStore.showToast(t("projects.fleet.toastUnstarred", { name: fullName })); return projectsStore.refreshGitHubCatalog(); })
      .catch((e) => setLocalError(classifyError(e as Error)));
  };
  const bulkUnstar = () => {
    if (selected.length === 0) return;
    setBusyBulk(true);
    void Promise.allSettled(selected.map((name) => berthApi.mutateRemoteGitHubRepo(name, "unstar")))
      .then((results) => {
        const failed = results.filter((item) => item.status === "rejected").length;
        feedbackStore.showToast(failed > 0 ? t("projects.v2.toastBulkUnstarPartial", { ok: selected.length - failed, failed }) : t("projects.fleet.toastBulkUnstarred", { count: selected.length }));
        setSelected([]);
        return projectsStore.refreshGitHubCatalog();
      })
      .finally(() => setBusyBulk(false));
  };
  const refreshAll = () => {
    void projectsStore.refreshGitHubAuth();
    void projectsStore.refreshGitHubCatalog().catch((e) => setLocalError(classifyError(e as Error)));
  };

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("projects.v2.starredToolbarAria")}>
          <SearchField label={t("projects.fleet.starSearchLabel")} value={query} onChange={setQuery} placeholder={t("projects.v2.starSearchPlaceholderShort")} />
          <SegmentedPicker size="sm" ariaLabel={t("projects.v2.filterByLanguageAria")} value={languageFilter} onChange={setLanguageFilter}
            options={[{ value: "all", label: t("projects.v2.allLanguages"), count: projectsStore.starredRepos.length }, ...languages.slice(0, 5).map((lang) => ({ value: lang, label: lang, count: projectsStore.starredRepos.filter((repo) => repo.language === lang).length }))]} />
          <ToolbarSpacer />
          {selected.length > 0 ? <ActionButton size="sm" variant="danger" busy={busyBulk} onClick={bulkUnstar}>{t("projects.fleet.unstarBtn")} {selected.length}</ActionButton> : null}
          <GitHubAccountPill auth={projectsStore.githubAuth} onOpenSettings={() => navStore.navigate({ workspace: "settings", settingsTab: "accounts" })} />
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("projects.common.refresh")}><ActionButton size="sm" variant="ghost" icon="refresh" onClick={refreshAll}>{t("projects.common.refresh")}</ActionButton></span>
        </Toolbar>
      }
    >
      <div className="pj-page" ref={pageRef}>
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        <GitHubAuthGate auth={projectsStore.githubAuth} readError={projectsStore.githubReadError} hasCachedData={projectsStore.starredRepos.length > 0} featureLabel={t("projects.fleet.starFeature")}
          onRetry={refreshAll} onDismissError={projectsStore.clearGitHubReadError} onStartAuth={() => projectsStore.startGitHubDeviceAuth("login")} onCancelAuth={projectsStore.cancelGitHubDeviceAuth} onAuthorized={refreshAll} onOpenSettings={() => navStore.navigate({ workspace: "settings", settingsTab: "accounts" })} />
        {!githubBlocked || projectsStore.starredRepos.length > 0 ? (
          <DataTable<StarredRepoItem>
            ariaLabel={t("projects.fleet.starFeature")}
            rows={rows}
            getRowId={(repo) => repo.full_name}
            selectedIds={selected}
            selectionMode="multi"
            onSelectionChange={setSelected}
            onActivate={openInspector}
            empty={projectsStore.starredRepos.length > 0 ? (
              <EmptyState summary={t("projects.fleet.starEmptyFiltered")} actionLabel={t("projects.fleet.resetFilter")} onAction={() => { setQuery(""); setLanguageFilter("all"); }} />
            ) : (
              <EmptyState summary={t("projects.v2.starEmptyNoneExact")} actionLabel={t("projects.v2.refreshStarredBtn")} onAction={refreshAll} />
            )}
            contextMenu={(items) => {
              const repo = items[0];
              return [
                { label: t("projects.v2.openInspectorMenu"), action: () => openInspector(repo) },
                { label: t("projects.v2.cloneToLocalBtn"), action: () => openClone(repo) },
                { label: t("projects.fleet.unstarBtn"), danger: true, dividerBefore: true, action: () => unstar(repo.full_name) },
              ];
            }}
            columns={([
              { key: "repo", header: t("projects.v2.repoSectionTitle"), width: "minmax(0, 1.3fr)", sortValue: (r) => r.full_name, render: (r) => <Tooltip label={r.description || undefined}><span className="pj-cell-main"><strong>{r.full_name}</strong></span></Tooltip> },
              { key: "language", header: t("projects.v2.colLanguage"), width: "minmax(0, .55fr)", render: (r) => r.language || t("projects.common.unknown") },
              { key: "stars", header: t("projects.v2.colStars"), width: "var(--table-num-w)", align: "right", mono: true, sortValue: (r) => r.stars ?? 0, render: (r) => `★ ${r.stars ?? 0}` },
              { key: "forks", header: "Fork", width: "var(--table-num-w)", align: "right", mono: true, render: (r) => String(r.forks ?? 0) },
              { key: "updated", header: t("projects.v2.colUpdated"), width: "minmax(0, .6fr)", render: (r) => r.pushed_at ? <RelativeTime iso={r.pushed_at} /> : t("projects.common.unknown") },
              { key: "state", header: t("projects.common.status"), width: "minmax(0, .65fr)", render: (r) => r.archived ? <TagPill tone="muted" label={t("projects.fleet.badgeReadonlyArchived")} /> : <StatusBadge tone="ok" label={t("projects.v2.badgeStarred")} /> },
              { key: "actions", header: t("projects.common.actions"), width: "var(--col-actions)", align: "right", render: () => null },
            ] as DataTableColumn<StarredRepoItem>[]).filter((column) => !narrowList || !["language", "updated"].includes(column.key))}
            rowActions={(repo) => (
              <>
                <ActionButton size="sm" variant="secondary" onClick={() => openClone(repo)}>{t("projects.common.clone")}</ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => unstar(repo.full_name)}>{t("projects.fleet.unstarBtn")}</ActionButton>
              </>
            )}
          />
        ) : null}
      </div>
    </EdgeView>
  );
}
