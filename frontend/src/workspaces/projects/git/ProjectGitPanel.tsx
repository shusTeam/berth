import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { GitBranchInfo, GitCommitNode, GitFileDiffResult, GitStashEntry, GitWorkspace, WorktreeInfo } from "../../../api/types";
import { useFeedback } from "../../../state/feedback";
import { usePlugins } from "../../../state/plugins";
import { useProjects } from "../../../state/projects";
import { ActionButton, IconButton, Pressable } from "../../../ui/buttons";
import { Toolbar, ToolbarSpacer } from "../../../ui/data";
import { Disclosure, SegmentedPicker } from "../../../ui/form";
import { ConfirmDialog, EmptyState, FeedbackBanner, OperationErrors, SkeletonPanel, Tooltip } from "../../../ui/overlays";
import { PluginActionSlot } from "../../../features/plugins/PluginActionSlot";
import { StatusBadge, TagPill } from "../../../ui/readouts";
import { useOperations } from "../../../state/operations";
import { GitBranchesSection } from "./GitBranchesSection";
import { GitHistorySection } from "./GitHistorySection";
import { GitStashesSection } from "./GitStashesSection";
import { GitStatusSection } from "./GitStatusSection";
import { GitWorktreesSection } from "./GitWorktreesSection";
import type { GitPanelController, GitSection } from "./types";
import { useI18n } from "../../../i18n";

const GRAPH_PAGE_SIZE = 60;

function SidebarItem({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean;
  label: string;
  count?: number | string;
  onClick: () => void;
}) {
  return (
    <Pressable className="pj-git-side-item" data-active={active ? "true" : undefined}
      onClick={onClick}>
      <span className="pj-git-side-label">{label}</span>
      {count !== undefined && count !== "" ? <span className="pj-git-side-count tabular-nums">{count}</span> : null}
    </Pressable>
  );
}

