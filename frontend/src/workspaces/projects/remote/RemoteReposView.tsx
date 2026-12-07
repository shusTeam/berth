import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { GitHubRepoItem } from "../../../api/types";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { useFeedback } from "../../../state/feedback";
import { useNav } from "../../../state/nav";
import { useProjects } from "../../../state/projects";
import { ActionButton } from "../../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn } from "../../../ui/data";
import { SearchField, SegmentedPicker, TextField } from "../../../ui/form";
import { ConfirmDialog, EmptyState, FeedbackBanner, Tooltip } from "../../../ui/overlays";
import { GitHubDeviceAuth } from "../../../features/github/GitHubDeviceAuth";
import { RelativeTime, StatusBadge, TagPill } from "../../../ui/readouts";
import { GitHubAccountPill, GitHubAuthGate, isGitHubAuthBlocked } from "./GitHubAuthGate";
import { useElementWidth } from "../list/utils";
import { useI18n } from "../../../i18n";

export function RemoteReposView() {
  const navStore = useNav();
  const projectsStore = useProjects();
  const feedbackStore = useFeedback();
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "uncloned" | "archived">("all");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ repo: GitHubRepoItem; cloned: boolean } | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const [deleteError, setDeleteError] = useState<StructuredUIError | null>(null);
  const [pageRef, pageWidth] = useElementWidth<HTMLDivElement>();
  const narrowList = pageWidth < 701;

  const rawProjects = projectsStore.fleet?.projects ?? [];
  const clonedNames = useMemo(() => new Set(projectsStore.githubRepos.filter((r) => rawProjects.some((p) => (p.remote_url ?? "").toLowerCase().includes(r.name_with_owner.toLowerCase()))).map((r) => r.name_with_owner)), [projectsStore.githubRepos, rawProjects]);
  const rows = useMemo(() => projectsStore.githubRepos.filter((repo) => {
    const cloned = clonedNames.has(repo.name_with_owner);
    if (filter === "uncloned" && cloned) return false;
    if (filter === "archived" && !repo.is_archived) return false;
    if (query) {
      const hay = `${repo.name_with_owner} ${repo.description ?? ""} ${repo.primary_language ?? ""} ${(repo.topics ?? []).join(" ")}`.toLowerCase();
      if (!hay.includes(query.toLowerCase())) return false;
    }
    return true;
  }), [projectsStore.githubRepos, clonedNames, filter, query]);
  usePaneVisibleEntities("projects:remote", useMemo(() => rows.map((r) => r.name_with_owner), [rows]));

  const githubBlocked = isGitHubAuthBlocked(projectsStore.githubAuth, projectsStore.githubReadError);
  const canDelete = projectsStore.githubAuth?.state === "authorized" && Boolean(projectsStore.githubAuth?.has_delete_scope);
  const selectedIds = navStore.rightDockFocus?.entityType === "remote-repo" ? [navStore.rightDockFocus.entityId] : [];
  const refreshAll = () => {
    void projectsStore.refreshGitHubAuth();
    void projectsStore.refreshGitHubCatalog().catch((e) => setLocalError(classifyError(e as Error)));
  };
  const openInspector = (repo: GitHubRepoItem) => navStore.focusRightDock({ entityType: "remote-repo", entityId: repo.name_with_owner, title: repo.name_with_owner, workspace: "projects", extra: { source: "remote", ...(repo.primary_language ? { language: repo.primary_language } : {}) }, forceOpen: true });
  const openClone = (url: string) => {
    navStore.setProjectsTab("local");
    navStore.focusRightDock({ entityType: "project-import", entityId: "import", workspace: "projects", extra: { mode: "clone", cloneUrl: url }, forceOpen: true });
  };

  const unclonedCount = projectsStore.githubRepos.length - clonedNames.size;
  const archivedCount = projectsStore.githubRepos.filter((r) => r.is_archived).length;

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("projects.v2.remoteToolbarAria")}>
          <SearchField label={t("projects.fleet.remoteSearchLabel")} value={query} onChange={setQuery} placeholder={t("projects.fleet.remoteSearchPlaceholder")} />
          <SegmentedPicker size="sm" ariaLabel={t("projects.fleet.remoteFilterAria")} value={filter} onChange={setFilter}
            options={[{ value: "all", label: t("projects.common.all"), count: projectsStore.githubRepos.length }, { value: "uncloned", label: t("projects.v2.filterUncloned"), count: unclonedCount }, { value: "archived", label: t("projects.fleet.groupArchived"), count: archivedCount }]} />
          <ToolbarSpacer />
          <GitHubAccountPill auth={projectsStore.githubAuth} onOpenSettings={() => navStore.navigate({ workspace: "settings", settingsTab: "accounts" })} />
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("projects.common.refresh")}><ActionButton size="sm" variant="ghost" icon="refresh" onClick={refreshAll}>{t("projects.common.refresh")}</ActionButton></span>
        </Toolbar>
      }
    >
      <div className="pj-page" ref={pageRef}>
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        <GitHubAuthGate auth={projectsStore.githubAuth} readError={projectsStore.githubReadError} hasCachedData={projectsStore.githubRepos.length > 0} featureLabel={t("projects.fleet.remoteFeature")}
          onRetry={refreshAll} onDismissError={projectsStore.clearGitHubReadError} onStartAuth={() => projectsStore.startGitHubDeviceAuth("login")} onCancelAuth={projectsStore.cancelGitHubDeviceAuth} onAuthorized={refreshAll} onOpenSettings={() => navStore.navigate({ workspace: "settings", settingsTab: "accounts" })} />
        {!githubBlocked || projectsStore.githubRepos.length > 0 ? (
          <DataTable<GitHubRepoItem>
            ariaLabel={t("projects.fleet.remoteFeature")}
            rows={rows}
            getRowId={(repo) => repo.name_with_owner}
            selectedIds={selectedIds}
            selectionMode="single"
            onSelectionChange={(ids) => {
              const repo = rows.find((item) => item.name_with_owner === ids[0]);
              if (repo) openInspector(repo);
            }}
            onActivate={openInspector}
            empty={projectsStore.githubRepos.length > 0 ? (
              <EmptyState summary={t("projects.fleet.remoteEmptyFiltered")} actionLabel={t("projects.fleet.resetFilter")} onAction={() => { setQuery(""); setFilter("all"); }} />
            ) : (
              <EmptyState summary={t("projects.fleet.remoteEmptyNone")} actionLabel={t("projects.v2.refreshRepoCatalog")} onAction={refreshAll} />
            )}
            contextMenu={(items) => {
              const repo = items[0];
              const cloned = clonedNames.has(repo.name_with_owner);
              return [
                { label: t("projects.v2.openInspectorMenu"), action: () => openInspector(repo) },
                ...(cloned ? [] : [{ label: t("projects.v2.cloneToLocalBtn"), action: () => openClone(repo.url || repo.name_with_owner) }]),
                { label: repo.is_archived ? t("projects.common.unarchive") : t("projects.common.archive"), action: () => {
                  setBusyKey(`gharch:${repo.name_with_owner}`);
                  void berthApi.mutateRemoteGitHubRepo(repo.name_with_owner, repo.is_archived ? "unarchive" : "archive")
                    .then(() => projectsStore.refreshGitHubCatalog())
                    .then(() => feedbackStore.showToast(t("projects.fleet.toastRemoteArchiveUpdated")))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                } },
                { label: t("projects.v2.deleteRemoteMenu"), danger: true, dividerBefore: true, action: () => { setDeleteTarget({ repo, cloned }); setConfirmText(""); setDeleteError(null); } },
              ];
            }}
            columns={([
              { key: "repo", header: t("projects.v2.repoSectionTitle"), width: "minmax(0, 1.3fr)", sortValue: (r) => r.name_with_owner, render: (r) => <Tooltip label={r.description || undefined}><span className="pj-cell-main"><strong>{r.name_with_owner}</strong></span></Tooltip> },
              { key: "visibility", header: t("projects.v2.colVisibility"), width: "var(--table-port-w)", render: (r) => r.is_private ? t("projects.fleet.visibilityPrivate") : t("projects.fleet.visibilityPublic") },
              { key: "language", header: t("projects.v2.colLanguage"), width: "minmax(0, .55fr)", render: (r) => r.primary_language || t("projects.common.unknown") },
              { key: "stars", header: t("projects.v2.colStars"), width: "var(--table-num-w)", align: "right", mono: true, sortValue: (r) => r.stargazer_count ?? 0, render: (r) => `★ ${r.stargazer_count ?? 0}` },
              { key: "updated", header: t("projects.v2.colUpdated"), width: "minmax(0, .6fr)", render: (r) => r.updated_at ? <RelativeTime iso={r.updated_at} /> : t("projects.common.unknown") },
              { key: "state", header: t("projects.common.status"), width: "minmax(0, .65fr)", render: (r) => r.is_archived ? <TagPill tone="muted" label={t("projects.fleet.badgeReadonlyArchived")} /> : clonedNames.has(r.name_with_owner) ? <StatusBadge tone="ok" label={t("projects.fleet.badgeCloned")} /> : <span className="pj-note">{t("projects.v2.filterUncloned")}</span> },
              { key: "actions", header: t("projects.common.actions"), width: "var(--col-actions)", align: "right", render: () => null },
            ] as DataTableColumn<GitHubRepoItem>[]).filter((column) => !narrowList || !["visibility", "language", "updated"].includes(column.key))}
            rowActions={(repo) => (
              <>
                {!clonedNames.has(repo.name_with_owner) ? <ActionButton size="sm" variant="secondary" onClick={() => openClone(repo.url || repo.name_with_owner)}>{t("projects.common.clone")}</ActionButton> : null}
                <ActionButton size="sm" variant="ghost" busy={busyKey === `gharch:${repo.name_with_owner}`} onClick={() => {
                  setBusyKey(`gharch:${repo.name_with_owner}`);
                  void berthApi.mutateRemoteGitHubRepo(repo.name_with_owner, repo.is_archived ? "unarchive" : "archive")
                    .then(() => projectsStore.refreshGitHubCatalog())
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}>{repo.is_archived ? t("projects.common.unarchive") : t("projects.common.archive")}</ActionButton>
              </>
            )}
          />
        ) : null}
      </div>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        danger
        title={canDelete ? t("projects.fleet.deleteRemoteTitle") : t("projects.fleet.authDeleteRemoteLabel")}
        items={deleteTarget ? [deleteTarget.repo.name_with_owner] : []}
        consequence={deleteTarget?.cloned ? t("projects.fleet.deleteRemoteWarnCloned") : t("projects.fleet.deleteRemoteWarn")}
        confirmation={canDelete && deleteTarget ? { label: t("projects.fleet.confirmRepoInputLabel", { repo: deleteTarget.repo.name_with_owner }), expected: deleteTarget.repo.name_with_owner, value: confirmText, onChange: setConfirmText } : undefined}
        confirmLabel={t("projects.fleet.confirmDeleteRemoteBtn")}
        disabled={!canDelete || !deleteTarget || confirmText.trim() !== deleteTarget.repo.name_with_owner}
        busy={Boolean(deleteTarget && busyKey === `ghdel:${deleteTarget.repo.name_with_owner}`)}
        error={deleteError}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (!deleteTarget || !canDelete) return;
          const repoName = deleteTarget.repo.name_with_owner;
          setBusyKey(`ghdel:${repoName}`);
          setDeleteError(null);
          void berthApi.mutateRemoteGitHubRepo(repoName, "delete", confirmText.trim())
            .then(() => { projectsStore.removeGitHubRepoState(repoName); setDeleteTarget(null); feedbackStore.showToast(t("projects.fleet.toastDeletedRemote", { repo: repoName })); })
            .catch((e) => setDeleteError(classifyError(e as Error)))
            .finally(() => setBusyKey(null));
        }}
      >
        {!canDelete ? (
          <GitHubDeviceAuth purpose={projectsStore.githubAuth?.state === "authorized" ? "delete_scope" : "login"} session={projectsStore.githubAuth?.device_flow}
            idleText={projectsStore.githubAuth?.state === "authorized" ? t("projects.v2.idleDeleteScopeShort") : t("projects.fleet.idleLoginScope")}
            startLabel={t("projects.fleet.startAuthBtn")} onStart={() => projectsStore.startGitHubDeviceAuth(projectsStore.githubAuth?.state === "authorized" ? "delete_scope" : "login")} onCancel={projectsStore.cancelGitHubDeviceAuth} onAuthorized={() => void projectsStore.refreshGitHubAuth()} />
        ) : null}
        {canDelete ? <TextField aria-label={t("projects.v2.deleteConfirmAria")} value={confirmText} onChange={(event) => setConfirmText(event.target.value)} placeholder={deleteTarget?.repo.name_with_owner} /> : null}
      </ConfirmDialog>
    </EdgeView>
  );
}
