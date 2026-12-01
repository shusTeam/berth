import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  LocalDirListing,
  LocalFileEntry,
  SSHRemoteDirListing,
  SSHRemoteFileContent,
  SSHRemoteFileEntry,
} from "../api/types";
import { useBerthStore } from "../state/BerthStore";
import { Checkbox, SearchField, Select, TextAreaField, TextField } from "../ui/controls";
import { MorphIcon } from "../ui/MorphIcon";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  InlineActivity,
  StatusBadge,
} from "../ui/primitives";
import { formatRemoteBytes, parentPosixPath } from "./sshFormatting";

function joinRemotePath(dir: string, name: string): string {
  const cleanDir = dir.trim().replace(/\/+$/, "");
  if (!cleanDir || cleanDir === ".") return name;
  if (cleanDir === "/") return `/${name}`;
  return `${cleanDir}/${name}`;
}

function joinLocalPath(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  const clean = dir.replace(/[\\/]+$/, "");
  return `${clean}${sep}${name}`;
}

export function SSHDualSftpView({
  initialHostId,
  detached = false,
}: {
  initialHostId?: string;
  detached?: boolean;
}) {
  const store = useBerthStore();
  const hosts = store.sshHosts ?? [];

  const [selectedHostId, setSelectedHostId] = useState<string>(
    initialHostId || store.activeSSHHostId || hosts[0]?.id || "",
  );
  const [showHidden, setShowHidden] = useState(false);

  const [localDir, setLocalDir] = useState<LocalDirListing | null>(null);
  const [localPathInput, setLocalPathInput] = useState("");
  const [localFilter, setLocalFilter] = useState("");
  const [localBusy, setLocalBusy] = useState(false);
  const [selectedLocal, setSelectedLocal] = useState<LocalFileEntry | null>(null);
  const [localDropOver, setLocalDropOver] = useState(false);

  const [remoteDir, setRemoteDir] = useState<SSHRemoteDirListing | null>(null);
  const [remotePathInput, setRemotePathInput] = useState(".");
  const [remoteFilter, setRemoteFilter] = useState("");
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [selectedRemote, setSelectedRemote] = useState<SSHRemoteFileEntry | null>(null);
  const [remoteDropOver, setRemoteDropOver] = useState(false);

  const [transferBusy, setTransferBusy] = useState(false);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  // Inline creation / rename / chmod / editor states
  const [newLocalDirName, setNewLocalDirName] = useState<string | null>(null);
  const [newRemoteDirName, setNewRemoteDirName] = useState<string | null>(null);
  const [renamingLocal, setRenamingLocal] = useState<{ entry: LocalFileEntry; draft: string } | null>(null);
  const [renamingRemote, setRenamingRemote] = useState<{ entry: SSHRemoteFileEntry; draft: string } | null>(null);
  const [chmodTarget, setChmodTarget] = useState<{ entry: SSHRemoteFileEntry; mode: string } | null>(null);
  const [trashLocalTarget, setTrashLocalTarget] = useState<LocalFileEntry | null>(null);
  const [deleteRemoteTarget, setDeleteRemoteTarget] = useState<SSHRemoteFileEntry | null>(null);

  const [editingRemote, setEditingRemote] = useState<SSHRemoteFileContent | null>(null);
  const [editorDraft, setEditorDraft] = useState("");
  const [editorSaving, setEditorSaving] = useState(false);

  const { sshHosts: storeSSHHosts, refreshSSH } = store;
  useEffect(() => {
    if (storeSSHHosts === null) {
      void refreshSSH();
    }
  }, [storeSSHHosts, refreshSSH]);

  useEffect(() => {
    if (!selectedHostId && hosts.length > 0) {
      setSelectedHostId(initialHostId || store.activeSSHHostId || hosts[0].id);
    }
  }, [hosts, initialHostId, selectedHostId, store.activeSSHHostId]);

  const loadLocal = useCallback(async (targetPath = "") => {
    setLocalBusy(true);
    setLocalError(null);
    try {
      const res = await berthApi.listLocalDirectory(targetPath);
      setLocalDir(res);
      setLocalPathInput(res.path);
      setSelectedLocal(null);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLocalBusy(false);
    }
  }, []);

  const loadRemote = useCallback(
    async (hostId: string, targetPath = ".") => {
      if (!hostId) return;
      setRemoteBusy(true);
      setLocalError(null);
      try {
        const res = await berthApi.listSSHRemoteDir(hostId, targetPath);
        setRemoteDir(res);
        setRemotePathInput(res.path);
        setSelectedRemote(null);
      } catch (err) {
        setLocalError(classifyError(err as Error));
      } finally {
        setRemoteBusy(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadLocal("");
  }, [loadLocal]);

  useEffect(() => {
    if (selectedHostId) {
      setEditingRemote(null);
      void loadRemote(selectedHostId, ".");
    }
  }, [selectedHostId, loadRemote]);

  const visibleLocalEntries = useMemo(() => {
    const q = localFilter.trim().toLowerCase();
    return (localDir?.entries ?? []).filter((e) => {
      if (!showHidden && e.name.startsWith(".")) return false;
      if (!q) return true;
      return e.name.toLowerCase().includes(q);
    });
  }, [localDir, localFilter, showHidden]);

  const visibleRemoteEntries = useMemo(() => {
    const q = remoteFilter.trim().toLowerCase();
    return (remoteDir?.entries ?? []).filter((e) => {
      if (!showHidden && e.name.startsWith(".")) return false;
      if (!q) return true;
      return e.name.toLowerCase().includes(q);
    });
  }, [remoteDir, remoteFilter, showHidden]);

  const handleUploadEntry = async (entry: LocalFileEntry) => {
    if (!selectedHostId || !remoteDir) return;
    if (entry.is_dir) {
      setLocalError({ kind: "business", message: "单次直传请选择具体文件（目录可先打包或进入目录逐个上传）" });
      return;
    }
    setTransferBusy(true);
    setLocalError(null);
    try {
      const dst = joinRemotePath(remoteDir.path, entry.name);
      const res = await berthApi.uploadSSHFileDirect(selectedHostId, entry.path, dst, true, true);
      store.showToast(`已上传 ${entry.name}（${formatRemoteBytes(res.bytes)}）`);
      await loadRemote(selectedHostId, remoteDir.path);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setTransferBusy(false);
    }
  };

  const handleDownloadEntry = async (entry: SSHRemoteFileEntry) => {
    if (!selectedHostId || !localDir) return;
    if (entry.is_dir) {
      setLocalError({ kind: "business", message: "单次下载请选择具体文件，双击目录可进入浏览" });
      return;
    }
    setTransferBusy(true);
    setLocalError(null);
    try {
      const dst = joinLocalPath(localDir.path, entry.name);
      const res = await berthApi.downloadSSHFileDirect(selectedHostId, entry.path, dst, true);
      store.showToast(`已下载至本机 ${entry.name}（${formatRemoteBytes(res.bytes)}）`);
      await loadLocal(localDir.path);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setTransferBusy(false);
    }
  };

  const openRemoteEditor = async (entry: SSHRemoteFileEntry) => {
    if (!selectedHostId || entry.is_dir) return;
    setRemoteBusy(true);
    setLocalError(null);
    try {
      const file = await berthApi.readSSHRemoteFile(selectedHostId, entry.path);
      if (file.binary) {
        setLocalError({ kind: "business", message: `${entry.name} 为二进制文件，请使用「← 下载」保存到本机查看` });
        return;
      }
      setEditingRemote(file);
      setEditorDraft(file.content);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setRemoteBusy(false);
    }
  };

  const saveRemoteEditor = async () => {
    if (!selectedHostId || !editingRemote) return;
    setEditorSaving(true);
    setLocalError(null);
    try {
      const res = await berthApi.writeSSHRemoteFile(selectedHostId, editingRemote.path, editorDraft, true, true);
      store.showToast(
        res.backup_path
          ? `已保存并生成备份 ${res.backup_path}`
          : `已保存远端文件 ${editingRemote.path}`,
      );
      setEditingRemote(null);
      if (remoteDir) await loadRemote(selectedHostId, remoteDir.path);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setEditorSaving(false);
    }
  };

  if (hosts.length === 0) {
    return (
      <EmptyState
        summary="尚未配置远程主机，添加主机后即可使用本地↔远端双栏可视化 SFTP"
        actionLabel={detached ? undefined : "前往主机库添加"}
        onAction={detached ? undefined : () => store.setHostsTab("vault")}
      />
    );
  }

  return (
    <div className="workspace-stack ssh-dual-sftp-root" data-detached={detached ? "true" : undefined}>
      <div className="desktop-toolbar">
        <div className="desktop-toolbar-lead">
          <Select
            label="选择目标远程主机"
            value={selectedHostId}
            options={hosts.map((h) => ({
              value: h.id,
              label: `${h.name} (${h.user}@${h.host}:${h.port})`,
            }))}
            onChange={(next) => {
              setSelectedHostId(next);
              store.setActiveSSHHostId(next);
            }}
          />
          <label className="toolbar-row" style={{ cursor: "pointer" }}>
            <Checkbox checked={showHidden} onChange={setShowHidden} label="显示隐藏文件" />
            <span className="collection-note">隐藏文件</span>
          </label>
        </div>
        <div className="desktop-toolbar-actions">
          <ActionButton
            size="sm"
            variant="ghost"
            onClick={() => {
              if (detached) {
                void berthApi.openSSHWorkbenchWindow(selectedHostId, "");
              } else {
                store.openHostWorkbench(selectedHostId);
              }
            }}
          >
            终端工作台
          </ActionButton>
          {!detached && selectedHostId ? (
            <ActionButton
              size="sm"
              variant="secondary"
              onClick={() => void berthApi.openSSHSFTPWindow(selectedHostId).catch((e) => setLocalError(classifyError(e)))}
            >
              独立窗口
            </ActionButton>
          ) : null}
        </div>
      </div>

      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {editingRemote ? (
        <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
          <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
            <div className="toolbar-row">
              <StatusBadge tone="info" label="自动 .berth-bak 备份" />
              <code style={{ fontSize: "var(--font-body)" }}>{editingRemote.path}</code>
            </div>
            <div className="toolbar-row">
              <ActionButton size="sm" variant="ghost" onClick={() => setEditingRemote(null)}>
                取消编辑
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={editorSaving}
                onClick={() => void saveRemoteEditor()}
              >
                备份并保存
              </ActionButton>
            </div>
          </div>
          <TextAreaField
            rows={12}
            aria-label="双栏远端文件编辑"
            style={{ fontFamily: "var(--font-mono)" }}
            value={editorDraft}
            onChange={(e) => setEditorDraft(e.target.value)}
          />
        </div>
      ) : null}

      <div className="ssh-dual-sftp">
        {/* 左栏：本机目录 */}
        <section
          className="ssh-sftp-pane"
          aria-label="本机目录面板"
          data-drop-over={localDropOver ? "true" : undefined}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("application/x-berth-remote")) {
              e.preventDefault();
              setLocalDropOver(true);
            }
          }}
          onDragLeave={() => setLocalDropOver(false)}
          onDrop={(e) => {
            setLocalDropOver(false);
            const raw = e.dataTransfer.getData("application/x-berth-remote");
            if (!raw) return;
            try {
              const entry = JSON.parse(raw) as SSHRemoteFileEntry;
              void handleDownloadEntry(entry);
            } catch {
              // ignore malformed payload
            }
          }}
        >
          <div className="ssh-sftp-head">
            <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
              <div className="toolbar-row">
                <MorphIcon name="folder" />
                <strong>本机目录</strong>
                {localDir?.roots && localDir.roots.length > 0 ? (
                  <Select
                    label="切换本机盘符或常用目录"
                    value={localDir.roots.includes(localDir.path) ? localDir.path : localDir.roots[0]}
                    options={localDir.roots.map((r) => ({ value: r, label: r }))}
                    onChange={(next) => void loadLocal(next)}
                  />
                ) : null}
              </div>
              <div className="toolbar-row">
                <ActionButton
                  size="sm"
                  variant="ghost"
                  disabled={!localDir?.parent || localBusy}
                  onClick={() => localDir?.parent && void loadLocal(localDir.parent)}
                >
                  上级
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={() => setNewLocalDirName("")}
                >
                  新建文件夹
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  busy={localBusy}
                  onClick={() => void loadLocal(localDir?.path ?? "")}
                >
                  刷新
                </ActionButton>
              </div>
            </div>

            <div className="toolbar-row">
              <TextField
                aria-label="本机当前目录路径"
                style={{ flex: 1, fontFamily: "var(--font-mono)" }}
                value={localPathInput}
                onChange={(e) => setLocalPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void loadLocal(localPathInput);
                }}
              />
              <SearchField
                value={localFilter}
                onChange={setLocalFilter}
                label="筛选本机文件"
                placeholder="筛选本机…"
              />
            </div>

            {newLocalDirName !== null ? (
              <div className="toolbar-row">
                <TextField
                  aria-label="新建本机文件夹名称"
                  placeholder="输入新文件夹名称"
                  style={{ flex: 1 }}
                  value={newLocalDirName}
                  onChange={(e) => setNewLocalDirName(e.target.value)}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    if (!localDir || !newLocalDirName.trim()) return;
                    try {
                      await berthApi.createLocalDirectory(joinLocalPath(localDir.path, newLocalDirName.trim()), true);
                      setNewLocalDirName(null);
                      await loadLocal(localDir.path);
                    } catch (err) {
                      setLocalError(classifyError(err as Error));
                    }
                  }}
                >
                  创建
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setNewLocalDirName(null)}>
                  取消
                </ActionButton>
              </div>
            ) : null}

            {selectedLocal ? (
              <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                <span className="collection-note" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  已选：{selectedLocal.name}
                </span>
                <div className="toolbar-row">
                  {!selectedLocal.is_dir ? (
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={transferBusy}
                      onClick={() => void handleUploadEntry(selectedLocal)}
                    >
                      上传 →
                    </ActionButton>
                  ) : null}
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setRenamingLocal({ entry: selectedLocal, draft: selectedLocal.name })}
                  >
                    重命名
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setTrashLocalTarget(selectedLocal)}
                  >
                    回收站
                  </ActionButton>
                </div>
              </div>
            ) : null}

            {renamingLocal ? (
              <div className="toolbar-row">
                <TextField
                  aria-label="本机重命名输入"
                  style={{ flex: 1 }}
                  value={renamingLocal.draft}
                  onChange={(e) => setRenamingLocal({ ...renamingLocal, draft: e.target.value })}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    try {
                      await berthApi.renameLocalEntry(renamingLocal.entry.path, renamingLocal.draft, true);
                      setRenamingLocal(null);
                      if (localDir) await loadLocal(localDir.path);
                    } catch (err) {
                      setLocalError(classifyError(err as Error));
                    }
                  }}
                >
                  保存名称
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setRenamingLocal(null)}>
                  取消
                </ActionButton>
              </div>
            ) : null}
          </div>

          <div className="ssh-sftp-list">
            {localBusy && !localDir ? (
              <div style={{ padding: "var(--space-4)" }}>
                <InlineActivity label="正在读取本机目录…" />
              </div>
            ) : visibleLocalEntries.length === 0 ? (
              <EmptyState summary="当前本机目录为空或无匹配文件" />
            ) : (
              visibleLocalEntries.map((entry) => {
                const isSelected = selectedLocal?.path === entry.path;
                return (
                  <div
                    key={entry.path}
                    className="ssh-sftp-row"
                    data-selected={isSelected ? "true" : undefined}
                    draggable={!entry.is_dir}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("application/x-berth-local", JSON.stringify(entry));
                      e.dataTransfer.effectAllowed = "copy";
                    }}
                    onClick={() => setSelectedLocal(entry)}
                    onDoubleClick={() => {
                      if (entry.is_dir) void loadLocal(entry.path);
                      else void handleUploadEntry(entry);
                    }}
                  >
                    <div className="ssh-sftp-row-main">
                      <MorphIcon name={entry.is_dir ? "folder" : "code"} size={15} />
                      <span className="ssh-sftp-row-name">{entry.name}</span>
                    </div>
                    <span className="collection-note tabular-nums">
                      {entry.is_dir ? "目录" : formatRemoteBytes(entry.size)}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* 中间双向传输桥 */}
        <div className="ssh-sftp-bridge">
          <ActionButton
            size="sm"
            variant="primary"
            busy={transferBusy}
            disabled={!selectedLocal || selectedLocal.is_dir || !remoteDir}
            onClick={() => selectedLocal && void handleUploadEntry(selectedLocal)}
          >
            上传 →
          </ActionButton>
          <ActionButton
            size="sm"
            variant="secondary"
            busy={transferBusy}
            disabled={!selectedRemote || selectedRemote.is_dir || !localDir}
            onClick={() => selectedRemote && void handleDownloadEntry(selectedRemote)}
          >
            ← 下载
          </ActionButton>
        </div>

        {/* 右栏：远端主机目录 */}
        <section
          className="ssh-sftp-pane"
          aria-label="远端目录面板"
          data-drop-over={remoteDropOver ? "true" : undefined}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("application/x-berth-local")) {
              e.preventDefault();
              setRemoteDropOver(true);
            }
          }}
          onDragLeave={() => setRemoteDropOver(false)}
          onDrop={(e) => {
            setRemoteDropOver(false);
            const raw = e.dataTransfer.getData("application/x-berth-local");
            if (!raw) return;
            try {
              const entry = JSON.parse(raw) as LocalFileEntry;
              void handleUploadEntry(entry);
            } catch {
              // ignore
            }
          }}
        >
          <div className="ssh-sftp-head">
            <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
              <div className="toolbar-row">
                <MorphIcon name="server" />
                <strong>远端目录</strong>
                {remoteDir ? <code className="collection-note">{remoteDir.path}</code> : null}
              </div>
              <div className="toolbar-row">
                <ActionButton
                  size="sm"
                  variant="ghost"
                  disabled={!remoteDir || remoteDir.path === "/" || remoteBusy}
                  onClick={() => remoteDir && void loadRemote(selectedHostId, parentPosixPath(remoteDir.path))}
                >
                  上级
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setNewRemoteDirName("")}>
                  新建目录
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    if (!selectedHostId || !remoteDir) return;
                    try {
                      const res = await berthApi.pickAndUploadSSHFile(selectedHostId, remoteDir.path, true);
                      if (res) {
                        store.showToast(`已上传至 ${res.remote_path}`);
                        await loadRemote(selectedHostId, remoteDir.path);
                      }
                    } catch (err) {
                      setLocalError(classifyError(err as Error));
                    }
                  }}
                >
                  选文件上传
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  busy={remoteBusy}
                  onClick={() => void loadRemote(selectedHostId, remoteDir?.path ?? ".")}
                >
                  刷新
                </ActionButton>
              </div>
            </div>

            <div className="toolbar-row">
              <TextField
                aria-label="远端当前目录路径"
                style={{ flex: 1, fontFamily: "var(--font-mono)" }}
                value={remotePathInput}
                onChange={(e) => setRemotePathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void loadRemote(selectedHostId, remotePathInput);
                }}
              />
              <SearchField
                value={remoteFilter}
                onChange={setRemoteFilter}
                label="筛选远端文件"
                placeholder="筛选远端…"
              />
            </div>

            {newRemoteDirName !== null ? (
              <div className="toolbar-row">
                <TextField
                  aria-label="新建远端目录名称"
                  placeholder="输入远端目录名称"
                  style={{ flex: 1 }}
                  value={newRemoteDirName}
                  onChange={(e) => setNewRemoteDirName(e.target.value)}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    if (!selectedHostId || !remoteDir || !newRemoteDirName.trim()) return;
                    try {
                      await berthApi.mkdirSSHRemote(
                        selectedHostId,
                        joinRemotePath(remoteDir.path, newRemoteDirName.trim()),
                        true,
                      );
                      setNewRemoteDirName(null);
                      await loadRemote(selectedHostId, remoteDir.path);
                    } catch (err) {
                      setLocalError(classifyError(err as Error));
                    }
                  }}
                >
                  创建
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setNewRemoteDirName(null)}>
                  取消
                </ActionButton>
              </div>
            ) : null}

            {selectedRemote ? (
              <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                <span className="collection-note" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  已选：{selectedRemote.name} · <code>{selectedRemote.mode}</code>
                </span>
                <div className="toolbar-row">
                  {!selectedRemote.is_dir ? (
                    <>
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        busy={transferBusy}
                        onClick={() => void handleDownloadEntry(selectedRemote)}
                      >
                        ← 下载
                      </ActionButton>
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        onClick={() => void openRemoteEditor(selectedRemote)}
                      >
                        编辑
                      </ActionButton>
                    </>
                  ) : null}
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setRenamingRemote({ entry: selectedRemote, draft: selectedRemote.name })}
                  >
                    重命名
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setChmodTarget({ entry: selectedRemote, mode: "0644" })}
                  >
                    权限
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setDeleteRemoteTarget(selectedRemote)}
                  >
                    删除
                  </ActionButton>
                </div>
              </div>
            ) : null}

            {renamingRemote ? (
              <div className="toolbar-row">
                <TextField
                  aria-label="远端重命名输入"
                  style={{ flex: 1 }}
                  value={renamingRemote.draft}
                  onChange={(e) => setRenamingRemote({ ...renamingRemote, draft: e.target.value })}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    try {
                      await berthApi.renameSSHRemote(
                        selectedHostId,
                        renamingRemote.entry.path,
                        renamingRemote.draft,
                        true,
                      );
                      setRenamingRemote(null);
                      if (remoteDir) await loadRemote(selectedHostId, remoteDir.path);
                    } catch (err) {
                      setLocalError(classifyError(err as Error));
                    }
                  }}
                >
                  保存名称
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setRenamingRemote(null)}>
                  取消
                </ActionButton>
              </div>
            ) : null}

            {chmodTarget ? (
              <div className="toolbar-row">
                <span className="collection-note">八进制权限 ({chmodTarget.entry.name})：</span>
                <TextField
                  aria-label="远端八进制权限输入"
                  placeholder="如 0755 或 0644"
                  style={{ width: "var(--col-status)" }}
                  value={chmodTarget.mode}
                  onChange={(e) => setChmodTarget({ ...chmodTarget, mode: e.target.value })}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    try {
                      await berthApi.chmodSSHRemote(selectedHostId, chmodTarget.entry.path, chmodTarget.mode, true);
                      setChmodTarget(null);
                      store.showToast(`已更新权限 ${chmodTarget.mode}`);
                      if (remoteDir) await loadRemote(selectedHostId, remoteDir.path);
                    } catch (err) {
                      setLocalError(classifyError(err as Error));
                    }
                  }}
                >
                  应用权限
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setChmodTarget(null)}>
                  取消
                </ActionButton>
              </div>
            ) : null}
          </div>

          <div className="ssh-sftp-list">
            {remoteBusy && !remoteDir ? (
              <div style={{ padding: "var(--space-4)" }}>
                <InlineActivity label="正在通过常驻 SFTP 读取远端目录…" />
              </div>
            ) : visibleRemoteEntries.length === 0 ? (
              <EmptyState summary="当前远端目录为空或无匹配条目" />
            ) : (
              visibleRemoteEntries.map((entry) => {
                const isSelected = selectedRemote?.path === entry.path;
                return (
                  <div
                    key={entry.path}
                    className="ssh-sftp-row"
                    data-selected={isSelected ? "true" : undefined}
                    draggable={!entry.is_dir}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("application/x-berth-remote", JSON.stringify(entry));
                      e.dataTransfer.effectAllowed = "copy";
                    }}
                    onClick={() => setSelectedRemote(entry)}
                    onDoubleClick={() => {
                      if (entry.is_dir) void loadRemote(selectedHostId, entry.path);
                      else void openRemoteEditor(entry);
                    }}
                  >
                    <div className="ssh-sftp-row-main">
                      <MorphIcon name={entry.is_dir ? "folder" : "code"} size={15} />
                      <span className="ssh-sftp-row-name">{entry.name}</span>
                    </div>
                    <div className="toolbar-row tabular-nums">
                      <code className="collection-note">{entry.mode}</code>
                      <span className="collection-note">
                        {entry.is_dir ? "目录" : formatRemoteBytes(entry.size)}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={Boolean(trashLocalTarget)}
        title="移入系统回收站"
        items={trashLocalTarget ? [`本机路径：${trashLocalTarget.path}`] : []}
        consequence="该条目将安全移入操作系统回收站/废纸篓并记录预写式 Journal，随时可恢复。"
        confirmLabel="移入回收站"
        onCancel={() => setTrashLocalTarget(null)}
        onConfirm={() => {
          const target = trashLocalTarget;
          setTrashLocalTarget(null);
          if (!target) return;
          void berthApi
            .trashLocalEntry(target.path, true)
            .then(() => {
              store.showToast(`已移入系统回收站：${target.name}`);
              if (localDir) void loadLocal(localDir.path);
            })
            .catch((e) => setLocalError(classifyError(e)));
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteRemoteTarget)}
        title="删除远端文件或空目录"
        items={deleteRemoteTarget ? [`远端路径：${deleteRemoteTarget.path}`] : []}
        consequence="远端服务器没有系统回收站，删除后无法自动恢复，请确认路径无误。"
        confirmLabel="确认删除"
        onCancel={() => setDeleteRemoteTarget(null)}
        onConfirm={() => {
          const target = deleteRemoteTarget;
          setDeleteRemoteTarget(null);
          if (!target || !selectedHostId) return;
          void berthApi
            .removeSSHRemote(selectedHostId, target.path, true)
            .then(() => {
              store.showToast(`已删除远端条目：${target.name}`);
              if (remoteDir) void loadRemote(selectedHostId, remoteDir.path);
            })
            .catch((e) => setLocalError(classifyError(e)));
        }}
      />
    </div>
  );
}
