import { berthApi, classifyError } from "../../../api/client";
import { EmptyState, FeedbackBanner, SkeletonPanel } from "../../../ui/overlays";
import { PluginHint } from "../../../features/plugins/PluginHint";
import { ProjectDatabasePanel } from "../database/ProjectDatabasePanel";
import { IconTile, InlineCollapse } from "../../../ui/data";
import { CompactWindowBar } from "../../../ui/shell";
import { ActionButton } from "../../../ui/buttons";
import { StatusBadge } from "../../../ui/readouts";
import { ProjectActions } from "../actions/ProjectActions";
import type { ProjectWindowTab } from "./windowUtils";
import { ProjectGitPanel } from "../git/ProjectGitPanel";
import { useProjectWindowController } from "./useProjectWindowController";
import { ServicesTab } from "./ServicesTab";
import { ReleaseTab } from "./ReleaseTab";
import { ConfigTab } from "./ConfigTab";
import { useI18n } from "../../../i18n";

/**
 * 统一项目操作台（右侧上下文具体操作区 & 独立项目工作台窗口 `/?view=project&id=...&tab=...`）：
 * `embedded === true` 时作为主窗口右侧具体操作面板内嵌呈现；
 * `embedded === false` 时保留独立窗口 `CompactWindowBar` 与高分屏分栏布局。
 */
export function ProjectWindowApp({
  projectId,
  initialTab,
  initialTitle,
  embedded = false,
  onTabChange,
}: {
  projectId: string;
  initialTab?: string | null;
  initialTitle?: string | null;
  embedded?: boolean;
  onTabChange?: (tab: ProjectWindowTab) => void;
}) {
  const { t } = useI18n();
  const ctx = useProjectWindowController({ projectId, initialTab, initialTitle, embedded, onTabChange });
  const {
    navStore, projectsStore, feedbackStore, tab, localError, setLocalError, savingEditor,
    openerMenuOpen, setOpenerMenuOpen, editors, terminals, defaultEditorId, chosenEditor,
    dbPluginCap, dbPluginReady, setProjectEditorAndOpen, dotTone, title, isFullHeightTab, tabSwitcher,
    headerActions, project,
  } = ctx;


  return (
    <main className={embedded ? "pj-stack" : "pj-window"}>
      {embedded ? (
        <div className="pj-expand-bar">
          {tabSwitcher}
          {headerActions ? <div className="pj-row">{headerActions}</div> : null}
        </div>
      ) : (
        <CompactWindowBar
          leading={<IconTile icon="fleet" iconSrc={project?.logo_data_url} dotTone={dotTone} />}
          title={title}
          tag={
            project?.git.branch ? (
              <StatusBadge
                tone="info"
                label={project.git.branch}
                tooltip={t("projects.fleet.branchDirTip", { branch: project.git.branch, path: project.local_path })}
              />
            ) : undefined
          }
          center={tabSwitcher}
          dockBackTarget={{
            workspace: "projects",
            entity_type: "project",
            entity_id: projectId,
            tab,
            title,
          }}
          actions={headerActions}
        />
      )}

      <div className={embedded ? "pj-stack" : "pj-window-body"} data-layout={isFullHeightTab ? "workbench" : undefined}>
        <FeedbackBanner error={localError ?? feedbackStore.readErrors.fleet ?? null} onDismiss={() => setLocalError(null)} />

        {project ? (
          <InlineCollapse open={openerMenuOpen} variant="sunken">
              <div className="pj-groove-row">
                <div className="pj-row">
                  <span className="pj-note">{t("projects.fleet.editorFallback")}</span>
                  {editors.map((ed) => (
                    <ActionButton
                      key={ed.id}
                      size="sm"
                      variant={ed.id === chosenEditor ? "secondary" : "ghost"}
                      disabled={savingEditor}
                      onClick={() => setProjectEditorAndOpen(project, ed.id, ed.label, true)}
                    >
                      {ed.label}
                      {ed.id === defaultEditorId ? t("projects.window.defaultSuffix") : ""}
                    </ActionButton>
                  ))}
                  {terminals.length > 0 ? <span className="pj-note">{t("projects.window.terminalLabel")}</span> : null}
                  {terminals.map((term) => (
                    <ActionButton
                      key={term.id}
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void berthApi
                          .launchOpener(term.id, project.id, project.local_path)
                          .then(() => {
                            setOpenerMenuOpen(false);
                            feedbackStore.showToast(t("projects.window.toastOpenedInTerm", { term: term.label, name: project.name }));
                          })
                          .catch((e) => setLocalError(classifyError(e as Error)))
                      }
                    >
                      {term.label}
                    </ActionButton>
                  ))}
                </div>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={() => navStore.navigate({ workspace: "plugins", pluginsTab: "openers" })}
                >
                  {t("projects.window.manageOpeners")}
                </ActionButton>
              </div>
          </InlineCollapse>
        ) : null}

        {!project ? (
          projectsStore.fleet ? (
            <EmptyState summary={t("projects.window.notFound", { id: projectId })} />
          ) : (
            <SkeletonPanel
              variant={
                tab === "git"
                  ? "git-workbench"
                  : tab === "dbview"
                    ? "db-workbench"
                    : tab === "config"
                      ? "form-card"
                      : "table"
              }
              rows={4}
              detached={!embedded}
            />
          )
        ) : (
          <div key={tab} className="pj-stack pj-pane-stage">
            {tab === "services" ? (
              <ServicesTab ctx={ctx} embedded={embedded} />
            ) : null}

            {tab === "git" ? (
              <ProjectGitPanel
                projectId={project.id}
                projectName={project.name}
                path={project.local_path}
                branch={project.git.branch}
                ahead={project.git.ahead_count}
                behind={project.git.behind_count}
                flat
                detached={!embedded}
                hidePopout={embedded}
                onChanged={() => projectsStore.refreshFleet(true)}
              />
            ) : null}

            {tab === "actions" ? (
              <div className={embedded ? "pj-stack" : "pj-tab-scroll"}>
                <ProjectActions
                  project={project.id}
                  path={project.local_path}
                  registered={project.imported}
                  flat
                  agents={(projectsStore.fleet?.agents ?? []).map((a) => ({ id: a.id, label: a.label }))}
                />
              </div>
            ) : null}

            {tab === "release" ? (
              <ReleaseTab ctx={ctx} embedded={embedded} />
            ) : null}

            {tab === "config" ? (
              <ConfigTab ctx={ctx} embedded={embedded} />
            ) : null}

            {tab === "dbview" ? (
              dbPluginReady ? (
                <ProjectDatabasePanel
                  projectId={project.id}
                  projectDir={project.local_path}
                  projectName={project.name}
                  detached={!embedded}
                  hidePopout={embedded}
                />
              ) : dbPluginCap.state === "unknown" ? (
                <SkeletonPanel variant="db-workbench" rows={3} detached={!embedded} />
              ) : (
                <PluginHint pluginId="dbview" feature={t("projects.window.dbPluginFeature")} />
              )
            ) : null}
          </div>
        )}
      </div>
    </main>
  );
}
