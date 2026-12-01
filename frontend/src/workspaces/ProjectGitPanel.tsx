import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  GitBranchInfo,
  GitCommitNode,
  GitFileDiffResult,
  GitStashEntry,
  GitWorkspace,
  WorktreeInfo,
} from "../api/types";
import { useBerthStore } from "../state/BerthStore";
import { GitCommitViewer } from "../ui/GitCommitViewer";
import { GitDiffView } from "../ui/GitDiffView";
import { PluginActionSlot } from "../ui/PluginActionSlot";
import { VirtualList } from "../ui/VirtualList";
import { Checkbox, Disclosure, IconTile, ListRow, TextField } from "../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  IconButton,
  OperationErrors,
  PathChip,
  RelativeTime,
  SegmentedPicker,
  SkeletonPanel,
  StatusBadge,
  SurfacePanel,
  TagPill,
  Tooltip,
} from "../ui/primitives";
import { useOperations } from "../ui/useOperations";

const GRAPH_LANE_COLORS = [
  "var(--chart-blue)",
  "var(--chart-green)",
  "var(--chart-indigo)",
  "var(--chart-teal)",
  "var(--chart-orange)",
];

function laneColor(lane: number): string {
  return GRAPH_LANE_COLORS[lane % GRAPH_LANE_COLORS.length];
}

interface GraphRowLayout {
  node: GitCommitNode;
  col: number;
  color: string;
  isRoot: boolean;
  passThrough: number[];
  incoming: number[];
  outgoing: number[];
  maxCols: number;
}

export function buildGitGraphLayout(nodes: GitCommitNode[]): GraphRowLayout[] {
  const lanes: (string | null)[] = [];
  const rawRows: Omit<GraphRowLayout, "maxCols">[] = [];
  let maxCols = 1;

  for (const node of nodes) {
    const incoming: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] === node.hash) incoming.push(i);
    }

    let col = incoming.length > 0 ? incoming[0] : -1;
    if (col === -1) {
      col = lanes.indexOf(null);
      if (col === -1) {
        col = lanes.length;
        lanes.push(null);
      }
    }

    const passThrough: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] !== null && lanes[i] !== node.hash) {
        passThrough.push(i);
      }
    }

    for (const idx of incoming) {
      lanes[idx] = null;
    }

    const outgoing: number[] = [];
    const parents = node.parents ?? [];
    parents.forEach((parentHash, pIdx) => {
      const existing = lanes.indexOf(parentHash);
      if (pIdx === 0 && existing === -1 && lanes[col] === null) {
        lanes[col] = parentHash;
        outgoing.push(col);
        return;
      }
      if (existing !== -1) {
        outgoing.push(existing);
        return;
      }
      let slot = lanes.indexOf(null);
      if (slot === -1) {
        slot = lanes.length;
        lanes.push(parentHash);
      } else {
        lanes[slot] = parentHash;
      }
      outgoing.push(slot);
    });

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
    }

    const localMax = Math.max(
      col + 1,
      ...passThrough.map((l) => l + 1),
      ...incoming.map((l) => l + 1),
      ...outgoing.map((l) => l + 1),
      1,
    );
    if (localMax > maxCols) maxCols = localMax;

    rawRows.push({
      node,
      col,
      color: laneColor(col),
      isRoot: parents.length === 0,
      passThrough,
      incoming,
      outgoing,
    });
  }

  return rawRows.map((row) => ({ ...row, maxCols }));
}

function splitFilePath(relPath: string): { base: string; dir: string } {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { base: norm, dir: "" };
  return { base: norm.slice(idx + 1), dir: norm.slice(0, idx) };
}

function compactFileStatus(
  indexStatus: string,
  worktreeStatus: string,
): { code: string; tone: "ok" | "warn" | "danger" | "info" | "neutral"; title: string } {
  const idx = indexStatus.trim();
  const wt = worktreeStatus.trim();
  if (idx === "?" || wt === "?") return { code: "?", tone: "info", title: "未跟踪新文件" };
  if (idx === "A") return { code: "A", tone: "ok", title: "新增已暂存" };
  if (idx === "D" || wt === "D") return { code: "D", tone: "danger", title: "已删除" };
  if (idx === "R") return { code: "R", tone: "info", title: "重命名" };
  if (idx === "M" && !wt) return { code: "M", tone: "ok", title: "修改已暂存" };
  return { code: wt || idx || "M", tone: "warn", title: "已修改" };
}