export function ProjectGitPanel({
  projectId,
  projectName,
  path,
  flat = false,
  detached = false,
  hidePopout = false,
  branch,
  ahead,
  behind,
  onChanged,
}: {
  projectId?: string;
  projectName?: string;
  path: string;
  flat?: boolean;
  detached?: boolean;
  hidePopout?: boolean;
  branch?: string;
  ahead?: number;
  behind?: number;
  onChanged: () => Promise<void>;
}) {
  const projectsStore = useProjects();
  const pluginsStore = usePlugins();
  const feedbackStore = useFeedback();
  const { t } = useI18n();
  const { cacheGitWorkspace } = projectsStore;
  const cached = projectsStore.gitWorkspaceCache[path] ?? null;
  const [open, setOpen] = useState(flat || detached);
  const [section, setSection] = useState<GitSection>("status");
  const [graphScope, setGraphScope] = useState<"all" | "current">("all");
  const [state, setState] = useState<GitWorkspace | null>(cached);
  const [readError, setReadError] = useState<StructuredUIError | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});

  const [selectedFile, setSelectedFile] = useState<{ path: string; staged: boolean } | null>(null);
  const [fileDiff, setFileDiff] = useState<GitFileDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const diffReqRef = useRef(0);
  const [discardTarget, setDiscardTarget] = useState<string | null>(null);

  const [graphNodes, setGraphNodes] = useState<GitCommitNode[]>([]);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphLoadingMore, setGraphLoadingMore] = useState(false);
  const [hasMoreGraph, setHasMoreGraph] = useState(true);
  const [graphError, setGraphError] = useState<StructuredUIError | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);

  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [wtLoading, setWtLoading] = useState(false);
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const [stashes, setStashes] = useState<GitStashEntry[]>([]);

  const operations = useOperations();
  const worktreeKey = projectId || path;

  const loadGitGraph = useCallback(async () => {
    if (!path) return;
    setGraphLoading(true);
    setGraphError(null);
    try {
      const targetBranch = graphScope === "all" ? "" : (branch || state?.branch || "");
      const nodes = await berthApi.getProjectGitGraph(path, targetBranch, GRAPH_PAGE_SIZE, 0);
      const safe = Array.isArray(nodes) ? nodes : [];
      setGraphNodes(safe);
      setHasMoreGraph(safe.length >= GRAPH_PAGE_SIZE);
    } catch (cause) {
      setGraphError(classifyError(cause as Error));
    } finally {
      setGraphLoading(false);
    }
  }, [path, graphScope, branch, state?.branch]);

  const loadMoreGitGraph = useCallback(async () => {
    if (!path || graphLoadingMore || !hasMoreGraph) return;
    setGraphLoadingMore(true);
    try {
      const targetBranch = graphScope === "all" ? "" : (branch || state?.branch || "");
      const next = await berthApi.getProjectGitGraph(path, targetBranch, GRAPH_PAGE_SIZE, graphNodes.length);
      const safe = Array.isArray(next) ? next : [];
      setGraphNodes((cur) => {
        const seen = new Set(cur.map((n) => n.hash));
        const merged = [...cur];
        for (const node of safe) {
          if (!seen.has(node.hash)) {
            seen.add(node.hash);
            merged.push(node);
          }
        }
        return merged;
      });
      setHasMoreGraph(safe.length >= GRAPH_PAGE_SIZE);
    } catch (cause) {
      setGraphError(classifyError(cause as Error));
      setHasMoreGraph(false);
    } finally {
      setGraphLoadingMore(false);
    }
  }, [path, graphLoadingMore, hasMoreGraph, graphScope, branch, state?.branch, graphNodes.length]);

  const loadWorktrees = useCallback(async () => {
    if (!worktreeKey) return;
    setWtLoading(true);
    try {
      const list = await berthApi.listProjectWorktrees(worktreeKey);
      setWorktrees(Array.isArray(list) ? list : []);
    } catch (cause) {
      setReadError(classifyError(cause as Error));
    } finally {
      setWtLoading(false);
    }
  }, [worktreeKey]);

  const loadBranches = useCallback(async () => {
    if (!path) return;
    try {
      const list = await berthApi.listGitBranches(path);
      setBranches(Array.isArray(list) ? list : []);
    } catch (cause) {
      setReadError(classifyError(cause as Error));
    }
  }, [path]);

  const loadStashes = useCallback(async () => {
    if (!path) return;
    try {
      const list = await berthApi.listGitStashes(path);
      setStashes(Array.isArray(list) ? list : []);
    } catch (cause) {
      setReadError(classifyError(cause as Error));
    }
  }, [path]);

  const loadFileDiff = useCallback((relPath: string, staged: boolean) => {
    setSelectedFile({ path: relPath, staged });
    setDiffLoading(true);
    const reqId = ++diffReqRef.current;
    void berthApi
      .getGitFileDiff(path, relPath, staged)
      .then((res) => {
        if (diffReqRef.current === reqId) setFileDiff(res);
      })
      .catch((cause) => {
        if (diffReqRef.current === reqId) setReadError(classifyError(cause as Error));
      })
      .finally(() => {
        if (diffReqRef.current === reqId) setDiffLoading(false);
      });
  }, [path]);

  useEffect(() => {
    if (!open && !flat && !detached) return;
    let active = true;
    void berthApi
      .inspectGitWorkspace(path)
      .then((result) => {
        if (active) {
          setState(result);
          cacheGitWorkspace(path, result);
          setReadError(null);
        }
      })
      .catch((cause) => {
        if (active) setReadError(classifyError(cause as Error));
      });
    return () => {
      active = false;
    };
  }, [open, flat, detached, path, cacheGitWorkspace]);

  useEffect(() => {
    if ((!open && !flat && !detached) || !state?.is_git_repo) return;
    void loadBranches();
    void loadWorktrees();
    void loadStashes();
    void loadGitGraph();
  }, [open, flat, detached, state?.is_git_repo, loadBranches, loadWorktrees, loadStashes, loadGitGraph]);

  const busy = Object.values(operations.states).some((item) => item.pending);
  const run = (key: string, action: () => Promise<string>) => {
    setResults((current) => ({ ...current, [key]: "" }));
    return operations.run(key, async () => {
      const result = await action();
      if (result) {
        setResults((current) => ({ ...current, [key]: result }));
        feedbackStore.showToast(result);
      }
      const next = await berthApi.inspectGitWorkspace(path);
      setState(next);
      projectsStore.cacheGitWorkspace(path, next);
      setReadError(null);
      if (selectedFile) loadFileDiff(selectedFile.path, selectedFile.staged);
      await Promise.all([loadGitGraph(), loadBranches(), loadWorktrees(), loadStashes()]);
    });
  };
  const pending = (key: string) => operations.states[key]?.pending;
  const outcome = (key: string) => (
    <>
      <FeedbackBanner
        error={results[key] ? { kind: "success", message: results[key] } : null}
        onDismiss={() => setResults((current) => ({ ...current, [key]: "" }))}
      />
      <OperationErrors states={operations.states} keys={[key]} onDismiss={operations.dismiss} />
    </>
  );

  const editorPluginActions = pluginsStore.activeMenuActions("project").filter((item) => item.plugin.category === "editor");
  const changedFiles = useMemo(() => state?.changed_files ?? [], [state?.changed_files]);
  const stagedFiles = useMemo(
    () => changedFiles.filter((file) => Boolean(file.index_status && file.index_status !== "?" && file.index_status !== ".")),
    [changedFiles],
  );
  const unstagedFiles = useMemo(
    () => changedFiles.filter((file) => file.index_status === "?" || file.worktree_status === "?" || Boolean(file.worktree_status && file.worktree_status !== ".")),
    [changedFiles],
  );
  const changedCount = changedFiles.length;
  const unmanagedWtCount = worktrees.filter((wt) => !wt.is_main && !wt.managed).length;
  const localBranches = useMemo(() => branches.filter((item) => !item.is_remote), [branches]);
  const remoteBranches = useMemo(() => branches.filter((item) => item.is_remote && item.name.includes("/") && !item.name.endsWith("/HEAD")), [branches]);

  const openFileInEditor = (rel: string) => {
    const sep = path.includes("\\") ? "\\" : "/";
    const fullFile = path.replace(/[\\/]+$/, "") + sep + rel.replace(/[\\/]+/g, sep);
    if (editorPluginActions[0]) {
      void pluginsStore
        .invokePluginAction(editorPluginActions[0].plugin.id, editorPluginActions[0].action.id, { path: fullFile, file: fullFile })
        .catch((e) => setReadError(classifyError(e as Error)));
    } else {
      void pluginsStore.openWithWinc(fullFile).catch((e) => setReadError(classifyError(e as Error)));
    }
  };

  const ctl: GitPanelController = {
    path,
    projectId,
    projectName,
    state,
    section,
    setSection,
    changedFiles,
    stagedFiles,
    unstagedFiles,
    changedCount,
    branches,
    localBranches,
    remoteBranches,
    worktrees,
    stashes,
    graphNodes,
    graphError,
    setGraphError,
    graphLoading,
    graphLoadingMore,
    hasMoreGraph,
    loadMoreGitGraph,
    selectedHash,
    setSelectedHash,
    selectedFile,
    fileDiff,
    diffLoading,
    loadFileDiff,
    setSelectedFile,
    setFileDiff,
    run,
    pending,
    busy,
    operations,
    outcome,
    onChanged,
    openFileInEditor,
    worktreeKey,
    wtLoading,
    loadWorktrees,
    setReadError,
  };

  const renderWorkbenchBody = () => {
    if (!state && !readError) return <SkeletonPanel variant="git-workbench" detached={detached} />;
    if (state && !state.is_git_repo) return <EmptyState summary={t("projects.git.notGitRepo")} />;
    if (!state) return <FeedbackBanner error={readError} onDismiss={() => setReadError(null)} />;

    const activeBranch = branch || state.branch || "";
    return (
      <div className="pj-git-frame" data-detached={detached ? "true" : undefined}>
        <Toolbar ariaLabel={t("projects.v2.gitWorkbenchToolbarAria")}>
          {activeBranch ? <TagPill tone="accent" label={activeBranch} title={t("projects.git.branchPathTip", { branch: activeBranch, path })} /> : null}
          {changedCount > 0 ? (
            <TagPill tone="neutral" label={t("projects.git.changedCountTag", { count: changedCount })} title={t("projects.git.changedCountTip", { staged: stagedFiles.length, unstaged: unstagedFiles.length })} />
          ) : (
            <StatusBadge tone="ok" label={t("projects.git.cleanBadge")} tooltip={t("projects.git.cleanTooltip")} />
          )}
          {unmanagedWtCount > 0 ? <StatusBadge tone="warn" label={t("projects.git.wildWorktreeBadge", { count: unmanagedWtCount })} tooltip={t("projects.git.wildWorktreeTip", { count: unmanagedWtCount })} /> : null}
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("projects.v2.syncStatusLabel")} className="pj-git-sync">
            <Tooltip label={ahead || behind ? t("projects.git.aheadBehindTip", { ahead: ahead ?? 0, behind: behind ?? 0 }) : t("projects.git.syncedTip")}>
              <span className="pj-note tabular-nums">{ahead || behind ? t("projects.git.aheadBehindLabel", { ahead: ahead ?? 0, behind: behind ?? 0 }) : t("projects.git.syncedLabel")}</span>
            </Tooltip>
          </span>
          <ToolbarSpacer />
          {section === "history" ? (
            <SegmentedPicker size="sm" ariaLabel={t("projects.git.graphScopeAria")} value={graphScope} onChange={setGraphScope}
              options={[{ value: "all", label: t("projects.git.graphScopeAll") }, { value: "current", label: t("projects.git.graphScopeCurrent") }]} />
          ) : null}
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("projects.v2.gitPluginsLabel")}>
            <PluginActionSlot menu="git" args={{ path, project_id: projectId ?? "", branch: activeBranch }} onError={setReadError} />
          </span>
          <ActionButton size="sm" variant="secondary" title={behind ? t("projects.git.pullTipBehind", { behind }) : t("projects.git.pullTipDefault")}
            busy={pending("pull")} disabled={busy && !pending("pull")} disabledReason={busy && !pending("pull") ? t("projects.git.busyReason") : undefined}
            onClick={() => void run("pull", async () => {
              const result = await berthApi.syncProjectGit(path, "pull");
              await onChanged();
              return result || t("projects.git.toastPulled");
            })}>
            {t("projects.git.pullBtn")}
          </ActionButton>
          <ActionButton size="sm" variant={changedCount === 0 && (ahead ?? 0) > 0 ? "primary" : "secondary"}
            title={(ahead ?? 0) > 0 ? t("projects.git.pushTipAhead", { ahead: ahead ?? 0 }) : t("projects.git.pushTipDefault")}
            busy={pending("push")} disabled={busy && !pending("push")} disabledReason={busy && !pending("push") ? t("projects.git.busyReason") : undefined}
            onClick={() => void run("push", async () => {
              const result = await berthApi.syncProjectGit(path, "push");
              await onChanged();
              return result || t("projects.git.toastPushed");
            })}>
            {t("projects.git.pushBtn")}
          </ActionButton>
          {!detached && !hidePopout ? (
            <span data-toolbar-overflow="secondary" data-toolbar-label={t("projects.git.detachedBtn")}>
              <ActionButton size="sm" variant="ghost" icon="external" title={t("projects.git.openGitWindowTip", { name: projectName || projectId || path })}
                onClick={() => void berthApi.openGitWorkbenchWindow(projectId ?? "", path, activeBranch, projectName || projectId || path).catch((e) => {
                  const err = classifyError(e as Error);
                  setReadError(err);
                  feedbackStore.showToast(t("projects.git.toastOpenGitFailed", { message: err.message }));
                })}>
                {t("projects.git.detachedBtn")}
              </ActionButton>
            </span>
          ) : null}
          <IconButton icon="refresh" label={t("projects.git.refreshStatusLabel")} busy={pending("refresh")} onClick={() => void run("refresh", async () => "")} />
        </Toolbar>

        {readError ? <FeedbackBanner error={readError} onDismiss={() => setReadError(null)} /> : null}

        <div className="pj-git-compact-nav">
          <SegmentedPicker size="sm" ariaLabel={t("projects.v2.repoSectionSwitchAria")} value={section} onChange={setSection}
            options={[
              { value: "status", label: t("projects.git.sideWorkingCopy"), count: changedCount },
              { value: "history", label: t("projects.v2.tabHistory"), count: graphNodes.length },
              { value: "branches", label: t("projects.v2.colBranch"), count: localBranches.length },
              { value: "worktrees", label: t("projects.actions.worktreeFallback"), count: worktrees.length },
              { value: "stashes", label: t("projects.v2.tabStashes"), count: stashes.length },
            ]} />
        </div>

        <div className="pj-git-body">
          <aside className="pj-git-sidebar" aria-label={t("projects.git.sidebarAria")}>
            <div className="pj-git-side-group">
              <div className="pj-git-side-head"><span>{t("projects.git.sideGroupWorkspace")}</span></div>
              <SidebarItem active={section === "status"} label={t("projects.git.sideWorkingCopy")} count={changedCount || undefined} onClick={() => setSection("status")} />
              <SidebarItem active={section === "history"} label={t("projects.git.sideHistory")} count={graphNodes.length || undefined} onClick={() => setSection("history")} />
            </div>
            <div className="pj-git-side-group">
              <div className="pj-git-side-head">
                <span>{t("projects.git.sideBranches", { count: localBranches.length })}</span>
                <ActionButton size="sm" variant="ghost" onClick={() => setSection("branches")}>{t("projects.git.manageBtn")}</ActionButton>
              </div>
              {localBranches.slice(0, 8).map((item) => (
                <SidebarItem
                  key={item.name}
                  active={section === "branches" && item.is_current}
                  label={item.name}
                  count={item.is_current ? "HEAD" : undefined}
                  onClick={() => {
                    if (item.is_current) {
                      setSection("history");
                    } else {
                      void run(`checkout:${item.name}`, async () => {
                        await berthApi.checkoutGitBranch(path, item.name, false, "");
                        await onChanged();
                        return t("projects.git.toastCheckedOut", { name: item.name });
                      });
                    }
                  }}
                />
              ))}
            </div>
            <div className="pj-git-side-group">
              <div className="pj-git-side-head">
                <span>{t("projects.git.sideWorktrees", { count: worktrees.length })}</span>
                <ActionButton size="sm" variant="ghost" onClick={() => setSection("worktrees")}>{t("projects.git.manageBtn")}</ActionButton>
              </div>
              {worktrees.slice(0, 5).map((wt) => (
                <SidebarItem key={wt.path} active={section === "worktrees"} label={wt.is_main ? t("projects.git.mainWorkspace") : wt.slug} count={!wt.is_main && wt.slot > 0 ? `#${wt.slot}` : undefined} onClick={() => setSection("worktrees")} />
              ))}
            </div>
            <div className="pj-git-side-group">
              <div className="pj-git-side-head"><span>{t("projects.git.sideStashes", { count: stashes.length })}</span></div>
              <SidebarItem active={section === "stashes"} label={t("projects.git.allStashes")} count={stashes.length || undefined} onClick={() => setSection("stashes")} />
            </div>
          </aside>

          <section className="pj-git-main">
            {section === "status" ? <GitStatusSection ctl={ctl} onDiscard={setDiscardTarget} /> : null}
            {section === "history" ? <GitHistorySection ctl={ctl} /> : null}
            {section === "worktrees" ? <GitWorktreesSection ctl={ctl} /> : null}
            {section === "branches" ? <GitBranchesSection ctl={ctl} /> : null}
            {section === "stashes" ? <GitStashesSection ctl={ctl} /> : null}
          </section>
        </div>
      </div>
    );
  };

  const dialogs = (
    <ConfirmDialog
      open={Boolean(discardTarget)}
      danger
      title={t("projects.git.discardDialogTitle")}
      items={discardTarget ? [discardTarget] : []}
      consequence={t("projects.git.discardDialogConsequence")}
      confirmLabel={t("projects.git.discardDialogConfirm")}
      onCancel={() => setDiscardTarget(null)}
      onConfirm={() => {
        if (!discardTarget) return;
        const target = discardTarget;
        setDiscardTarget(null);
        void run(`discard:${target}`, async () => {
          await berthApi.discardGitFiles(path, [target]);
          if (selectedFile?.path === target) {
            setSelectedFile(null);
            setFileDiff(null);
          }
          await onChanged();
          return t("projects.git.toastDiscarded", { path: target });
        });
      }}
    />
  );

  if (flat || detached) {
    return <>{renderWorkbenchBody()}{dialogs}</>;
  }

  return (
    <>
      <Disclosure title={t("projects.git.panelDisclosureTitle")} onOpenChange={setOpen}>
        {renderWorkbenchBody()}
      </Disclosure>
      {dialogs}
    </>
  );
}
