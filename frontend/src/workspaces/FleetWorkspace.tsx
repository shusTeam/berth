import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  DeviceFlowPurpose,
  FolderScanResult,
  GitHubRepoItem,
  GitHubRepoReadme,
  ProjectSummary,
} from "../api/types";
import { formatBytes, formatRelativeTime, groupProjectsByActivity } from "../api/viewModels";
import { useBerthStore, type FleetFilter } from "../state/BerthStore";
import { FleetOverviewCharts } from "../charts/ProjectMosaicGrid";
import { TuckStrip } from "../ui/RightOpsDock";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "../ui/AnchoredMenu";
import { CopyPill } from "../ui/CopyPill";
import { GitHubAccountPill, GitHubAuthGate, isGitHubAuthBlocked } from "../ui/GitHubAuthGate";
import { GitHubDeviceAuth } from "../ui/GitHubDeviceAuth";
import { MarkdownView } from "../ui/MarkdownView";
import { PluginActionSlot, buildPluginMenuItems } from "../ui/PluginActionSlot";
import {
  Checkbox,
  DirectoryPicker,
  FoldCard,
  FoldCardGroup,
  IconTile,
  ListRow,
  MetricStrip,
  SearchField,
  SettingRow,
  TextField,
} from "../ui/controls";
import {
  ActionButton,
  CollapsibleGroup,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  FilterChipBar,
  IconButton,
  InlineActivity,
  OverlayDialog,
  PathChip,
  RelativeTime,
  SegmentedPicker,
  SkeletonPanel,
  StatusBadge,
  SunkenGroove,
  SurfacePanel,
  TagPill,
  Tooltip,
  ViewStage,
} from "../ui/primitives";

function extractRepoSlug(remoteUrl?: string): string {
  if (!remoteUrl) return "";
  const sshMatch = remoteUrl.match(/^git@[^:]+:(.+?)(?:\.git)?$/);
  if (sshMatch) return sshMatch[1];
  return remoteUrl.replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "");
}

interface RepoReadmeTarget {
  repo: string;
  description?: string;
  language?: string;
  stars?: number;
  forks?: number;
  topics?: string[];
  homepage?: string;
  license?: string;
  defaultBranch?: string;
  htmlUrl?: string;
  archived?: boolean;
  isPrivate?: boolean;
  cloned?: boolean;
  canUnstar?: boolean;
  managedRepo?: GitHubRepoItem;
}

/**
 * 项目导入 / 克隆 / 扫描根目录面板（嵌入右侧上下文操作区）。
 */
