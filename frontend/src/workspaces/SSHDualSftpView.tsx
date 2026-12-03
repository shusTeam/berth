import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  LocalDirListing,
  LocalFileEntry,
  SSHRemoteDirListing,
  SSHRemoteFileContent,
  SSHRemoteFileEntry,
} from "../api/types";
import { useI18n } from "../i18n";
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
  const { t } = useI18n();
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
      setLocalError({ kind: "business", message: t("ssh.sftp.uploadDirError") });
      return;
    }
    setTransferBusy(true);
    setLocalError(null);
    try {
      const dst = joinRemotePath(remoteDir.path, entry.name);
      const res = await berthApi.uploadSSHFileDirect(selectedHostId, entry.path, dst, true, true);
      store.showToast(t("ssh.sftp.uploadedToast", { name: entry.name, size: formatRemoteBytes(res.bytes) }));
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
      setLocalError({ kind: "business", message: t("ssh.sftp.downloadDirError") });
      return;
    }
    setTransferBusy(true);
    setLocalError(null);
    try {
      const dst = joinLocalPath(localDir.path, entry.name);
      const res = await berthApi.downloadSSHFileDirect(selectedHostId, entry.path, dst, true);
      store.showToast(t("ssh.sftp.downloadedToast", { name: entry.name, size: formatRemoteBytes(res.bytes) }));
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
        setLocalError({ kind: "business", message: t("ssh.sftp.binaryError", { name: entry.name }) });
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
          ? t("ssh.sftp.savedBackupToast", { path: res.backup_path })
          : t("ssh.sftp.savedFileToast", { path: editingRemote.path }),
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
        summary={t("ssh.sftp.emptyHosts")}
        actionLabel={detached ? undefined : t("ssh.common.goToVaultAdd")}
        onAction={detached ? undefined : () => store.setHostsTab("vault")}
      />
    );
  }

  return (
    <div className="workspace-stack ssh-dual-sftp-root" data-detached={detached ? "true" : undefined}>
      <div className="desktop-toolbar">
        <div className="desktop-toolbar-lead">
          <Select
            label={t("ssh.sftp.selectHostAria")}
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
            <Checkbox checked={showHidden} onChange={setShowHidden} label={t("ssh.sftp.showHiddenAria")} />
            <span className="collection-note">{t("ssh.sftp.hiddenFilesLabel")}</span>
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
            {t("ssh.sftp.workbenchBtn")}
          </ActionButton>
          {!detached && selectedHostId ? (
            <ActionButton
              size="sm"
              variant="secondary"
              onClick={() => void berthApi.openSSHSFTPWindow(selectedHostId).catch((e) => setLocalError(classifyError(e)))}
            >
              {t("ssh.common.standaloneWindow")}
            </ActionButton>
          ) : null}
        </div>
      </div>

      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {editingRemote ? (
        <div className="panel-inset workspace-stack" style={{ gap: "var(--space-2)" }}>
          <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
            <div className="toolbar-row">
              <StatusBadge tone="info" label={t("ssh.sftp.autoBackupBadge")} />
              <code style={{ fontSize: "var(--font-body)" }}>{editingRemote.path}</code>
            </div>
            <div className="toolbar-row">
              <ActionButton size="sm" variant="ghost" onClick={() => setEditingRemote(null)}>
                {t("ssh.sftp.cancelEdit")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={editorSaving}
                onClick={() => void saveRemoteEditor()}
              >
                {t("ssh.common.backupAndSave")}
              </ActionButton>
            </div>
          </div>
          <TextAreaField
            rows={12}
            aria-label={t("ssh.sftp.remoteEditorAria")}
            style={{ fontFamily: "var(--font-mono)" }}
            value={editorDraft}
            onChange={(e) => setEditorDraft(e.target.value)}
          />
        </div>
      ) : null}

      <div className="ssh-dual-sftp">
        {/* Left pane: Local directory */}
        <section
          className="ssh-sftp-pane"
          aria-label={t("ssh.sftp.localPaneAria")}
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
                <strong>{t("ssh.sftp.localHeading")}</strong>
                {localDir?.roots && localDir.roots.length > 0 ? (
                  <Select
                    label={t("ssh.sftp.localRootsAria")}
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
                  {t("ssh.common.parentDir")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={() => setNewLocalDirName("")}
                >
                  {t("ssh.sftp.newFolderBtn")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  busy={localBusy}
                  onClick={() => void loadLocal(localDir?.path ?? "")}
                >
                  {t("ssh.common.refresh")}
                </ActionButton>
              </div>
            </div>

            <div className="toolbar-row">
              <TextField
                aria-label={t("ssh.sftp.localPathAria")}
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
                label={t("ssh.sftp.localSearchAria")}
                placeholder={t("ssh.sftp.localSearchPlaceholder")}
              />
            </div>

            {newLocalDirName !== null ? (
              <div className="toolbar-row">
                <TextField
                  aria-label={t("ssh.sftp.newLocalDirAria")}
                  placeholder={t("ssh.sftp.newLocalDirPlaceholder")}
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
                  {t("ssh.common.create")}
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setNewLocalDirName(null)}>
                  {t("ssh.common.cancel")}
                </ActionButton>
              </div>
            ) : null}

            {selectedLocal ? (
              <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                <span className="collection-note" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {t("ssh.sftp.selectedItem", { name: selectedLocal.name })}
                </span>
                <div className="toolbar-row">
                  {!selectedLocal.is_dir ? (
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={transferBusy}
                      onClick={() => void handleUploadEntry(selectedLocal)}
                    >
                      {t("ssh.sftp.uploadBtn")}
                    </ActionButton>
                  ) : null}
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setRenamingLocal({ entry: selectedLocal, draft: selectedLocal.name })}
                  >
                    {t("ssh.common.rename")}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setTrashLocalTarget(selectedLocal)}
                  >
                    {t("ssh.sftp.trashBtn")}
                  </ActionButton>
                </div>
              </div>
            ) : null}

            {renamingLocal ? (
              <div className="toolbar-row">
                <TextField
                  aria-label={t("ssh.sftp.renameLocalAria")}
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
                  {t("ssh.common.saveName")}
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setRenamingLocal(null)}>
                  {t("ssh.common.cancel")}
                </ActionButton>
              </div>
            ) : null}
          </div>

          <div className="ssh-sftp-list">
            {localBusy && !localDir ? (
              <div style={{ padding: "var(--space-4)" }}>
                <InlineActivity label={t("ssh.sftp.loadingLocal")} />
              </div>
            ) : visibleLocalEntries.length === 0 ? (
              <EmptyState summary={t("ssh.sftp.localEmpty")} />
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
                      {entry.is_dir ? t("ssh.common.directory") : formatRemoteBytes(entry.size)}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Center transfer bridge */}
        <div className="ssh-sftp-bridge">
          <ActionButton
            size="sm"
            variant="primary"
            busy={transferBusy}
            disabled={!selectedLocal || selectedLocal.is_dir || !remoteDir}
            onClick={() => selectedLocal && void handleUploadEntry(selectedLocal)}
          >
            {t("ssh.sftp.uploadBtn")}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="secondary"
            busy={transferBusy}
            disabled={!selectedRemote || selectedRemote.is_dir || !localDir}
            onClick={() => selectedRemote && void handleDownloadEntry(selectedRemote)}
          >
            {t("ssh.sftp.downloadBtn")}
          </ActionButton>
        </div>

        {/* Right pane: Remote directory */}
        <section
          className="ssh-sftp-pane"
          aria-label={t("ssh.sftp.remotePaneAria")}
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
                <strong>{t("ssh.sftp.remoteHeading")}</strong>
                {remoteDir ? <code className="collection-note">{remoteDir.path}</code> : null}
              </div>
              <div className="toolbar-row">
                <ActionButton
                  size="sm"
                  variant="ghost"
                  disabled={!remoteDir || remoteDir.path === "/" || remoteBusy}
                  onClick={() => remoteDir && void loadRemote(selectedHostId, parentPosixPath(remoteDir.path))}
                >
                  {t("ssh.common.parentDir")}
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setNewRemoteDirName("")}>
                  {t("ssh.sftp.newRemoteDirBtn")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    if (!selectedHostId || !remoteDir) return;
                    try {
                      const res = await berthApi.pickAndUploadSSHFile(selectedHostId, remoteDir.path, true);
                      if (res) {
                        store.showToast(t("ssh.sftp.uploadedToToast", { path: res.remote_path }));
                        await loadRemote(selectedHostId, remoteDir.path);
                      }
                    } catch (err) {
                      setLocalError(classifyError(err as Error));
                    }
                  }}
                >
                  {t("ssh.sftp.pickUploadBtn")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  busy={remoteBusy}
                  onClick={() => void loadRemote(selectedHostId, remoteDir?.path ?? ".")}
                >
                  {t("ssh.common.refresh")}
                </ActionButton>
              </div>
            </div>

            <div className="toolbar-row">
              <TextField
                aria-label={t("ssh.sftp.remotePathAria")}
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
                label={t("ssh.sftp.remoteSearchAria")}
                placeholder={t("ssh.sftp.remoteSearchPlaceholder")}
              />
            </div>

            {newRemoteDirName !== null ? (
              <div className="toolbar-row">
                <TextField
                  aria-label={t("ssh.sftp.newRemoteDirAria")}
                  placeholder={t("ssh.sftp.newRemoteDirPlaceholder")}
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
                  {t("ssh.common.create")}
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setNewRemoteDirName(null)}>
                  {t("ssh.common.cancel")}
                </ActionButton>
              </div>
            ) : null}

            {selectedRemote ? (
              <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
                <span className="collection-note" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {t("ssh.sftp.selectedItem", { name: selectedRemote.name })} · <code>{selectedRemote.mode}</code>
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
                        {t("ssh.sftp.downloadBtn")}
                      </ActionButton>
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        onClick={() => void openRemoteEditor(selectedRemote)}
                      >
                        {t("ssh.common.edit")}
                      </ActionButton>
                    </>
                  ) : null}
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setRenamingRemote({ entry: selectedRemote, draft: selectedRemote.name })}
                  >
                    {t("ssh.common.rename")}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setChmodTarget({ entry: selectedRemote, mode: "0644" })}
                  >
                    {t("ssh.common.perms")}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() => setDeleteRemoteTarget(selectedRemote)}
                  >
                    {t("ssh.common.delete")}
                  </ActionButton>
                </div>
              </div>
            ) : null}

            {renamingRemote ? (
              <div className="toolbar-row">
                <TextField
                  aria-label={t("ssh.sftp.renameRemoteAria")}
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
                  {t("ssh.common.saveName")}
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setRenamingRemote(null)}>
                  {t("ssh.common.cancel")}
                </ActionButton>
              </div>
            ) : null}

            {chmodTarget ? (
              <div className="toolbar-row">
                <span className="collection-note">{t("ssh.sftp.chmodLabel", { name: chmodTarget.entry.name })}</span>
                <TextField
                  aria-label={t("ssh.sftp.chmodAria")}
                  placeholder={t("ssh.sftp.chmodPlaceholder")}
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
                      store.showToast(t("ssh.sftp.chmodToast", { mode: chmodTarget.mode }));
                      if (remoteDir) await loadRemote(selectedHostId, remoteDir.path);
                    } catch (err) {
                      setLocalError(classifyError(err as Error));
                    }
                  }}
                >
                  {t("ssh.common.applyPerms")}
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setChmodTarget(null)}>
                  {t("ssh.common.cancel")}
                </ActionButton>
              </div>
            ) : null}
          </div>

          <div className="ssh-sftp-list">
            {remoteBusy && !remoteDir ? (
              <div style={{ padding: "var(--space-4)" }}>
                <InlineActivity label={t("ssh.sftp.loadingRemote")} />
              </div>
            ) : visibleRemoteEntries.length === 0 ? (
              <EmptyState summary={t("ssh.sftp.remoteEmpty")} />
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
                        {entry.is_dir ? t("ssh.common.directory") : formatRemoteBytes(entry.size)}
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
        title={t("ssh.sftp.trashTitle")}
        items={trashLocalTarget ? [t("ssh.sftp.trashItem", { path: trashLocalTarget.path })] : []}
        consequence={t("ssh.sftp.trashConsequence")}
        confirmLabel={t("ssh.sftp.trashConfirm")}
        onCancel={() => setTrashLocalTarget(null)}
        onConfirm={() => {
          const target = trashLocalTarget;
          setTrashLocalTarget(null);
          if (!target) return;
          void berthApi
            .trashLocalEntry(target.path, true)
            .then(() => {
              store.showToast(t("ssh.sftp.trashedToast", { name: target.name }));
              if (localDir) void loadLocal(localDir.path);
            })
            .catch((e) => setLocalError(classifyError(e)));
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteRemoteTarget)}
        title={t("ssh.sftp.deleteTitle")}
        items={deleteRemoteTarget ? [t("ssh.sftp.deleteItem", { path: deleteRemoteTarget.path })] : []}
        consequence={t("ssh.sftp.deleteConsequence")}
        confirmLabel={t("ssh.common.confirmDelete")}
        onCancel={() => setDeleteRemoteTarget(null)}
        onConfirm={() => {
          const target = deleteRemoteTarget;
          setDeleteRemoteTarget(null);
          if (!target || !selectedHostId) return;
          void berthApi
            .removeSSHRemote(selectedHostId, target.path, true)
            .then(() => {
              store.showToast(t("ssh.sftp.deletedRemoteToast", { name: target.name }));
              if (remoteDir) void loadRemote(selectedHostId, remoteDir.path);
            })
            .catch((e) => setLocalError(classifyError(e)));
        }}
      />
    </div>
  );
}