type GitSection = "status" | "history" | "worktrees" | "branches" | "stashes";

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
  const store = useBerthStore();
  const { cacheGitWorkspace } = store;
  const cached = store.gitWorkspaceCache[path] ?? null;
  const [open, setOpen] = useState(flat || detached);
  const [section, setSection] = useState<GitSection>("status");
  const [graphScope, setGraphScope] = useState<"all" | "current">("all");
  const [state, setState] = useState<GitWorkspace | null>(cached);
  const [readError, setReadError] = useState<StructuredUIError | null>(null);
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [results, setResults] = useState<Record<string, string>>({});

  // 实时文件 Diff
  const [selectedFile, setSelectedFile] = useState<{ path: string; staged: boolean } | null>(null);
  const [fileDiff, setFileDiff] = useState<GitFileDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const diffReqRef = useRef(0);
  const [discardTarget, setDiscardTarget] = useState<string | null>(null);

  // 多分支提交图谱（原生常驻 + 虚拟滚动分页无限加载）
  const GRAPH_PAGE_SIZE = 60;
  const [graphNodes, setGraphNodes] = useState<GitCommitNode[]>([]);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphLoadingMore, setGraphLoadingMore] = useState(false);
  const [hasMoreGraph, setHasMoreGraph] = useState(true);
  const [graphError, setGraphError] = useState<StructuredUIError | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);

  // 受管 Worktrees
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [wtLoading, setWtLoading] = useState(false);
  const [newWtBranch, setNewWtBranch] = useState("");
  const [newWtSlug, setNewWtSlug] = useState("");
  const [newWtCreateBranch, setNewWtCreateBranch] = useState(true);
  const [removeWtTarget, setRemoveWtTarget] = useState<WorktreeInfo | null>(null);
  const [removeWtDeleteBranch, setRemoveWtDeleteBranch] = useState(false);
  const [removeWtForce, setRemoveWtForce] = useState(false);

  // 分支与贮藏
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const [newBranchName, setNewBranchName] = useState("");
  const [stashes, setStashes] = useState<GitStashEntry[]>([]);
  const [stashMessage, setStashMessage] = useState("");
  const [stashUntracked, setStashUntracked] = useState(true);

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
        for (const n of safe) {
          if (!seen.has(n.hash)) {
            seen.add(n.hash);
            merged.push(n);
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

  const loadFileDiff = useCallback(
    (relPath: string, staged: boolean) => {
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
    },
    [path],
  );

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
        if (active) setReadError(classifyError(cause));
      });
    return () => {
      active = false;
    };
  }, [open, flat, detached, path, cacheGitWorkspace]);

  // 初始同步拉取分支、工作树、贮藏与全分支提交图谱，支撑 Sourcetree 左侧实体树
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
        store.showToast(result);
      }
      const next = await berthApi.inspectGitWorkspace(path);
      setState(next);
      store.cacheGitWorkspace(path, next);
      setReadError(null);
      if (selectedFile) {
        loadFileDiff(selectedFile.path, selectedFile.staged);
      }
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

  const editorPluginActions = store.activeMenuActions("project").filter((x) => x.plugin.category === "editor");
  const changedFiles = state?.changed_files ?? [];
  const stagedFiles = useMemo(
    () => changedFiles.filter((f) => Boolean(f.index_status && f.index_status !== "?" && f.index_status !== ".")),
    [changedFiles],
  );
  const unstagedFiles = useMemo(
    () =>
      changedFiles.filter(
        (f) => f.index_status === "?" || f.worktree_status === "?" || Boolean(f.worktree_status && f.worktree_status !== "."),
      ),
    [changedFiles],
  );
  const changedCount = changedFiles.length;
  const unmanagedWtCount = worktrees.filter((w) => !w.is_main && !w.managed).length;
  const graphLayout = useMemo(() => buildGitGraphLayout(graphNodes), [graphNodes]);
  const selectedNode = useMemo(
    () => graphNodes.find((n) => n.hash === selectedHash) ?? null,
    [graphNodes, selectedHash],
  );
  const localBranches = useMemo(() => branches.filter((b) => !b.is_remote), [branches]);
  const remoteBranches = useMemo(
    () => branches.filter((b) => b.is_remote && b.name.includes("/") && !b.name.endsWith("/HEAD")),
    [branches],
  );

  const openFileInEditor = (rel: string) => {
    const sep = path.includes("\\") ? "\\" : "/";
    const fullFile = path.replace(/[\\/]+$/, "") + sep + rel.replace(/[\\/]+/g, sep);
    if (editorPluginActions[0]) {
      void store
        .invokePluginAction(editorPluginActions[0].plugin.id, editorPluginActions[0].action.id, {
          path: fullFile,
          file: fullFile,
        })
        .catch((e) => setReadError(classifyError(e as Error)));
    } else {
      void store.openWithWinc(fullFile).catch((e) => setReadError(classifyError(e as Error)));
    }
  };

  const renderFileRow = (file: NonNullable<GitWorkspace["changed_files"]>[number], isStaged: boolean) => {
    const st = compactFileStatus(isStaged ? file.index_status : "", isStaged ? "" : file.worktree_status || file.index_status);
    const active = selectedFile !== null && selectedFile.path === file.path && selectedFile.staged === isStaged;
    const { base, dir } = splitFilePath(file.path);
    return (
      <div
        key={`${isStaged ? "s" : "u"}:${file.path}`}
        className="st-file-row"
        data-selected={active ? "true" : undefined}
      >
        <Checkbox
          label={isStaged ? `取消暂存 ${file.path}` : `暂存 ${file.path}`}
          checked={isStaged}
          onChange={() =>
            void run(`${isStaged ? "unstage" : "stage"}:${file.path}`, async () => {
              if (isStaged) {
                await berthApi.unstageGitFiles(path, [file.path]);
              } else {
                await berthApi.stageGitFiles(path, [file.path]);
              }
              return "";
            })
          }
        />
        <Tooltip label={st.title}>
          <span className="st-status-code" data-tone={st.tone}>
            {st.code}
          </span>
        </Tooltip>
        <Tooltip label={file.original_path ? `${file.original_path} → ${file.path}` : file.path}>
          <button
            type="button"
            className="st-file-name-btn ctrl-focus"
            onClick={() => loadFileDiff(file.path, isStaged)}
          >
            <span className="st-file-base">{base}</span>
            {dir ? <span className="st-file-dir">{dir}</span> : null}
          </button>
        </Tooltip>
        <span className="st-file-actions">
          {!isStaged ? (
            <IconButton icon="trash" label={`丢弃 ${file.path} 改动`} onClick={() => setDiscardTarget(file.path)} />
          ) : null}
          <IconButton icon="external" label={`在编辑器打开 ${file.path}`} onClick={() => openFileInEditor(file.path)} />
        </span>
      </div>
    );
  };

  const renderWorkbenchBody = () => {
    if (!state && !readError) {
      return <SkeletonPanel variant="git-workbench" detached={detached} />;
    }
    if (state && !state.is_git_repo) {
      return <EmptyState summary="当前目录未初始化 Git 仓库" />;
    }
    if (!state) {
      return <FeedbackBanner error={readError} onDismiss={() => setReadError(null)} />;
    }

    const activeBranch = branch || state.branch || "";

    return (
      <div className="st-frame" data-detached={detached ? "true" : undefined}>
        <div className="st-toolbar">
          {activeBranch ? (
            <TagPill tone="accent" label={activeBranch} title={`当前分支：${activeBranch} · 路径：${path}`} />
          ) : null}
          {changedCount > 0 ? (
            <TagPill
              tone="neutral"
              label={`${changedCount} 处改动`}
              title={`已暂存 ${stagedFiles.length} 处 · 未暂存 ${unstagedFiles.length} 处`}
            />
          ) : (
            <StatusBadge tone="ok" label="工作区干净" tooltip="没有未提交或未跟踪的本地文件改动" />
          )}
          {ahead !== undefined || behind !== undefined ? (
            <Tooltip
              label={
                ahead || behind
                  ? `本地领先远端 ${ahead ?? 0} 个提交，落后远端 ${behind ?? 0} 个提交`
                  : "本地分支与远端上游完全同步"
              }
            >
              <span className="collection-note tabular-nums">
                {ahead || behind ? `领先 ${ahead ?? 0} · 落后 ${behind ?? 0}` : "已同步"}
              </span>
            </Tooltip>
          ) : null}
          {unmanagedWtCount > 0 ? (
            <StatusBadge
              tone="warn"
              label={`${unmanagedWtCount} 野工作树`}
              tooltip={`检测到 ${unmanagedWtCount} 个未纳入 .berth-worktrees 受管目录的 Git 工作树`}
            />
          ) : null}
          <span className="toolbar-spacer" />
          {section === "history" ? (
            <SegmentedPicker
              size="sm"
              ariaLabel="提交图谱范围"
              value={graphScope}
              onChange={setGraphScope}
              options={[
                { value: "all", label: "全部分支" },
                { value: "current", label: "当前分支" },
              ]}
            />
          ) : null}
          <PluginActionSlot
            menu="git"
            args={{ path, project_id: projectId ?? "", branch: activeBranch }}
            onError={setReadError}
          />
          <ActionButton
            size="sm"
            variant="ghost"
            title={behind ? `远端领先 ${behind} 个提交，点击快进拉取` : "从远端拉取最新提交"}
            busy={pending("pull")}
            disabled={busy && !pending("pull")}
            disabledReason={busy && !pending("pull") ? "另一项 Git 操作正在执行，请稍候" : undefined}
            onClick={() =>
              void run("pull", async () => {
                const result = await berthApi.syncProjectGit(path, "pull");
                await onChanged();
                return result || "已快进拉取";
              })
            }
          >
            拉取
          </ActionButton>
          <ActionButton
            size="sm"
            variant={changedCount === 0 && (ahead ?? 0) > 0 ? "primary" : "secondary"}
            title={(ahead ?? 0) > 0 ? `将本地领先的 ${ahead} 个提交推送到远端` : "推送当前分支到远端"}
            busy={pending("push")}
            disabled={busy && !pending("push")}
            disabledReason={busy && !pending("push") ? "另一项 Git 操作正在执行，请稍候" : undefined}
            onClick={() =>
              void run("push", async () => {
                const result = await berthApi.syncProjectGit(path, "push");
                await onChanged();
                return result || "已推送";
              })
            }
          >
            推送
          </ActionButton>
          {!detached && !hidePopout ? (
            <ActionButton
              size="sm"
              variant="secondary"
              icon="external"
              title={`在独立窗口打开 ${projectName || projectId || path} 的 Git 工作台`}
              onClick={() =>
                void berthApi
                  .openGitWorkbenchWindow(projectId ?? "", path, activeBranch, projectName || projectId || path)
                  .catch((e) => {
                    const err = classifyError(e as Error);
                    setReadError(err);
                    store.showToast(`打开 Git 窗口失败：${err.message}`);
                  })
              }
            >
              独立窗口
            </ActionButton>
          ) : null}
          <IconButton
            icon="refresh"
            label="刷新 Git 状态"
            busy={pending("refresh")}
            onClick={() => void run("refresh", async () => "")}
          />
        </div>

        {readError ? <FeedbackBanner error={readError} onDismiss={() => setReadError(null)} /> : null}

        <div className="st-body">
          <aside className="st-sidebar" aria-label="仓库导航">
            <div className="st-side-group">
              <div className="st-side-group-head">
                <span>工作区</span>
              </div>
              <button
                type="button"
                className="st-side-item ctrl-focus"
                data-active={section === "status" ? "true" : "false"}
                onClick={() => setSection("status")}
              >
                <span className="st-side-label">工作副本</span>
                {changedCount > 0 ? <span className="st-side-count tabular-nums">{changedCount}</span> : null}
              </button>
              <button
                type="button"
                className="st-side-item ctrl-focus"
                data-active={section === "history" ? "true" : "false"}
                onClick={() => setSection("history")}
              >
                <span className="st-side-label">提交历史</span>
                {graphNodes.length > 0 ? <span className="st-side-count tabular-nums">{graphNodes.length}</span> : null}
              </button>
            </div>

            <div className="st-side-group">
              <div className="st-side-group-head">
                <span>分支 ({localBranches.length})</span>
                <ActionButton size="sm" variant="ghost" onClick={() => setSection("branches")}>
                  管理
                </ActionButton>
              </div>
              {localBranches.slice(0, 8).map((br) => (
                <Tooltip
                  key={br.name}
                  label={br.is_current ? `当前分支：${br.name}（点击查看提交历史）` : `切换到分支 ${br.name}`}
                >
                  <button
                    type="button"
                    className="st-side-item ctrl-focus"
                    data-active={section === "branches" && br.is_current ? "true" : "false"}
                    onClick={() => {
                      if (br.is_current) {
                        setSection("history");
                      } else {
                        void run(`checkout:${br.name}`, async () => {
                          await berthApi.checkoutGitBranch(path, br.name, false, "");
                          await onChanged();
                          return `已切换到分支 ${br.name}`;
                        });
                      }
                    }}
                  >
                    <span className="status-dot" data-tone={br.is_current ? "ok" : undefined} />
                    <span className="st-side-label">{br.name}</span>
                    {!br.is_current ? <span className="st-side-hover-hint">切换</span> : null}
                  </button>
                </Tooltip>
              ))}
            </div>

            <div className="st-side-group">
              <div className="st-side-group-head">
                <span>工作树 ({worktrees.length})</span>
                <ActionButton size="sm" variant="ghost" onClick={() => setSection("worktrees")}>
                  管理
                </ActionButton>
              </div>
              {worktrees.slice(0, 5).map((wt) => (
                <Tooltip
                  key={wt.path}
                  label={`${wt.is_main ? "主工作区" : wt.slug}${wt.branch ? ` (${wt.branch})` : ""} · ${wt.path}`}
                >
                  <button
                    type="button"
                    className="st-side-item ctrl-focus"
                    data-active={section === "worktrees" ? "true" : "false"}
                    onClick={() => setSection("worktrees")}
                  >
                    <span className="st-side-label">{wt.is_main ? "主工作区" : wt.slug}</span>
                    {!wt.is_main && wt.slot > 0 ? <span className="st-side-count tabular-nums">#{wt.slot}</span> : null}
                  </button>
                </Tooltip>
              ))}
            </div>

            <div className="st-side-group">
              <div className="st-side-group-head">
                <span>贮藏 ({stashes.length})</span>
              </div>
              <button
                type="button"
                className="st-side-item ctrl-focus"
                data-active={section === "stashes" ? "true" : "false"}
                onClick={() => setSection("stashes")}
              >
                <span className="st-side-label">全部贮藏</span>
                {stashes.length > 0 ? <span className="st-side-count tabular-nums">{stashes.length}</span> : null}
              </button>
            </div>
          </aside>

          <section className="st-main">
            {section === "status" ? (
              <>
                <div className="st-wc-split">
                  <div className="st-files-col">
                    <div className="st-file-pane">
                      <div className="st-pane-head">
                        <span>已暂存 ({stagedFiles.length})</span>
                        {stagedFiles.length > 0 ? (
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={pending("unstageAll")}
                            onClick={() =>
                              void run("unstageAll", async () => {
                                await berthApi.unstageGitFiles(path, []);
                                return "已全部取消暂存";
                              })
                            }
                          >
                            全部取消
                          </ActionButton>
                        ) : null}
                      </div>
                      {stagedFiles.length === 0 ? (
                        <div className="st-file-list">
                          <EmptyState summary="勾选下方文件即可暂存" />
                        </div>
                      ) : (
                        <VirtualList
                          className="st-file-list"
                          items={stagedFiles}
                          itemHeight={29}
                          getKey={(file) => `s:${file.path}`}
                          renderItem={(file) => renderFileRow(file, true)}
                        />
                      )}
                    </div>

                    <div className="st-file-pane">
                      <div className="st-pane-head">
                        <span>未暂存 ({unstagedFiles.length})</span>
                        {unstagedFiles.length > 0 ? (
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={pending("stageAll")}
                            onClick={() =>
                              void run("stageAll", async () => {
                                await berthApi.stageGitFiles(path, []);
                                return "已暂存全部改动";
                              })
                            }
                          >
                            全部暂存
                          </ActionButton>
                        ) : null}
                      </div>
                      {unstagedFiles.length === 0 ? (
                        <div className="st-file-list">
                          <EmptyState summary={changedCount === 0 ? "工作区干净，暂无未提交改动" : "所有改动均已暂存"} />
                        </div>
                      ) : (
                        <VirtualList
                          className="st-file-list"
                          items={unstagedFiles}
                          itemHeight={29}
                          getKey={(file) => `u:${file.path}`}
                          renderItem={(file) => renderFileRow(file, false)}
                        />
                      )}
                    </div>
                  </div>

                  <div className="st-diff-col">
                    <GitDiffView
                      projectDir={path}
                      diff={fileDiff}
                      loading={diffLoading}
                      detached
                      onError={setReadError}
                      actions={
                        fileDiff ? (
                          fileDiff.staged ? (
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                void run(`unstage:${fileDiff.path}`, async () => {
                                  await berthApi.unstageGitFiles(path, [fileDiff.path]);
                                  return "";
                                })
                              }
                            >
                              取消暂存
                            </ActionButton>
                          ) : (
                            <ActionButton
                              size="sm"
                              variant="primary"
                              onClick={() =>
                                void run(`stage:${fileDiff.path}`, async () => {
                                  await berthApi.stageGitFiles(path, [fileDiff.path]);
                                  return "";
                                })
                              }
                            >
                              暂存此文件
                            </ActionButton>
                          )
                        ) : undefined
                      }
                    />
                  </div>
                </div>

                <div className="st-commit-bar">
                  <div className="st-commit-input">
                    <TextField
                      aria-label="提交说明"
                      placeholder="输入提交说明（例如：feat: 优化项目独立窗口布局）"
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                    />
                  </div>
                  <Checkbox label="Amend" checked={amend} onChange={setAmend} />
                  <ActionButton
                    size="sm"
                    variant="primary"
                    busy={pending("commit")}
                    disabled={(stagedFiles.length === 0 && !amend) || !message.trim() || (busy && !pending("commit"))}
                    disabledReason={
                      busy && !pending("commit")
                        ? "另一项 Git 操作正在执行，请稍候"
                        : stagedFiles.length === 0 && !amend
                          ? "请先勾选要暂存的文件（或勾选 Amend 修改上次提交）"
                          : !message.trim()
                            ? "请先输入提交说明后再提交"
                            : undefined
                    }
                    onClick={() =>
                      void run("commit", async () => {
                        const out = await berthApi.commitStagedGit(path, message.trim(), amend);
                        setMessage("");
                        setAmend(false);
                        await onChanged();
                        return out || "已提交暂存改动";
                      })
                    }
                  >
                    {amend ? "覆盖提交" : `提交 (${stagedFiles.length})`}
                  </ActionButton>
                </div>
              </>
            ) : null}

            {section === "history" ? (
              <div className="st-history-pane" data-has-detail={selectedHash ? "true" : undefined}>
                {graphError ? <FeedbackBanner error={graphError} onDismiss={() => setGraphError(null)} /> : null}
                {graphLoading && graphLayout.length === 0 ? (
                  <div className="st-graph-scroll">
                    <SkeletonPanel variant="git-graph" rows={6} />
                  </div>
                ) : graphLayout.length === 0 ? (
                  <div className="st-graph-scroll">
                    <EmptyState summary="当前范围暂无提交历史" />
                  </div>
                ) : (
                  <VirtualList
                    className="st-graph-scroll"
                    role="list"
                    ariaLabel="Git 多分支提交拓扑"
                    items={graphLayout}
                    itemHeight={31}
                    hasMore={hasMoreGraph}
                    loadingMore={graphLoadingMore}
                    onEndReached={() => void loadMoreGitGraph()}
                    getKey={(row) => row.node.hash}
                    footer={
                      graphLoadingMore ? (
                        <SkeletonPanel variant="git-graph" rows={2} />
                      ) : !hasMoreGraph && graphLayout.length >= GRAPH_PAGE_SIZE ? (
                        <div className="table-foot-row">
                          <span className="collection-note tabular-nums">已加载全部 {graphLayout.length} 条提交</span>
                        </div>
                      ) : null
                    }
                    renderItem={(row) => {
                      const { node } = row;
                      const svgWidth = Math.max(1, row.maxCols) * 14 + 8;
                      const rowH = 31;
                      const cy = 15.5;
                      const cx = (lane: number) => 8 + lane * 14;
                      const isSelected = selectedHash === node.hash;
                      return (
                        <div
                          className="st-graph-row"
                          role="listitem"
                          data-selected={isSelected ? "true" : undefined}
                        >
                          <button
                            type="button"
                            className="st-graph-trigger ctrl-focus"
                            aria-pressed={isSelected}
                            onClick={() => setSelectedHash((cur) => (cur === node.hash ? null : node.hash))}
                            onAuxClick={(event) => {
                              if (event.button === 1 && store.middleClickNewWindow) {
                                event.preventDefault();
                                void berthApi
                                  .openGitDiffWindow(path, node.hash, node.subject)
                                  .catch((e) => setGraphError(classifyError(e as Error)));
                              }
                            }}
                          >
                            <svg
                              className="st-graph-svg"
                              width={svgWidth}
                              height={rowH}
                              viewBox={`0 0 ${svgWidth} ${rowH}`}
                              aria-hidden="true"
                            >
                              {row.passThrough.map((lane) => (
                                <line
                                  key={`pt:${lane}`}
                                  x1={cx(lane)}
                                  y1={0}
                                  x2={cx(lane)}
                                  y2={rowH}
                                  stroke={laneColor(lane)}
                                  strokeWidth={2}
                                />
                              ))}
                              {row.incoming.map((fromLane) => {
                                const x1 = cx(fromLane);
                                const x2 = cx(row.col);
                                const d =
                                  x1 === x2
                                    ? `M ${x1} 0 L ${x2} ${cy}`
                                    : `M ${x1} 0 C ${x1} 9, ${x2} 7, ${x2} ${cy}`;
                                return (
                                  <path
                                    key={`in:${fromLane}`}
                                    d={d}
                                    fill="none"
                                    stroke={laneColor(fromLane)}
                                    strokeWidth={2}
                                  />
                                );
                              })}
                              {row.outgoing.map((toLane) => {
                                const x1 = cx(row.col);
                                const x2 = cx(toLane);
                                const d =
                                  x1 === x2
                                    ? `M ${x1} ${cy} L ${x2} ${rowH}`
                                    : `M ${x1} ${cy} C ${x1} 24, ${x2} 22, ${x2} ${rowH}`;
                                return (
                                  <path
                                    key={`out:${toLane}`}
                                    d={d}
                                    fill="none"
                                    stroke={laneColor(toLane)}
                                    strokeWidth={2}
                                  />
                                );
                              })}
                              {row.isRoot ? (
                                <g className="st-graph-dot">
                                  <circle cx={cx(row.col)} cy={cy} r={4.5} fill="var(--color-panel)" stroke={row.color} strokeWidth={2} />
                                  <circle cx={cx(row.col)} cy={cy} r={1.8} fill={row.color} />
                                </g>
                              ) : (
                                <circle className="st-graph-dot" cx={cx(row.col)} cy={cy} r={4} fill={row.color} />
                              )}
                            </svg>
                            <Tooltip
                              label={`${node.subject || "(无提交说明)"}${(node.refs ?? []).length > 0 ? ` [${(node.refs ?? []).join(", ")}]` : ""}`}
                              shortcut={store.middleClickNewWindow ? "中键新窗" : undefined}
                            >
                              <span className="git-graph-main">
                                {(node.refs ?? []).length > 0 ? (
                                  <span className="git-graph-refs">
                                    {(node.refs ?? []).map((ref) => (
                                      <span key={ref} className="git-graph-ref">
                                        {ref}
                                      </span>
                                    ))}
                                  </span>
                                ) : null}
                                <span className="git-graph-subject">{node.subject || "(无提交说明)"}</span>
                              </span>
                            </Tooltip>
                            <span className="git-graph-meta">
                              <Tooltip label={`完整提交哈希：${node.hash}`}>
                                <span className="git-graph-hash">{node.short_hash || node.hash.slice(0, 7)}</span>
                              </Tooltip>
                              <span>{node.author}</span>
                              {node.timestamp ? <RelativeTime iso={node.timestamp} /> : null}
                            </span>
                          </button>
                          <span className="st-graph-actions">
                            <PluginActionSlot
                              menu="git_commit"
                              args={{ path, commit: node.hash, subject: node.subject }}
                              onError={setGraphError}
                            />
                            <IconButton
                              icon="external"
                              label={`在新窗口打开提交 ${node.short_hash || node.hash.slice(0, 7)} 对比`}
                              shortcut={store.middleClickNewWindow ? "中键新窗" : undefined}
                              onClick={() =>
                                void berthApi
                                  .openGitDiffWindow(path, node.hash, node.subject)
                                  .catch((e) => setGraphError(classifyError(e as Error)))
                              }
                            />
                          </span>
                        </div>
                      );
                    }}
                  />
                )}

                {selectedHash ? (
                  <div className="st-commit-detail-pane">
                    <GitCommitViewer
                      projectDir={path}
                      hash={selectedHash}
                      onClose={() => setSelectedHash(null)}
                      onPopout={() =>
                        void berthApi
                          .openGitDiffWindow(path, selectedHash, selectedNode?.subject ?? "")
                          .catch((e) => setGraphError(classifyError(e as Error)))
                      }
                    />
                  </div>
                ) : null}
              </div>
            ) : null}

            {section === "worktrees" ? (
              <div className="st-section-scroll">
                <SurfacePanel
                  title="新建受管工作树"
                  actions={
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      busy={pending("pruneWt")}
                      onClick={() =>
                        void run("pruneWt", async () => {
                          await berthApi.pruneProjectWorktrees(worktreeKey);
                          return "已清理失效工作树记录";
                        })
                      }
                    >
                      清理失效记录
                    </ActionButton>
                  }
                >
                  <div className="toolbar-row">
                    <TextField
                      aria-label="新工作树分支名"
                      placeholder="分支名（例如 feat/oauth）"
                      value={newWtBranch}
                      onChange={(e) => setNewWtBranch(e.target.value)}
                    />
                    <TextField
                      aria-label="目录代号（可选）"
                      placeholder="目录代号（可选）"
                      value={newWtSlug}
                      onChange={(e) => setNewWtSlug(e.target.value)}
                    />
                    <Checkbox label="新建分支" checked={newWtCreateBranch} onChange={setNewWtCreateBranch} />
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={pending("createWt")}
                      disabled={!newWtBranch.trim() || (busy && !pending("createWt"))}
                      disabledReason={
                        busy && !pending("createWt")
                          ? "另一项 Git 操作正在执行，请稍候"
                          : !newWtBranch.trim()
                            ? "请先填写工作树要检出或新建的分支名"
                            : undefined
                      }
                      onClick={() =>
                        void run("createWt", async () => {
                          const wt = await berthApi.createProjectWorktree(worktreeKey, {
                            branch: newWtBranch.trim(),
                            slug: newWtSlug.trim(),
                            create_branch: newWtCreateBranch,
                          });
                          setNewWtBranch("");
                          setNewWtSlug("");
                          await onChanged();
                          return `已创建受管 Worktree ${wt.slug}（槽位 #${wt.slot}）`;
                        })
                      }
                    >
                      创建工作树
                    </ActionButton>
                  </div>
                </SurfacePanel>

                {outcome("createWt")}
                {outcome("removeWt")}
                {outcome("pruneWt")}

                <SurfacePanel title={`全部工作树 (${worktrees.length})`} flush>
                  {wtLoading && worktrees.length === 0 ? (
                    <SkeletonPanel variant="table" rows={2} />
                  ) : worktrees.length === 0 ? (
                    <EmptyState summary="未发现 Git 工作树" />
                  ) : (
                    worktrees.map((wt) => (
                      <ListRow
                        key={wt.path}
                        leading={
                          <IconTile
                            icon={wt.is_main ? "fleet" : "layers"}
                            tone={wt.is_main ? "accent" : wt.managed ? "ok" : "warn"}
                          />
                        }
                        title={
                          <Tooltip label={`${wt.is_main ? "主工作区" : wt.slug} · 分支 ${wt.branch || "HEAD"} · ${wt.path}`}>
                            <span>{wt.is_main ? `主工作区 · ${wt.branch || "HEAD"}` : `${wt.slug} · ${wt.branch || "HEAD"}`}</span>
                          </Tooltip>
                        }
                        meta={
                          <span className="tabular-nums">
                            {wt.is_main ? "主仓库" : wt.managed ? `受管 · 槽位 #${wt.slot}` : "野工作树"}
                            {wt.dirty_count > 0 ? ` · ${wt.dirty_count} 未提交` : ""}
                            {wt.unpushed_count > 0 ? ` · ${wt.unpushed_count} 未推送` : ""}
                          </span>
                        }
                        detail={<PathChip path={wt.path} />}
                        actions={
                          <span className="toolbar-row">
                            <PluginActionSlot
                              menu="worktree"
                              args={{ path: wt.path, branch: wt.branch ?? "", slug: wt.slug ?? "", project_id: projectId ?? "" }}
                              onError={setReadError}
                            />
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              title={`在系统文件管理器打开 ${wt.path}`}
                              onClick={() =>
                                void berthApi
                                  .openDirectory(wt.path)
                                  .catch((e) => setReadError(classifyError(e as Error)))
                              }
                            >
                              目录
                            </ActionButton>
                            {wt.is_main ? (
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                disabled
                                disabledReason="主工作区为仓库主目录，不可作为工作树移除"
                              >
                                删除
                              </ActionButton>
                            ) : (
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                disabled={busy && !pending("removeWt")}
                                disabledReason={busy && !pending("removeWt") ? "另一项 Git 操作正在执行，请稍候" : undefined}
                                title={
                                  wt.dirty_count > 0 || wt.unpushed_count > 0
                                    ? "存在未提交或未推送改动，默认受护栏拦截保护"
                                    : `安全移除工作树 ${wt.slug}`
                                }
                                onClick={() => {
                                  setRemoveWtTarget(wt);
                                  setRemoveWtDeleteBranch(false);
                                  setRemoveWtForce(false);
                                }}
                              >
                                删除
                              </ActionButton>
                            )}
                          </span>
                        }
                      />
                    ))
                  )}
                </SurfacePanel>
              </div>
            ) : null}

            {section === "branches" ? (
              <div className="st-section-scroll">
                <SurfacePanel title="新建并切换分支">
                  <div className="toolbar-row">
                    <TextField
                      aria-label="新分支名"
                      placeholder="输入新分支名（例如 fix/login-timeout）"
                      value={newBranchName}
                      onChange={(e) => setNewBranchName(e.target.value)}
                    />
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={pending("newBranch")}
                      disabled={!newBranchName.trim() || (busy && !pending("newBranch"))}
                      disabledReason={
                        busy && !pending("newBranch")
                          ? "另一项 Git 操作正在执行，请稍候"
                          : !newBranchName.trim()
                            ? "请先输入新分支名称"
                            : undefined
                      }
                      onClick={() =>
                        void run("newBranch", async () => {
                          const target = newBranchName.trim();
                          await berthApi.checkoutGitBranch(path, target, true, "");
                          setNewBranchName("");
                          await onChanged();
                          return `已新建并切换到分支 ${target}`;
                        })
                      }
                    >
                      新建并切换
                    </ActionButton>
                  </div>
                </SurfacePanel>
                {outcome("newBranch")}
                <SurfacePanel title={`本地分支 (${localBranches.length})`} flush>
                  {localBranches.length === 0 ? (
                    <EmptyState summary="未读取到本地分支" />
                  ) : (
                    localBranches.map((br) => (
                      <ListRow
                        key={br.name}
                        title={
                          <Tooltip label={br.upstream ? `${br.name} → ${br.upstream}` : br.name}>
                            <span>{br.name}</span>
                          </Tooltip>
                        }
                        meta={br.is_current ? "当前分支" : br.upstream ? `跟踪 ${br.upstream}` : "本地"}
                        detail={
                          br.subject ? (
                            <Tooltip label={`${br.short_hash ? `${br.short_hash} · ` : ""}${br.subject}`}>
                              <span>{br.subject}</span>
                            </Tooltip>
                          ) : (
                            br.short_hash
                          )
                        }
                        status={
                          br.is_current ? (
                            <StatusBadge tone="ok" label="HEAD" tooltip="当前检出的活动分支，不可直接删除" />
                          ) : undefined
                        }
                        actions={
                          !br.is_current ? (
                            <span className="toolbar-row">
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                disabledReason={busy ? "另一项 Git 操作正在执行，请稍候" : undefined}
                                onClick={() =>
                                  void run(`checkout:${br.name}`, async () => {
                                    await berthApi.checkoutGitBranch(path, br.name, false, "");
                                    await onChanged();
                                    return `已切换到分支 ${br.name}`;
                                  })
                                }
                              >
                                切换
                              </ActionButton>
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                disabledReason={busy ? "另一项 Git 操作正在执行，请稍候" : undefined}
                                onClick={() =>
                                  void run(`delbr:${br.name}`, async () => {
                                    await berthApi.deleteGitBranch(path, br.name, false);
                                    return `已删除分支 ${br.name}`;
                                  })
                                }
                              >
                                删除
                              </ActionButton>
                            </span>
                          ) : undefined
                        }
                      />
                    ))
                  )}
                </SurfacePanel>

                {remoteBranches.length > 0 ? (
                  <SurfacePanel title={`远端分支 (${remoteBranches.length})`} flush>
                    {remoteBranches.map((br) => (
                      <ListRow
                        key={br.name}
                        title={
                          <Tooltip label={br.name}>
                            <span>{br.name}</span>
                          </Tooltip>
                        }
                        meta="远端跟踪"
                        detail={
                          br.subject ? (
                            <Tooltip label={`${br.short_hash ? `${br.short_hash} · ` : ""}${br.subject}`}>
                              <span>{br.subject}</span>
                            </Tooltip>
                          ) : (
                            br.short_hash
                          )
                        }
                        actions={
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            disabledReason={busy ? "另一项 Git 操作正在执行，请稍候" : undefined}
                            onClick={() =>
                              void run(`checkout:${br.name}`, async () => {
                                await berthApi.checkoutGitBranch(path, br.name, false, "");
                                await onChanged();
                                return `已检出 ${br.name}`;
                              })
                            }
                          >
                            检出
                          </ActionButton>
                        }
                      />
                    ))}
                  </SurfacePanel>
                ) : null}
              </div>
            ) : null}

            {section === "stashes" ? (
              <div className="st-section-scroll">
                <SurfacePanel title="新建贮藏（Stash）">
                  <div className="toolbar-row">
                    <TextField
                      aria-label="贮藏备注"
                      placeholder="贮藏说明（可选）"
                      value={stashMessage}
                      onChange={(e) => setStashMessage(e.target.value)}
                    />
                    <Checkbox label="包含未跟踪文件" checked={stashUntracked} onChange={setStashUntracked} />
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={pending("stashCreate")}
                      disabled={changedCount === 0 || (busy && !pending("stashCreate"))}
                      disabledReason={
                        busy && !pending("stashCreate")
                          ? "另一项 Git 操作正在执行，请稍候"
                          : changedCount === 0
                            ? "当前工作区干净，没有可贮藏的改动"
                            : undefined
                      }
                      onClick={() =>
                        void run("stashCreate", async () => {
                          await berthApi.stashGitChanges(path, stashMessage.trim(), stashUntracked);
                          setStashMessage("");
                          await onChanged();
                          return "已保存当前改动到贮藏";
                        })
                      }
                    >
                      贮藏改动
                    </ActionButton>
                  </div>
                </SurfacePanel>
                {outcome("stashCreate")}
                <SurfacePanel title={`贮藏列表 (${stashes.length})`} flush>
                  {stashes.length === 0 ? (
                    <EmptyState summary="当前没有贮藏条目" />
                  ) : (
                    stashes.map((st) => (
                      <ListRow
                        key={st.ref}
                        title={
                          <Tooltip label={`${st.ref} · ${st.message || "无备注"}`}>
                            <span>{st.message || st.ref}</span>
                          </Tooltip>
                        }
                        meta={st.ref}
                        detail={st.timestamp}
                        actions={
                          <span className="toolbar-row">
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              title="恢复改动到工作区并移除此贮藏记录"
                              disabled={busy}
                              disabledReason={busy ? "另一项 Git 操作正在执行，请稍候" : undefined}
                              onClick={() =>
                                void run(`stashPop:${st.ref}`, async () => {
                                  await berthApi.applyGitStash(path, st.ref, "pop");
                                  await onChanged();
                                  return `已弹出并应用 ${st.ref}`;
                                })
                              }
                            >
                              弹出
                            </ActionButton>
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              title="恢复改动到工作区并保留此贮藏记录"
                              disabled={busy}
                              disabledReason={busy ? "另一项 Git 操作正在执行，请稍候" : undefined}
                              onClick={() =>
                                void run(`stashApply:${st.ref}`, async () => {
                                  await berthApi.applyGitStash(path, st.ref, "apply");
                                  await onChanged();
                                  return `已应用 ${st.ref}`;
                                })
                              }
                            >
                              应用
                            </ActionButton>
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              disabledReason={busy ? "另一项 Git 操作正在执行，请稍候" : undefined}
                              onClick={() =>
                                void run(`stashDrop:${st.ref}`, async () => {
                                  await berthApi.applyGitStash(path, st.ref, "drop");
                                  return `已删除 ${st.ref}`;
                                })
                              }
                            >
                              删除
                            </ActionButton>
                          </span>
                        }
                      />
                    ))
                  )}
                </SurfacePanel>
              </div>
            ) : null}
          </section>
        </div>
      </div>
    );
  };

  const dialogs = (
    <>
      <ConfirmDialog
        open={Boolean(discardTarget)}
        danger
        title="丢弃文件改动"
        items={discardTarget ? [discardTarget] : []}
        consequence="已跟踪文件将恢复到 HEAD 版本；未跟踪的新文件将移入系统回收站。"
        confirmLabel="丢弃改动"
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
            return `已丢弃 ${target} 的改动`;
          });
        }}
      />

      <ConfirmDialog
        open={Boolean(removeWtTarget)}
        danger
        title="删除 Git Worktree"
        items={removeWtTarget ? [`${removeWtTarget.slug} (${removeWtTarget.branch})`, removeWtTarget.path] : []}
        consequence="将先安全解除共享依赖目录链接（绝不删除主工作区文件），再移除该工作树并清理记录。"
        confirmLabel="删除工作树"
        onCancel={() => setRemoveWtTarget(null)}
        onConfirm={() => {
          if (!removeWtTarget) return;
          const target = removeWtTarget;
          setRemoveWtTarget(null);
          void run("removeWt", async () => {
            await berthApi.removeProjectWorktree(worktreeKey, target.path, removeWtDeleteBranch, removeWtForce);
            await loadWorktrees();
            await onChanged();
            return `已删除 Worktree ${target.slug}`;
          });
        }}
      >
        <div className="workspace-stack">
          <Checkbox
            label="同时删除对应的本地分支"
            checked={removeWtDeleteBranch}
            onChange={setRemoveWtDeleteBranch}
          />
          <Checkbox
            label="强制删除（忽略未提交/未推送拦截，谨慎勾选）"
            checked={removeWtForce}
            onChange={setRemoveWtForce}
          />
        </div>
      </ConfirmDialog>
    </>
  );

  if (flat || detached) {
    return (
      <>
        {renderWorkbenchBody()}
        {dialogs}
      </>
    );
  }

  return (
    <>
      <Disclosure title="Git 与工作树" onOpenChange={setOpen}>
        {renderWorkbenchBody()}
      </Disclosure>
      {dialogs}
    </>
  );
}