export function ProjectImportPane({
  initialMode = "scan",
  initialCloneUrl = "",
  onDone,
}: {
  initialMode?: "scan" | "clone" | "roots";
  initialCloneUrl?: string;
  onDone?: (openedProjectId?: string) => void;
}) {
  const store = useBerthStore();
  const [mode, setMode] = useState<"scan" | "clone" | "roots">(initialMode);
  const [scanDir, setScanDir] = useState("");
  const [scanResult, setScanResult] = useState<FolderScanResult | null>(null);
  const [cloneUrl, setCloneUrl] = useState(initialCloneUrl);
  const [cloneRoot, setCloneRoot] = useState(() => store.sync?.github?.default_clone_root ?? "");
  const [newScanRoot, setNewScanRoot] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    setCloneUrl(initialCloneUrl);
  }, [initialCloneUrl]);

  useEffect(() => {
    if (!cloneRoot && store.sync?.github?.default_clone_root) {
      setCloneRoot(store.sync.github.default_clone_root);
    }
  }, [cloneRoot, store.sync?.github?.default_clone_root]);

  const scanUnregisteredDirs = useMemo(
    () => (scanResult ? scanResult.candidates.filter((c) => !c.imported).map((c) => c.directory) : []),
    [scanResult],
  );

  return (
    <div className="workspace-stack">
      <div className="toolbar-row">
        <SegmentedPicker
          size="sm"
          ariaLabel="导入方式"
          value={mode}
          onChange={setMode}
          options={[
            { value: "scan", label: "扫描本机目录" },
            { value: "clone", label: "克隆远端仓库" },
            { value: "roots", label: `扫描根目录 (${store.fleet?.scan_roots.length ?? 0})` },
          ]}
        />
      </div>

      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {mode === "scan" ? (
        <div className="workspace-stack">
          <div className="toolbar-row">
            <DirectoryPicker
              value={scanDir}
              onChange={setScanDir}
              placeholder="选择工作区根目录（如 C:\develop）…"
              title="选择扫描目录"
            />
            <ActionButton
              size="sm"
              variant="primary"
              busy={busyKey === "scanFolder"}
              disabled={!scanDir.trim()}
              disabledReason={!scanDir.trim() ? "请先选择要扫描的本机目录" : undefined}
              onClick={() => {
                setBusyKey("scanFolder");
                setLocalError(null);
                void berthApi
                  .scanProjectFolder(scanDir.trim())
                  .then(setScanResult)
                  .catch((e) => setLocalError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              扫描仓库
            </ActionButton>
          </div>

          {scanResult ? (
            <div className="workspace-stack">
              <div className="toolbar-row">
                <span className="collection-note">
                  扫描发现 {scanResult.candidates.length} 个候选项目，待登记 {scanUnregisteredDirs.length} 个
                </span>
                <span className="toolbar-spacer" />
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "importScan"}
                  disabled={scanUnregisteredDirs.length === 0}
                  disabledReason={scanUnregisteredDirs.length === 0 ? "扫描结果中的所有候选仓库均已登记" : undefined}
                  onClick={() => {
                    if (scanUnregisteredDirs.length === 0) return;
                    const targetDirs = [...scanUnregisteredDirs];
                    setBusyKey("importScan");
                    setLocalError(null);
                    void berthApi
                      .importProjectDirs({ dirs: targetDirs, add_scan_root: scanResult.root_dir })
                      .then(() => {
                        setScanResult(null);
                        store.showToast(`已导入 ${targetDirs.length} 个项目`);
                        return store.refreshFleet(true);
                      })
                      .then(() => {
                        onDone?.();
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {scanUnregisteredDirs.length === 0 ? "均已登记" : `一键导入未登记项 (${scanUnregisteredDirs.length})`}
                </ActionButton>
              </div>
              {scanResult.candidates.length > 0 ? (
                <SurfacePanel flush>
                  {scanResult.candidates.slice(0, 30).map((cand) => (
                    <ListRow
                      key={cand.directory}
                      leading={<IconTile icon="folder" tone={cand.imported ? "neutral" : "blue"} />}
                      title={cand.name}
                      meta={<span>{cand.kind}</span>}
                      detail={<PathChip path={cand.directory} maxChars={52} />}
                      status={<StatusBadge tone={cand.imported ? "neutral" : "ok"} label={cand.imported ? "已登记" : "待导入"} />}
                    />
                  ))}
                </SurfacePanel>
              ) : null}
            </div>
          ) : (
            <EmptyState summary="选择包含代码仓库的本机目录并扫描，可批量导入未登记项目" />
          )}
        </div>
      ) : mode === "clone" ? (
        <div className="workspace-stack">
          <div className="confirm-dialog-field">
            <span className="confirm-dialog-label">仓库地址</span>
            <TextField
              type="text"
              aria-label="仓库地址"
              placeholder="owner/repo 或 https://github.com/..."
              value={cloneUrl}
              onChange={(e) => setCloneUrl(e.target.value)}
            />
          </div>
          <div className="confirm-dialog-field">
            <span className="confirm-dialog-label">克隆目标父目录</span>
            <DirectoryPicker
              value={cloneRoot}
              onChange={setCloneRoot}
              placeholder="选择克隆目标父目录…"
              title="选择克隆目录"
            />
          </div>
          <div className="host-form-footer">
            {onDone ? (
              <ActionButton size="sm" variant="ghost" onClick={() => onDone()}>
                取消
              </ActionButton>
            ) : null}
            <ActionButton
              size="sm"
              variant="primary"
              busy={busyKey === "cloneRepo"}
              disabled={!cloneUrl.trim() || !cloneRoot.trim()}
              disabledReason={
                !cloneUrl.trim()
                  ? "请先填写远端仓库地址"
                  : !cloneRoot.trim()
                    ? "请先选择本机克隆目标父目录"
                    : undefined
              }
              onClick={() => {
                setBusyKey("cloneRepo");
                setLocalError(null);
                void berthApi
                  .cloneRepository(cloneUrl.trim(), cloneRoot.trim())
                  .then(() => {
                    setCloneUrl("");
                    store.showToast("已完成仓库克隆并导入");
                    return store.refreshFleet(true);
                  })
                  .then(() => {
                    onDone?.();
                  })
                  .catch((e) => setLocalError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              克隆并登记
            </ActionButton>
          </div>
        </div>
      ) : (
        <div className="workspace-stack">
          {(store.fleet?.scan_roots ?? []).length === 0 ? (
            <EmptyState summary="尚未配置自动扫描根目录" />
          ) : (
            <SurfacePanel flush>
              {(store.fleet?.scan_roots ?? []).map((rootDir) => (
                <ListRow
                  key={rootDir}
                  leading={<IconTile icon="folder" tone="blue" />}
                  title={<PathChip path={rootDir} maxChars={56} />}
                  actions={
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      busy={busyKey === `rmroot:${rootDir}`}
                      onClick={() => {
                        setBusyKey(`rmroot:${rootDir}`);
                        setLocalError(null);
                        void berthApi
                          .manageScanRoot("remove", rootDir)
                          .then(() => store.refreshFleet(true))
                          .then(() => store.showToast("已移除扫描根目录"))
                          .catch((e) => setLocalError(classifyError(e as Error)))
                          .finally(() => setBusyKey(null));
                      }}
                    >
                      移除
                    </ActionButton>
                  }
                />
              ))}
            </SurfacePanel>
          )}
          <div className="toolbar-row">
            <DirectoryPicker
              value={newScanRoot}
              onChange={setNewScanRoot}
              placeholder="选择要加入扫描的根目录…"
              title="选择扫描根目录"
            />
            <ActionButton
              size="sm"
              variant="primary"
              busy={busyKey === "addScanRoot"}
              disabled={!newScanRoot.trim()}
              disabledReason={!newScanRoot.trim() ? "请先选择要加入自动扫描的根目录" : undefined}
              onClick={() => {
                const dir = newScanRoot.trim();
                if (!dir) return;
                setBusyKey("addScanRoot");
                setLocalError(null);
                void berthApi
                  .manageScanRoot("add", dir)
                  .then(() => {
                    setNewScanRoot("");
                    return store.refreshFleet(true);
                  })
                  .then(() => store.showToast("已添加扫描根目录"))
                  .catch((e) => setLocalError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              添加根目录
            </ActionButton>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 一级菜单「工作 · 项目」工作区（ADR 0020 / 0040）：
 * - `local`：极简一级列表 / 宫格视图，点击项目或导入时在右侧上下文操作区展开完整项目操作台；
 * - `remote` / `starred`：纯净单栏 GitHub 仓库与星标管理，不启用右侧面板，克隆时跳转至本地项目克隆面板。
 */
export function ProjectsWorkspace() {
  const store = useBerthStore();
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [projectMenu, setProjectMenu] = useState<{ project: ProjectSummary; anchor: MenuAnchorPoint } | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [delMirror, setDelMirror] = useState(true);
  const [delLocal, setDelLocal] = useState(true);
  const [delRemote, setDelRemote] = useState(false);
  const [delRepoConfirm, setDelRepoConfirm] = useState("");
  const [deleteError, setDeleteError] = useState<StructuredUIError | null>(null);
  const [remoteDeleteTarget, setRemoteDeleteTarget] = useState<{ repo: GitHubRepoItem; cloned: boolean } | null>(null);
  const [remoteDeleteConfirm, setRemoteDeleteConfirm] = useState("");
  const [remoteDeleteError, setRemoteDeleteError] = useState<StructuredUIError | null>(null);
  const [remoteQuery, setRemoteQuery] = useState("");
  const [remoteFilter, setRemoteFilter] = useState<"all" | "uncloned" | "archived">("all");
  const [starQuery, setStarQuery] = useState("");
  const [starFilter, setStarFilter] = useState<"all" | "stale">("all");
  const [selectedStars, setSelectedStars] = useState<Set<string>>(() => new Set());
  const [readmeTarget, setReadmeTarget] = useState<RepoReadmeTarget | null>(null);
  const [readmeData, setReadmeData] = useState<GitHubRepoReadme | null>(null);
  const [readmeLoading, setReadmeLoading] = useState(false);
  const [readmeError, setReadmeError] = useState<StructuredUIError | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  // 删除权限授权成功后自动勾选「同时删除 GitHub 远端仓库」，仍需输入仓库全名确认。
  const handledDeleteFlow = useRef(store.githubAuth?.device_flow?.started_at ?? "");
  const deleteFlow = store.githubAuth?.device_flow;
  useEffect(() => {
    if (!deleteTargetId || !deleteFlow) return;
    if (deleteFlow.purpose !== "delete_scope" || deleteFlow.status !== "authorized") return;
    const key = deleteFlow.started_at ?? "";
    if (handledDeleteFlow.current === key) return;
    handledDeleteFlow.current = key;
    setDelRemote(true);
  }, [deleteFlow, deleteTargetId]);

  const lastOpenProjectIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (store.openProjectId && store.openProjectId !== lastOpenProjectIdRef.current) {
      lastOpenProjectIdRef.current = store.openProjectId;
      store.focusRightDock({
        entityType: "project",
        entityId: store.openProjectId,
        workspace: "projects",
        forceOpen: true,
      });
    }
  }, [store.openProjectId, store.focusRightDock]);

  const readmeReqRef = useRef(0);
  const openRepoReadme = (target: RepoReadmeTarget) => {
    setReadmeTarget(target);
    setReadmeData(null);
    setReadmeError(null);
    setReadmeLoading(true);
    const reqId = ++readmeReqRef.current;
    void berthApi
      .getGitHubRepoReadme(target.repo)
      .then((res) => {
        if (readmeReqRef.current !== reqId) return;
        setReadmeData(res);
      })
      .catch((e) => {
        if (readmeReqRef.current !== reqId) return;
        setReadmeError(classifyError(e as Error));
      })
      .finally(() => {
        if (readmeReqRef.current === reqId) setReadmeLoading(false);
      });
  };

  useEffect(() => {
    if (store.projectsTab === "remote" || store.projectsTab === "starred") {
      void store.refreshGitHubAuth();
      void store.refreshGitHubCatalog("", { reuse: true });
    }
  }, [store.projectsTab, store.refreshGitHubAuth, store.refreshGitHubCatalog]);

  const rawProjects = store.fleet?.projects ?? [];
  const activeProjects = useMemo(() => rawProjects.filter((p) => !p.archived), [rawProjects]);

  const unregByProj = useMemo(() => {
    const map = new Map<string, number>();
    for (const u of store.runtime?.unregistered ?? []) {
      if (u.project_id) map.set(u.project_id, (map.get(u.project_id) ?? 0) + 1);
    }
    return map;
  }, [store.runtime?.unregistered]);

  const filteredActive = useMemo(() => {
    const q = store.searchQuery.trim().toLowerCase();
    return activeProjects.filter((p) => {
      if (store.fleetFilter === "running" && p.running_count === 0) return false;
      if (store.fleetFilter === "dirty" && p.git.dirty_count === 0 && p.git.unpushed_count === 0) return false;
      if (store.fleetFilter === "artifacts" && p.artifact_bytes <= 0) return false;
      if (store.fleetFilter === "unregistered" && !unregByProj.get(p.id)) return false;
      if (q && !`${p.name} ${p.local_path} ${p.git.branch ?? ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [activeProjects, store.fleetFilter, store.searchQuery, unregByProj]);

  const archivedProjects = useMemo(() => {
    const q = store.searchQuery.trim().toLowerCase();
    return rawProjects.filter((p) => {
      if (!p.archived) return false;
      if (q && !`${p.name} ${p.local_path} ${p.git.branch ?? ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rawProjects, store.searchQuery]);

  const grouped = useMemo(() => groupProjectsByActivity(filteredActive), [filteredActive]);
  const editors = (store.openersOverview?.openers ?? []).filter((o) => o.kind === "editor");
  const terminals = (store.openersOverview?.openers ?? []).filter((o) => o.kind === "terminal");
  const defaultEditorId = store.openersOverview?.preference.defaults?.editor ?? editors[0]?.id ?? "zed";
  const defaultTerminalId =
    store.openersOverview?.preference.defaults?.terminal ?? terminals.find((t) => t.ready)?.id ?? terminals[0]?.id ?? "";

  const openProjectMenu = (project: ProjectSummary, event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setProjectMenu({ project, anchor: menuAnchor(event) });
  };

  const openCloneRightPane = (cloneUrl: string) => {
    store.setProjectsTab("local");
    store.focusRightDock({
      entityType: "project-import",
      entityId: "import",
      workspace: "projects",
      extra: { mode: "clone", cloneUrl },
      forceOpen: true,
    });
  };

  if (!store.fleet && store.projectsTab === "local") {
    return (
      <SkeletonPanel rows={4} variant="cards" error={store.readErrors.fleet} onRetry={() => void store.refreshFleet(true)} />
    );
  }

  const openDeletePanel = (p: ProjectSummary) => {
    setDeleteTargetId(p.id);
    setDeleteError(null);
    setDelMirror(true);
    setDelLocal(p.git.dirty_count === 0 && p.git.unpushed_count === 0);
    setDelRemote(false);
    setDelRepoConfirm("");
  };

  const closeDeleteDialog = () => {
    setDeleteTargetId(null);
    setDeleteError(null);
  };

  const canDeleteRemoteRepo =
    store.githubAuth?.state === "authorized" && Boolean(store.githubAuth?.has_delete_scope);

  const getRemoteDeleteTooltip = (repoFullName: string): string => {
    if (canDeleteRemoteRepo) {
      return `删除远端仓库 ${repoFullName}（不可撤销）`;
    }
    if (store.githubAuth?.state === "authorized") {
      return "缺少 GitHub delete_repo 权限，点击打开授权窗口";
    }
    return "GitHub 尚未完成登录授权，点击打开授权窗口";
  };

  const openRemoteDeleteDialog = (repo: GitHubRepoItem, cloned: boolean) => {
    setRemoteDeleteTarget({ repo, cloned });
    setRemoteDeleteConfirm("");
    setRemoteDeleteError(null);
  };

  const closeRemoteDeleteDialog = () => {
    setRemoteDeleteTarget(null);
    setRemoteDeleteConfirm("");
    setRemoteDeleteError(null);
  };

  const renderRemoteDeleteDialog = () => {
    const target = remoteDeleteTarget;
    const repoFullName = target?.repo.name_with_owner ?? "";
    const busy = Boolean(repoFullName) && busyKey === `ghdel:${repoFullName}`;
    const authPurpose: DeviceFlowPurpose =
      store.githubAuth?.state === "authorized" ? "delete_scope" : "login";
    const canConfirmDelete =
      canDeleteRemoteRepo && !busy && Boolean(repoFullName) && remoteDeleteConfirm.trim() === repoFullName;

    const submitRemoteDelete = () => {
      if (!target || !canConfirmDelete) return;
      setBusyKey(`ghdel:${repoFullName}`);
      setRemoteDeleteError(null);
      void berthApi
        .mutateRemoteGitHubRepo(repoFullName, "delete", remoteDeleteConfirm.trim())
        .then(() => {
          store.removeGitHubRepoState(repoFullName);
          if (readmeTarget?.repo.toLowerCase() === repoFullName.toLowerCase()) {
            setReadmeTarget(null);
          }
          closeRemoteDeleteDialog();
          store.showToast(`已删除远端仓库 ${repoFullName}`);
        })
        .catch((e) => {
          const uiErr = classifyError(e as Error);
          setRemoteDeleteError(uiErr);
          if (uiErr.code === "gh_missing_delete_scope" || uiErr.code === "gh_unauthenticated") {
            void store.refreshGitHubAuth();
          }
        })
        .finally(() => setBusyKey(null));
    };

    return (
      <OverlayDialog
        open={Boolean(target)}
        label={canDeleteRemoteRepo ? "删除远端仓库" : "授权删除远端仓库"}
        onCancel={busy ? () => undefined : closeRemoteDeleteDialog}
      >
        {target ? (
          <>
            <h3 className="drawer-title">
              {canDeleteRemoteRepo
                ? "删除远端仓库"
                : authPurpose === "delete_scope"
                  ? "追加远端仓库删除授权"
                  : "登录并授权 GitHub"}
            </h3>
            <SunkenGroove>
              <div className="groove-row">
                <span className="toolbar-row">
                  <code>{repoFullName}</code>
                  <CopyPill value={repoFullName} label="复制" title={`点击复制 ${repoFullName}`} />
                </span>
                <StatusBadge
                  tone={target.repo.is_private ? "neutral" : "info"}
                  label={target.repo.is_private ? "私有" : "公开"}
                />
              </div>
            </SunkenGroove>

            {!canDeleteRemoteRepo ? (
              <>
                <GitHubDeviceAuth
                  purpose={authPurpose}
                  session={store.githubAuth?.device_flow}
                  idleText={
                    authPurpose === "delete_scope"
                      ? "当前 gh 令牌不含 delete_repo 权限，完成一次设备码授权后将自动解锁远端删除（无需刷新页面）"
                      : "当前 gh 尚未完成登录授权，完成设备码登录后即可继续管理远端仓库"
                  }
                  startLabel="获取授权码"
                  onStart={() => store.startGitHubDeviceAuth(authPurpose)}
                  onCancel={store.cancelGitHubDeviceAuth}
                  onAuthorized={() => {
                    void store.refreshGitHubAuth();
                  }}
                />
                <FeedbackBanner error={remoteDeleteError} onDismiss={() => setRemoteDeleteError(null)} />
                <div className="dialog-actions">
                  <ActionButton onClick={closeRemoteDeleteDialog}>取消</ActionButton>
                </div>
              </>
            ) : (
              <>
                <div className="confirm-dialog-consequence">
                  {target.cloned
                    ? "将永久删除 GitHub 上的远端仓库、Issues、PR 与 Release，操作无法撤回；本机已克隆目录将保留。"
                    : "将永久删除 GitHub 上的远端仓库、Issues、PR 与 Release，操作无法撤回。"}
                </div>
                <div className="confirm-dialog-field">
                  <span id="remote-delete-confirm-label" className="confirm-dialog-label">
                    {`输入仓库全名 ${repoFullName} 确认删除`}
                  </span>
                  <TextField
                    data-autofocus=""
                    aria-labelledby="remote-delete-confirm-label"
                    value={remoteDeleteConfirm}
                    placeholder={repoFullName}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setRemoteDeleteConfirm(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && canConfirmDelete) {
                        event.preventDefault();
                        submitRemoteDelete();
                      }
                    }}
                  />
                </div>
                <FeedbackBanner error={remoteDeleteError} onDismiss={() => setRemoteDeleteError(null)} />
                <div className="dialog-actions">
                  <ActionButton disabled={busy} onClick={closeRemoteDeleteDialog}>
                    取消
                  </ActionButton>
                  <ActionButton
                    variant="danger-solid"
                    busy={busy}
                    disabled={!canConfirmDelete}
                    disabledReason={
                      !canDeleteRemoteRepo
                        ? "尚未取得 GitHub delete_repo 授权"
                        : remoteDeleteConfirm.trim() !== repoFullName
                          ? `请输入完整仓库全名 ${repoFullName} 确认删除`
                          : undefined
                    }
                    onClick={submitRemoteDelete}
                  >
                    永久删除远端仓库
                  </ActionButton>
                </div>
              </>
            )}
          </>
        ) : null}
      </OverlayDialog>
    );
  };

  const deleteTarget = deleteTargetId ? rawProjects.find((p) => p.id === deleteTargetId) ?? null : null;

  const renderDeleteDialog = () => {
    const p = deleteTarget;
    const repoSlug = p ? extractRepoSlug(p.remote_url) : undefined;
    const hasUnsavedGit = p ? p.git.dirty_count > 0 || p.git.unpushed_count > 0 : false;
    const hasDeleteScope = Boolean(store.githubAuth?.has_delete_scope);
    return (
      <ConfirmDialog
        open={Boolean(p)}
        danger
        title="删除项目"
        items={p ? [p.name, ...(repoSlug ? [repoSlug] : [])] : []}
        consequence={
          delRemote
            ? "GitHub 上的删除无法撤回。"
            : delLocal && !hasUnsavedGit
              ? "所选本地目录将移入系统回收站，可以恢复。"
              : hasUnsavedGit
                ? "本地目录因存在未提交或未推送改动被拦截，不会删除任何内容。"
                : "未选择任何删除操作。"
        }
        confirmation={delRemote && repoSlug ? {
          label: `输入仓库全名 ${repoSlug} 确认删除`,
          expected: repoSlug,
          value: delRepoConfirm,
          onChange: setDelRepoConfirm,
        } : undefined}
        confirmLabel={delRemote ? (delLocal ? "删除本地与远端" : "删除远端仓库") : "移入回收站"}
        disabled={(!delLocal && !delRemote) || (delRemote && (!repoSlug || !hasDeleteScope))}
        busy={Boolean(p) && busyKey === `del:${p?.id}`}
        error={deleteError}
        onCancel={closeDeleteDialog}
        onConfirm={() => {
          if (!p) return;
          setBusyKey(`del:${p.id}`);
          setDeleteError(null);
          void berthApi
            .deleteProjectLifecycle({
              project_id: p.id,
              mirror_backup: delMirror,
              trash_local: delLocal,
              delete_remote: delRemote,
              confirm_repo: delRepoConfirm.trim(),
              confirm: { confirmed: true },
            })
            .then(
              () => {
                closeDeleteDialog();
                store.showToast("删除任务已启动，可在活动窗口查看");
                return Promise.all([store.refreshFleet(true), store.refreshActivityData()])
                  .then(() => undefined)
                  .catch((e) => setLocalError(classifyError(e as Error)));
              },
              (e) => setDeleteError(classifyError(e as Error)),
            )
            .finally(() => setBusyKey(null));
        }}
      >
        <SettingRow
          title={
            hasUnsavedGit
              ? "本地仓库有未提交或未推送改动（按规则拦截本地目录删除）"
              : "本地工作区干净，移入系统回收站后可恢复"
          }
        >
          <Checkbox label="先做 git clone --mirror 完整镜像备份" checked={delMirror} onChange={setDelMirror} />
          <Checkbox label="本地目录移入回收站" checked={delLocal} disabled={hasUnsavedGit} onChange={setDelLocal} />
          {repoSlug ? (
            <Checkbox
              label="同时删除 GitHub 远端仓库（不可撤销）"
              checked={delRemote}
              disabled={!hasDeleteScope}
              onChange={setDelRemote}
            />
          ) : null}
        </SettingRow>
        {repoSlug && !hasDeleteScope ? (
          <GitHubDeviceAuth
            purpose="delete_scope"
            session={store.githubAuth?.device_flow}
            idleText="当前 gh 令牌不含 delete_repo 权限，删除远端仓库前需要先追加授权"
            startLabel="获取授权码"
            onStart={() => store.startGitHubDeviceAuth("delete_scope")}
            onCancel={store.cancelGitHubDeviceAuth}
          />
        ) : null}
      </ConfirmDialog>
    );
  };

  const renderProjectCard = (p: ProjectSummary) => {
    const svcs = store.serviceStates.filter((s) => s.project_id === p.id);
    const unregCnt = unregByProj.get(p.id) ?? 0;
    const isSelected = store.rightDockFocus?.entityType === "project" && store.rightDockFocus?.entityId === p.id;
    const dotTone = p.running_count > 0 ? (unregCnt > 0 ? "warn" : "ok") : "neutral";
    const activePort = svcs.find((s) => s.pid > 0 && (s.port ?? 0) > 0)?.port ?? svcs.find((s) => (s.port ?? 0) > 0)?.port;
    const subtitleText =
      p.running_count > 0
        ? `${p.running_count} 个服务运行中`
        : p.git.last_commit_at
          ? `最近提交 ${formatRelativeTime(p.git.last_commit_at)}`
          : p.kind;

    return (
      <FoldCard
        key={p.id}
        id={`project-card-${p.id}`}
        selected={isSelected}
        onSelect={() =>
          store.focusRightDock({
            entityType: "project",
            entityId: p.id,
            workspace: "projects",
            title: p.name,
            forceOpen: true,
          })
        }
        onContextMenu={(e) => openProjectMenu(p, e)}
        onMiddleClick={
          store.middleClickNewWindow
            ? () => {
                void berthApi
                  .openProjectWindow(p.id, p.name, "services")
                  .catch((err) => setLocalError(classifyError(err as Error)));
              }
            : undefined
        }
        icon="fleet"
        iconSrc={p.logo_data_url}
        dotTone={dotTone}
        title={p.name}
        subtitle={subtitleText}
        badges={
          <div className="toolbar-row">
            <span className="fold-card-meta-inline">
              <Tooltip label={p.git.branch ? `当前分支：${p.git.branch} · 目录：${p.local_path}` : p.local_path}>
                <span>{p.git.branch || p.kind}</span>
              </Tooltip>
              {p.artifact_bytes > 0 ? (
                <span className="tabular-nums">· 产物 {formatBytes(p.artifact_bytes)}</span>
              ) : null}
            </span>
            {p.git.dirty_count > 0 || p.git.unpushed_count > 0 ? (
              <TagPill
                tone="accent"
                label={p.git.dirty_count > 0 ? `${p.git.dirty_count} 未提交` : `${p.git.unpushed_count} 未推送`}
                title={[
                  p.git.dirty_count > 0 ? `${p.git.dirty_count} 处未提交改动` : "",
                  p.git.unpushed_count > 0 ? `${p.git.unpushed_count} 个提交未推送` : "",
                  "删除本地目录时将自动拦截保护",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              />
            ) : null}
            {unregCnt > 0 ? (
              <StatusBadge
                tone="warn"
                label={`未登记 ${unregCnt}`}
                tooltip={`检测到 ${unregCnt} 个属于此项目目录但尚未纳入受管服务的进程`}
              />
            ) : null}
          </div>
        }
        summaryRight={
          p.running_count > 0 || activePort ? (
            <div className="toolbar-row">
              {p.running_count > 0 ? (
                <StatusBadge
                  tone="ok"
                  label={`${p.running_count} 运行中`}
                  tooltip={`${p.running_count} 个受管服务正在运行`}
                />
              ) : null}
              {activePort ? (
                <CopyPill
                  label={`:${activePort}`}
                  value={`http://localhost:${activePort}`}
                  title={`点击在浏览器打开 http://localhost:${activePort}`}
                  onActivate={() =>
                    void berthApi
                      .openLocalURL(activePort)
                      .catch((e) => setLocalError(classifyError(e as Error)))
                  }
                />
              ) : null}
            </div>
          ) : null
        }
        actions={
          <div className="toolbar-row">
            <ActionButton
              size="sm"
              icon={p.running_count > 0 ? "stop" : "play"}
              variant={p.running_count > 0 ? "secondary" : "primary"}
              onClick={() => {
                const action = p.running_count > 0 ? "stop" : "start";
                void store
                  .controlServices(action, p.id)
                  .then((ok) => {
                    if (!ok && action === "start") {
                      store.focusRightDock({
                        entityType: "project",
                        entityId: p.id,
                        tab: "services",
                        workspace: "projects",
                        title: p.name,
                        forceOpen: true,
                      });
                    }
                  })
                  .catch((e) => setLocalError(classifyError(e as Error)));
              }}
            >
              {p.running_count > 0 ? "停止" : "启动"}
            </ActionButton>
            <IconButton
              icon="menu"
              label={`更多操作 · ${p.name}`}
              expanded={projectMenu?.project.id === p.id}
              onClick={(e) => openProjectMenu(p, e)}
            />
          </div>
        }
      />
    );
  };

  const remoteUnclonedCount = store.githubRepos.filter(
    (r) => !rawProjects.some((p) => (p.remote_url ?? "").toLowerCase().includes(r.name_with_owner.toLowerCase())),
  ).length;
  const remoteArchivedCount = store.githubRepos.filter((r) => Boolean(r.is_archived)).length;
  const filteredRemoteRepos = store.githubRepos.filter((r) => {
    const cloned = rawProjects.some((p) => (p.remote_url ?? "").toLowerCase().includes(r.name_with_owner.toLowerCase()));
    if (remoteFilter === "uncloned" && cloned) return false;
    if (remoteFilter === "archived" && !r.is_archived) return false;
    if (remoteQuery) {
      const hay = `${r.name_with_owner} ${r.description ?? ""} ${r.primary_language ?? ""} ${(r.topics ?? []).join(" ")}`.toLowerCase();
      if (!hay.includes(remoteQuery.toLowerCase())) return false;
    }
    return true;
  });

  const staleDays = store.sync?.github?.stale_days ?? 365;
  const staleStarCount = store.starredRepos.filter(
    (s) => Boolean(s.pushed_at) && Date.now() - Date.parse(s.pushed_at!) > staleDays * 86400000,
  ).length;
  const filteredStarredRepos = store.starredRepos.filter((s) => {
    if (starFilter === "stale") {
      if (!(Boolean(s.pushed_at) && Date.now() - Date.parse(s.pushed_at!) > staleDays * 86400000)) return false;
    }
    if (starQuery) {
      const hay = `${s.full_name} ${s.description ?? ""} ${s.language ?? ""} ${(s.topics ?? []).join(" ")}`.toLowerCase();
      if (!hay.includes(starQuery.toLowerCase())) return false;
    }
    return true;
  });
  const githubError = store.githubReadError;
  const githubBlocked = isGitHubAuthBlocked(store.githubAuth, githubError);
  const refreshGitHubAll = () => {
    void store.refreshGitHubAuth();
    void store.refreshGitHubCatalog().catch((e) => setLocalError(classifyError(e as Error)));
  };
  const allStarsSelected =
    filteredStarredRepos.length > 0 && filteredStarredRepos.every((s) => selectedStars.has(s.full_name));

  const runningActiveCount = activeProjects.filter((p) => p.running_count > 0).length;
  const dirtyActiveCount = activeProjects.filter((p) => p.git.dirty_count > 0 || p.git.unpushed_count > 0).length;
  const artifactTotalBytes = activeProjects.reduce((sum, p) => sum + (p.artifact_bytes || 0), 0);
  const artifactProjectCount = activeProjects.filter((p) => p.artifact_bytes > 0).length;

  return (
    <ViewStage activeKey={store.projectsTab} className="workspace-stack">
      <div className="workspace-stack">
        <FeedbackBanner error={localError ?? store.readErrors.fleet ?? null} onDismiss={() => setLocalError(null)} />

        {store.projectsTab === "local" ? (
          <>
            {activeProjects.length > 0 ? (
              <MetricStrip
                ariaLabel="项目态势摘要"
                items={[
                  {
                    key: "all",
                    label: "本机项目",
                    value: String(activeProjects.length),
                    sub: archivedProjects.length > 0 ? `另有 ${archivedProjects.length} 个已归档` : `${store.fleet?.scan_roots.length ?? 0} 个扫描根目录`,
                    onClick: () => store.setFleetFilter("all"),
                  },
                  {
                    key: "running",
                    label: "运行中",
                    value: String(runningActiveCount),
                    sub: runningActiveCount > 0 ? "点击只看运行中" : "当前无活跃服务",
                    tone: runningActiveCount > 0 ? "ok" : "neutral",
                    onClick: () => store.setFleetFilter(runningActiveCount > 0 ? "running" : "all"),
                  },
                  {
                    key: "dirty",
                    label: "待提交 / 推送",
                    value: String(dirtyActiveCount),
                    sub: dirtyActiveCount > 0 ? "含本地改动或未推送提交" : "全部工作区干净",
                    tone: "neutral",
                    onClick: () => store.setFleetFilter(dirtyActiveCount > 0 ? "dirty" : "all"),
                  },
                  {
                    key: "artifacts",
                    label: "构建产物",
                    value: artifactTotalBytes > 0 ? formatBytes(artifactTotalBytes) : "0 B",
                    sub: artifactProjectCount > 0 ? `分布在 ${artifactProjectCount} 个项目` : "无大型产物残留",
                    onClick: () => store.setFleetFilter(artifactProjectCount > 0 ? "artifacts" : "all"),
                  },
                ]}
              />
            ) : null}

            {activeProjects.length > 0 ? (
              <TuckStrip
                title="项目与仓库分布图表"
                summary={`共 ${activeProjects.length} 个本地项目 · ${runningActiveCount} 运行中 · ${dirtyActiveCount} 有改动`}
                storageKey="projects.overviewCharts"
                defaultOpen={false}
              >
                <FleetOverviewCharts
                  projects={activeProjects}
                  onSelectProject={(proj) => {
                    store.focusRightDock({
                      entityType: "project",
                      entityId: proj.id,
                      workspace: "projects",
                      title: proj.name,
                      forceOpen: true,
                    });
                    document.getElementById(`project-card-${proj.id}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                  }}
                  onFilterByChart={(kind) => store.setFleetFilter(kind)}
                />
              </TuckStrip>
            ) : null}

            <div className="desktop-toolbar">
              <div className="desktop-toolbar-lead">
                <SearchField label="搜索项目" value={store.searchQuery} onChange={store.setSearchQuery} placeholder="搜索项目…" />
                <FilterChipBar<FleetFilter>
                  ariaLabel="项目筛选"
                  value={store.fleetFilter}
                  onChange={store.setFleetFilter}
                  items={[
                    { value: "all", label: "全部", count: activeProjects.length },
                    { value: "running", label: "运行中", count: runningActiveCount },
                    { value: "dirty", label: "有改动", count: dirtyActiveCount },
                  ]}
                  moreLabel="更多筛选"
                  moreItems={[
                    { value: "artifacts", label: "有构建产物", count: artifactProjectCount },
                    {
                      value: "unregistered",
                      label: "有未登记进程",
                      count: activeProjects.filter((p) => Boolean(unregByProj.get(p.id))).length,
                    },
                  ]}
                />
              </div>
              <div className="desktop-toolbar-actions">
                <SegmentedPicker
                  size="sm"
                  ariaLabel="视图模式"
                  value={viewMode}
                  onChange={setViewMode}
                  options={[
                    { value: "list", label: "列表" },
                    { value: "grid", label: "宫格" },
                  ]}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  icon="plus"
                  onClick={() =>
                    store.focusRightDock({
                      entityType: "project-import",
                      entityId: "import",
                      workspace: "projects",
                      extra: { mode: "scan" },
                      forceOpen: true,
                    })
                  }
                >
                  导入
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  icon="refresh"
                  onClick={() => {
                    void Promise.all([store.refreshFleet(true), store.refreshRuntime(true)]);
                  }}
                >
                  刷新
                </ActionButton>
              </div>
            </div>

            {[
              { key: "running", title: "运行中", list: grouped.running, defaultOpen: true },
              { key: "recent", title: "最近 30 天活跃", list: grouped.recent, defaultOpen: true },
              { key: "idle", title: "闲置超过 30 天", list: grouped.idle, defaultOpen: false },
            ].map((sec) =>
              sec.list.length > 0 ? (
                <CollapsibleGroup
                  key={sec.key}
                  title={sec.title}
                  count={sec.list.length}
                  defaultOpen={Boolean(store.searchQuery) || store.fleetFilter !== "all" || sec.defaultOpen}
                  summary={sec.list.slice(0, 5).map((p) => p.name).join("、")}
                >
                  {viewMode === "grid" ? (
                    <div className="app-cards-grid">{sec.list.map(renderProjectCard)}</div>
                  ) : (
                    <FoldCardGroup>{sec.list.map(renderProjectCard)}</FoldCardGroup>
                  )}
                </CollapsibleGroup>
              ) : null,
            )}

            {archivedProjects.length > 0 ? (
              <CollapsibleGroup
                title="已归档"
                count={archivedProjects.length}
                defaultOpen={false}
                summary={archivedProjects.slice(0, 5).map((p) => p.name).join("、")}
              >
                <SurfacePanel flush>
                  {archivedProjects.map((p) => {
                    const isSelected =
                      store.rightDockFocus?.entityType === "project" && store.rightDockFocus?.entityId === p.id;
                    return (
                      <ListRow
                        key={p.id}
                        selected={isSelected}
                        onActivate={() =>
                          store.focusRightDock({
                            entityType: "project",
                            entityId: p.id,
                            workspace: "projects",
                            title: p.name,
                            forceOpen: true,
                          })
                        }
                        onContextMenu={(e) => openProjectMenu(p, e)}
                        leading={<IconTile icon="fleet" iconSrc={p.logo_data_url} tone="neutral" />}
                        title={p.name}
                        meta={
                          <>
                            <span>已归档</span>
                            {p.artifact_bytes > 0 ? (
                              <span className="tabular-nums">· 产物 {formatBytes(p.artifact_bytes)}</span>
                            ) : null}
                          </>
                        }
                        detail={<PathChip path={p.local_path} maxChars={52} />}
                        actions={
                          <span className="toolbar-row">
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              busy={busyKey === `unarch:${p.id}`}
                              onClick={() => {
                                setBusyKey(`unarch:${p.id}`);
                                void berthApi
                                  .setProjectArchived(p.id, false)
                                  .then(() => store.refreshFleet(true))
                                  .then(() => store.showToast(`已恢复项目 ${p.name}`))
                                  .catch((e) => setLocalError(classifyError(e as Error)))
                                  .finally(() => setBusyKey(null));
                              }}
                            >
                              恢复
                            </ActionButton>
                            <IconButton
                              icon="menu"
                              label={`更多操作 · ${p.name}`}
                              expanded={projectMenu?.project.id === p.id}
                              onClick={(e) => openProjectMenu(p, e)}
                            />
                          </span>
                        }
                      />
                    );
                  })}
                </SurfacePanel>
              </CollapsibleGroup>
            ) : null}

            {filteredActive.length === 0 && archivedProjects.length === 0 ? (
              <EmptyState
                summary="没有匹配的本地项目"
                actionLabel="重置筛选"
                onAction={() => {
                  store.setFleetFilter("all");
                  store.setSearchQuery("");
                }}
              />
            ) : null}
          </>
        ) : null}

        {store.projectsTab === "remote" ? (
          <>
            <div className="desktop-toolbar">
              <div className="desktop-toolbar-lead">
                <SearchField label="搜索远端仓库" value={remoteQuery} onChange={setRemoteQuery} placeholder="搜索仓库名、简介或标签…" />
                <FilterChipBar<"all" | "uncloned" | "archived">
                  ariaLabel="筛选远端仓库"
                  value={remoteFilter}
                  onChange={setRemoteFilter}
                  items={[
                    { value: "all", label: "全部", count: store.githubRepos.length },
                    { value: "uncloned", label: "本机未克隆", count: remoteUnclonedCount },
                    { value: "archived", label: "远端已归档", count: remoteArchivedCount },
                  ]}
                />
              </div>
              <div className="desktop-toolbar-actions">
                <GitHubAccountPill
                  auth={store.githubAuth}
                  onOpenSettings={() => store.navigate({ workspace: "settings", settingsTab: "accounts" })}
                />
                <ActionButton size="sm" variant="ghost" icon="refresh" onClick={refreshGitHubAll}>
                  刷新
                </ActionButton>
              </div>
            </div>

            <GitHubAuthGate
              auth={store.githubAuth}
              readError={githubError}
              hasCachedData={store.githubRepos.length > 0}
              featureLabel="GitHub 远端仓库"
              onRetry={refreshGitHubAll}
              onDismissError={store.clearGitHubReadError}
              onStartAuth={() => store.startGitHubDeviceAuth("login")}
              onCancelAuth={store.cancelGitHubDeviceAuth}
              onAuthorized={refreshGitHubAll}
              onOpenSettings={() => store.navigate({ workspace: "settings", settingsTab: "accounts" })}
            />

            {!githubBlocked || store.githubRepos.length > 0 ? (
              <SurfacePanel title="GitHub 远端仓库" flush>
                {filteredRemoteRepos.length === 0 ? (
                  <EmptyState
                    summary={
                      store.githubRepos.length > 0
                        ? "没有匹配的远端仓库"
                        : "当前 GitHub 账号下还没有仓库"
                    }
                  />
                ) : (
                  filteredRemoteRepos.map((r) => {
                    const cloned = rawProjects.some((p) =>
                      (p.remote_url ?? "").toLowerCase().includes(r.name_with_owner.toLowerCase()),
                    );
                    const openSheet = () =>
                      openRepoReadme({
                        repo: r.name_with_owner,
                        description: r.description,
                        language: r.primary_language,
                        stars: r.stargazer_count,
                        forks: r.fork_count,
                        topics: r.topics,
                        homepage: r.homepage_url,
                        license: r.license,
                        defaultBranch: r.default_branch,
                        htmlUrl: r.url,
                        archived: r.is_archived,
                        isPrivate: r.is_private,
                        cloned,
                        managedRepo: r,
                      });
                    return (
                      <ListRow
                        key={r.name_with_owner}
                        leading={<IconTile icon={r.is_private ? "lock" : "globe"} tone={cloned ? "teal" : "neutral"} />}
                        title={
                          <Tooltip label={r.url || r.name_with_owner}>
                            <span>{r.name_with_owner}</span>
                          </Tooltip>
                        }
                        meta={
                          <>
                            <span>{r.is_private ? "私有" : "公开"}</span>
                            {r.primary_language ? <span> · {r.primary_language}</span> : null}
                            {(r.stargazer_count ?? 0) > 0 ? (
                              <span className="tabular-nums"> · ★ {r.stargazer_count}</span>
                            ) : null}
                            {r.updated_at ? (
                              <span> · <RelativeTime iso={r.updated_at} /></span>
                            ) : null}
                          </>
                        }
                        detail={
                          r.description || (r.topics && r.topics.length > 0) ? (
                            <span className="toolbar-row">
                              {r.description ? <span>{r.description}</span> : null}
                              {(r.topics ?? []).slice(0, 3).map((t) => (
                                <span key={t} className="repo-topic">{t}</span>
                              ))}
                            </span>
                          ) : undefined
                        }
                        status={
                          r.is_archived ? (
                            <TagPill tone="muted" label="只读归档" />
                          ) : cloned ? (
                            <StatusBadge tone="ok" label="已克隆" />
                          ) : undefined
                        }
                        onActivate={openSheet}
                        actions={
                          <span className="row-hover-actions toolbar-row">
                            <ActionButton size="sm" variant="ghost" onClick={openSheet}>
                              README
                            </ActionButton>
                            {!cloned ? (
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                onClick={() => openCloneRightPane(r.url || r.name_with_owner)}
                              >
                                克隆
                              </ActionButton>
                            ) : null}
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              busy={busyKey === `gharch:${r.name_with_owner}`}
                              onClick={() => {
                                setBusyKey(`gharch:${r.name_with_owner}`);
                                void berthApi
                                  .mutateRemoteGitHubRepo(r.name_with_owner, r.is_archived ? "unarchive" : "archive")
                                  .then(() => store.refreshGitHubCatalog())
                                  .then(() => store.showToast("已更新远端仓库归档状态"))
                                  .catch((e) => setLocalError(classifyError(e as Error)))
                                  .finally(() => setBusyKey(null));
                              }}
                            >
                              {r.is_archived ? "取消归档" : "归档"}
                            </ActionButton>
                            {r.url ? (
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                icon="external"
                                title="在浏览器打开"
                                onClick={() =>
                                  void berthApi.openExternalURL(r.url!).catch((e) => setLocalError(classifyError(e as Error)))
                                }
                              >
                                网页
                              </ActionButton>
                            ) : null}
                            <ActionButton
                              size="sm"
                              variant={canDeleteRemoteRepo ? "danger" : "ghost"}
                              icon={canDeleteRemoteRepo ? "trash" : "lock"}
                              title={getRemoteDeleteTooltip(r.name_with_owner)}
                              busy={busyKey === `ghdel:${r.name_with_owner}`}
                              onClick={() => openRemoteDeleteDialog(r, cloned)}
                            >
                              删除
                            </ActionButton>
                          </span>
                        }
                      />
                    );
                  })
                )}
              </SurfacePanel>
            ) : null}
          </>
        ) : null}

        {store.projectsTab === "starred" ? (
          <>
            <div className="desktop-toolbar">
              <div className="desktop-toolbar-lead">
                <SearchField label="搜索星标仓库" value={starQuery} onChange={setStarQuery} placeholder="搜索星标、简介或标签…" />
                <FilterChipBar<"all" | "stale">
                  ariaLabel="筛选星标仓库"
                  value={starFilter}
                  onChange={setStarFilter}
                  items={[
                    { value: "all", label: "全部星标", count: store.starredRepos.length },
                    { value: "stale", label: "超过 1 年未更新", count: staleStarCount },
                  ]}
                />
              </div>
              <div className="desktop-toolbar-actions">
                {selectedStars.size > 0 ? (
                  <ActionButton
                    size="sm"
                    variant="danger"
                    busy={busyKey === "bulkUnstar"}
                    onClick={() => {
                      const targets = [...selectedStars];
                      setBusyKey("bulkUnstar");
                      void Promise.all(targets.map((repo) => berthApi.mutateRemoteGitHubRepo(repo, "unstar")))
                        .then(() => {
                          setSelectedStars(new Set());
                          store.showToast(`已批量取消 ${targets.length} 个星标`);
                          return store.refreshGitHubCatalog();
                        })
                        .catch((e) => setLocalError(classifyError(e as Error)))
                        .finally(() => setBusyKey(null));
                    }}
                  >
                    取消星标 ({selectedStars.size})
                  </ActionButton>
                ) : null}
                <GitHubAccountPill
                  auth={store.githubAuth}
                  onOpenSettings={() => store.navigate({ workspace: "settings", settingsTab: "accounts" })}
                />
                <ActionButton size="sm" variant="ghost" icon="refresh" onClick={refreshGitHubAll}>
                  刷新
                </ActionButton>
              </div>
            </div>

            <GitHubAuthGate
              auth={store.githubAuth}
              readError={githubError}
              hasCachedData={store.starredRepos.length > 0}
              featureLabel="GitHub 星标仓库"
              onRetry={refreshGitHubAll}
              onDismissError={store.clearGitHubReadError}
              onStartAuth={() => store.startGitHubDeviceAuth("login")}
              onCancelAuth={store.cancelGitHubDeviceAuth}
              onAuthorized={refreshGitHubAll}
              onOpenSettings={() => store.navigate({ workspace: "settings", settingsTab: "accounts" })}
            />

            {!githubBlocked || store.starredRepos.length > 0 ? (
              <SurfacePanel
                title="GitHub 星标仓库"
                actions={
                  filteredStarredRepos.length > 0 ? (
                    <Checkbox
                      label="全选当前星标"
                      checked={allStarsSelected}
                      onChange={(next) => {
                        if (next) setSelectedStars(new Set(filteredStarredRepos.map((s) => s.full_name)));
                        else setSelectedStars(new Set());
                      }}
                    />
                  ) : undefined
                }
                flush
              >
                {filteredStarredRepos.length === 0 ? (
                  <EmptyState
                    summary={
                      store.starredRepos.length > 0
                        ? "没有匹配的星标仓库"
                        : "暂无星标仓库"
                    }
                  />
                ) : (
                  filteredStarredRepos.map((s) => {
                    const cloned = rawProjects.some((p) =>
                      (p.remote_url ?? "").toLowerCase().includes(s.full_name.toLowerCase()),
                    );
                    const openSheet = () =>
                      openRepoReadme({
                        repo: s.full_name,
                        description: s.description,
                        language: s.language,
                        stars: s.stars,
                        forks: s.forks,
                        topics: s.topics,
                        homepage: s.homepage_url,
                        license: s.license,
                        defaultBranch: s.default_branch,
                        htmlUrl: s.html_url,
                        archived: s.archived,
                        cloned,
                        canUnstar: true,
                      });
                    return (
                      <ListRow
                        key={s.full_name}
                        selected={selectedStars.has(s.full_name)}
                        leading={
                          <Checkbox
                            label={`选择 ${s.full_name}`}
                            checked={selectedStars.has(s.full_name)}
                            onChange={(next) => {
                              const copy = new Set(selectedStars);
                              if (next) copy.add(s.full_name);
                              else copy.delete(s.full_name);
                              setSelectedStars(copy);
                            }}
                          />
                        }
                        title={
                          <Tooltip label={s.html_url || s.full_name}>
                            <span>{s.full_name}</span>
                          </Tooltip>
                        }
                        meta={
                          <>
                            {s.language ? <span>{s.language}</span> : null}
                            <span className="tabular-nums">{s.language ? "· " : ""}★ {s.stars}</span>
                            {(s.forks ?? 0) > 0 ? <span className="tabular-nums">· Fork {s.forks}</span> : null}
                            {s.license ? <span>· {s.license}</span> : null}
                            {s.pushed_at ? <span>· <RelativeTime iso={s.pushed_at} /></span> : null}
                          </>
                        }
                        detail={
                          s.description || (s.topics && s.topics.length > 0) ? (
                            <span className="toolbar-row">
                              {s.description ? <span>{s.description}</span> : null}
                              {(s.topics ?? []).slice(0, 3).map((t) => (
                                <span key={t} className="repo-topic">{t}</span>
                              ))}
                            </span>
                          ) : undefined
                        }
                        status={
                          s.archived ? (
                            <TagPill tone="muted" label="已归档" />
                          ) : cloned ? (
                            <StatusBadge tone="ok" label="已克隆" />
                          ) : undefined
                        }
                        onActivate={openSheet}
                        actions={
                          <span className="row-hover-actions toolbar-row">
                            <ActionButton size="sm" variant="ghost" onClick={openSheet}>
                              README
                            </ActionButton>
                            {!cloned ? (
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                onClick={() => openCloneRightPane(s.html_url || s.full_name)}
                              >
                                克隆
                              </ActionButton>
                            ) : null}
                            {s.html_url ? (
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                icon="external"
                                title="在浏览器打开"
                                onClick={() =>
                                  void berthApi.openExternalURL(s.html_url!).catch((e) => setLocalError(classifyError(e as Error)))
                                }
                              >
                                网页
                              </ActionButton>
                            ) : null}
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              busy={busyKey === `unstar:${s.full_name}`}
                              onClick={() => {
                                setBusyKey(`unstar:${s.full_name}`);
                                void berthApi
                                  .mutateRemoteGitHubRepo(s.full_name, "unstar")
                                  .then(() => store.refreshGitHubCatalog())
                                  .then(() => store.showToast(`已取消星标 ${s.full_name}`))
                                  .catch((e) => setLocalError(classifyError(e as Error)))
                                  .finally(() => setBusyKey(null));
                              }}
                            >
                              取消星标
                            </ActionButton>
                          </span>
                        }
                      />
                    );
                  })
                )}
              </SurfacePanel>
            ) : null}
          </>
        ) : null}
      </div>

      <OverlayDialog
        open={Boolean(readmeTarget)}
        label={readmeTarget ? `${readmeTarget.repo} README` : "仓库 README"}
        dialogClassName="overlay-dialog-wide"
        onCancel={() => setReadmeTarget(null)}
      >
        {readmeTarget ? (
          <>
            <div className="workspace-stack">
              <div className="toolbar-row">
                <IconTile icon={readmeTarget.isPrivate ? "lock" : "globe"} tone={readmeTarget.cloned ? "teal" : "blue"} />
                <div className="fold-card-titles">
                  <div className="fold-card-title-row">
                    <Tooltip label={readmeTarget.htmlUrl || readmeTarget.repo}>
                      <strong className="fold-card-name">{readmeTarget.repo}</strong>
                    </Tooltip>
                    {readmeTarget.archived ? <TagPill tone="muted" label="已归档" /> : null}
                    {readmeTarget.cloned ? <StatusBadge tone="ok" label="已克隆" /> : null}
                  </div>
                  <span className="fold-card-meta-inline">
                    {readmeTarget.language ? <span>{readmeTarget.language}</span> : null}
                    {typeof readmeTarget.stars === "number" ? (
                      <span className="tabular-nums">{readmeTarget.language ? "· " : ""}★ {readmeTarget.stars}</span>
                    ) : null}
                    {(readmeTarget.forks ?? 0) > 0 ? (
                      <span className="tabular-nums">· Fork {readmeTarget.forks}</span>
                    ) : null}
                    {readmeTarget.license ? <span>· {readmeTarget.license}</span> : null}
                    {readmeData?.path ? <span>· {readmeData.path}</span> : null}
                  </span>
                </div>
                <span className="toolbar-spacer" />
                <PluginActionSlot
                  menu="github_repo"
                  args={{ repo: readmeTarget.repo, url: readmeTarget.htmlUrl ?? "" }}
                  onError={setLocalError}
                />
                {!readmeTarget.cloned ? (
                  <ActionButton
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      const targetUrl = readmeTarget.htmlUrl || readmeTarget.repo;
                      setReadmeTarget(null);
                      openCloneRightPane(targetUrl);
                    }}
                  >
                    克隆
                  </ActionButton>
                ) : null}
                {readmeTarget.homepage ? (
                  <ActionButton
                    size="sm"
                    variant="secondary"
                    icon="external"
                    onClick={() =>
                      void berthApi.openExternalURL(readmeTarget.homepage!).catch((e) => setLocalError(classifyError(e as Error)))
                    }
                  >
                    主页
                  </ActionButton>
                ) : null}
                {readmeTarget.htmlUrl ? (
                  <ActionButton
                    size="sm"
                    variant="secondary"
                    icon="external"
                    onClick={() =>
                      void berthApi.openExternalURL(readmeTarget.htmlUrl!).catch((e) => setLocalError(classifyError(e as Error)))
                    }
                  >
                    GitHub
                  </ActionButton>
                ) : null}
              </div>

              {readmeTarget.description ? (
                <p className="confirm-dialog-consequence">{readmeTarget.description}</p>
              ) : null}

              {readmeTarget.topics && readmeTarget.topics.length > 0 ? (
                <div className="toolbar-row">
                  {readmeTarget.topics.slice(0, 8).map((t) => (
                    <span key={t} className="repo-topic">{t}</span>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="sheet-scroll-body">
              {readmeLoading ? (
                <InlineActivity label={`正在通过 gh 读取 ${readmeTarget.repo} 的 README…`} />
              ) : readmeError ? (
                <div className="workspace-stack">
                  <FeedbackBanner error={readmeError} onDismiss={() => setReadmeError(null)} />
                  <div className="toolbar-row">
                    <ActionButton size="sm" variant="secondary" icon="refresh" onClick={() => openRepoReadme(readmeTarget)}>
                      重试读取
                    </ActionButton>
                  </div>
                </div>
              ) : readmeData?.missing ? (
                <EmptyState summary="该仓库没有 README 文件" />
              ) : readmeData?.content ? (
                <div className="workspace-stack">
                  <MarkdownView
                    content={readmeData.content}
                    repo={readmeTarget.repo}
                    defaultBranch={readmeTarget.defaultBranch}
                  />
                  {readmeData.truncated ? (
                    <span className="collection-note">README 内容较长，已截断展示；完整内容请在 GitHub 网页查看。</span>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="dialog-actions">
              {readmeTarget.managedRepo ? (
                <ActionButton
                  size="sm"
                  variant={canDeleteRemoteRepo ? "danger" : "ghost"}
                  icon={canDeleteRemoteRepo ? "trash" : "lock"}
                  title={getRemoteDeleteTooltip(readmeTarget.repo)}
                  onClick={() => {
                    const targetRepo = readmeTarget.managedRepo!;
                    const isCloned = Boolean(readmeTarget.cloned);
                    setReadmeTarget(null);
                    openRemoteDeleteDialog(targetRepo, isCloned);
                  }}
                >
                  删除远端仓库
                </ActionButton>
              ) : null}
              {readmeTarget.canUnstar ? (
                <ActionButton
                  size="sm"
                  variant="ghost"
                  busy={busyKey === `unstar:${readmeTarget.repo}`}
                  onClick={() => {
                    const targetRepo = readmeTarget.repo;
                    setBusyKey(`unstar:${targetRepo}`);
                    void berthApi
                      .mutateRemoteGitHubRepo(targetRepo, "unstar")
                      .then(() => {
                        setReadmeTarget(null);
                        store.showToast(`已取消星标 ${targetRepo}`);
                        return store.refreshGitHubCatalog();
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  取消星标
                </ActionButton>
              ) : null}
              <span className="toolbar-spacer" />
              <ActionButton size="sm" variant="secondary" onClick={() => setReadmeTarget(null)}>
                关闭
              </ActionButton>
            </div>
          </>
        ) : null}
      </OverlayDialog>

      {projectMenu ? (
        <AnchoredMenu
          anchor={projectMenu.anchor}
          label={`项目 ${projectMenu.project.name} 操作`}
          onClose={() => setProjectMenu(null)}
          items={(() => {
            const p = projectMenu.project;
            const chosenEditor = store.openersOverview?.preference.project_overrides?.[p.id]?.editor ?? defaultEditorId;
            const chosenEditorLabel = editors.find((e) => e.id === chosenEditor)?.label ?? "编辑器";
            const repoSlug = extractRepoSlug(p.remote_url);
            const openTabInRightPane = (tabKey: string) =>
              store.focusRightDock({
                entityType: "project",
                entityId: p.id,
                tab: tabKey,
                workspace: "projects",
                title: p.name,
                forceOpen: true,
              });
            return [
              {
                label: "在右侧打开 · 服务",
                action: () => openTabInRightPane("services"),
              },
              {
                label: "在右侧打开 · Git / Worktree",
                action: () => openTabInRightPane("git"),
              },
              {
                label: "在右侧打开 · 动作",
                action: () => openTabInRightPane("actions"),
              },
              {
                label: "在右侧打开 · 发版",
                action: () => openTabInRightPane("release"),
              },
              {
                label: "在右侧打开 · 门禁配置",
                action: () => openTabInRightPane("config"),
              },
              {
                label: "在右侧打开 · 数据库",
                action: () => openTabInRightPane("dbview"),
              },
              {
                label: "在新窗口打开项目",
                dividerBefore: true,
                action: () =>
                  void berthApi
                    .openProjectWindow(p.id, p.name, "services")
                    .catch((e) => setLocalError(classifyError(e as Error))),
              },
              {
                label: `在 ${chosenEditorLabel} 中打开`,
                action: () =>
                  void berthApi
                    .launchOpener(chosenEditor, p.id, p.local_path)
                    .catch((e) => setLocalError(classifyError(e as Error))),
              },
              {
                label: "在终端中打开",
                action: () =>
                  void (defaultTerminalId
                    ? berthApi.launchOpener(defaultTerminalId, p.id, p.local_path)
                    : berthApi.openDirectory(p.local_path)
                  ).catch((e) => setLocalError(classifyError(e as Error))),
              },
              {
                label: "打开本地目录",
                action: () =>
                  void berthApi.openDirectory(p.local_path).catch((e) => setLocalError(classifyError(e as Error))),
              },
              {
                label: p.running_count > 0 ? "停止全部服务" : "启动全部服务",
                dividerBefore: true,
                action: () =>
                  void store
                    .controlServices(p.running_count > 0 ? "stop" : "start", p.id)
                    .catch((e) => setLocalError(classifyError(e as Error))),
              },
              {
                label: "复制本地路径",
                dividerBefore: true,
                action: () => {
                  void navigator.clipboard
                    .writeText(p.local_path)
                    .then(() => store.showToast("已复制本地路径"))
                    .catch(() => undefined);
                },
              },
              {
                label: p.archived ? "取消归档" : "归档到本地",
                dividerBefore: true,
                action: () => {
                  setBusyKey(`arch:${p.id}`);
                  void berthApi
                    .setProjectArchived(p.id, !p.archived)
                    .then(() => store.refreshFleet(true))
                    .then(() => store.showToast(p.archived ? `已恢复项目 ${p.name}` : `已将 ${p.name} 归档到本地`))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                },
              },
              ...(repoSlug
                ? [
                    {
                      label: "远端归档",
                      action: () => {
                        setBusyKey(`rarch:${p.id}`);
                        void berthApi
                          .mutateRemoteGitHubRepo(repoSlug, "archive")
                          .then(() => store.showToast(`已将远端仓库 ${repoSlug} 设为只读归档`))
                          .catch((e) => setLocalError(classifyError(e as Error)))
                          .finally(() => setBusyKey(null));
                      },
                    },
                  ]
                : []),
              ...buildPluginMenuItems(
                store,
                "project",
                { project_id: p.id, path: p.local_path, name: p.name },
                setLocalError,
                ["editor"],
              ),
              {
                label: "移除 / 删除项目…",
                danger: true,
                dividerBefore: true,
                action: () => openDeletePanel(p),
              },
            ];
          })()}
        />
      ) : null}
      {renderDeleteDialog()}
      {renderRemoteDeleteDialog()}
    </ViewStage>
  );
}
