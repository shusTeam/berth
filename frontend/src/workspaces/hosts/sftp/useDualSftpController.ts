import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { LocalDirListing, LocalFileEntry, SSHRemoteDirListing, SSHRemoteFileContent, SSHRemoteFileEntry } from "../../../api/types";
import { useNav } from "../../../state/nav";
import { useHosts } from "../../../state/hosts";
import { useFeedback } from "../../../state/feedback";
import { formatRemoteBytes } from "../shared/sshFormatting";
import { useI18n } from "../../../i18n";

export function joinRemotePath(dir: string, name: string): string {
  const cleanDir = dir.trim().replace(/\/+$/, "");
  if (!cleanDir || cleanDir === ".") return name;
  if (cleanDir === "/") return `/${name}`;
  return `${cleanDir}/${name}`;
}

export function joinLocalPath(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  const clean = dir.replace(/[\/]+$/, "");
  return `${clean}${sep}${name}`;
}

export function useDualSftpController(initialHostId?: string) {
  const { t } = useI18n();
  const navStore = useNav();
  const hostsStore = useHosts();
  const feedbackStore = useFeedback();
  const hosts = hostsStore.sshHosts ?? [];

  const [selectedHostId, setSelectedHostId] = useState<string>(
    initialHostId || navStore.activeSSHHostId || hosts[0]?.id || "",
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

  const { sshHosts: storeSSHHosts, refreshSSH } = hostsStore;
  useEffect(() => {
    if (storeSSHHosts === null) {
      void refreshSSH();
    }
  }, [storeSSHHosts, refreshSSH]);

  useEffect(() => {
    if (!selectedHostId && hosts.length > 0) {
      setSelectedHostId(initialHostId || navStore.activeSSHHostId || hosts[0].id);
    }
  }, [hosts, initialHostId, selectedHostId, navStore.activeSSHHostId]);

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
      feedbackStore.showToast(t("ssh.sftp.uploadedToast", { name: entry.name, size: formatRemoteBytes(res.bytes) }));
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
      feedbackStore.showToast(t("ssh.sftp.downloadedToast", { name: entry.name, size: formatRemoteBytes(res.bytes) }));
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
      feedbackStore.showToast(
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
  return {
    selectedHostId, setSelectedHostId, showHidden, setShowHidden,
    localDir, localPathInput, setLocalPathInput, localFilter, setLocalFilter, localBusy, selectedLocal, setSelectedLocal, localDropOver, setLocalDropOver,
    remoteDir, remotePathInput, setRemotePathInput, remoteFilter, setRemoteFilter, remoteBusy, selectedRemote, setSelectedRemote, remoteDropOver, setRemoteDropOver,
    transferBusy, localError, setLocalError,
    newLocalDirName, setNewLocalDirName, newRemoteDirName, setNewRemoteDirName,
    renamingLocal, setRenamingLocal, renamingRemote, setRenamingRemote, chmodTarget, setChmodTarget,
    trashLocalTarget, setTrashLocalTarget, deleteRemoteTarget, setDeleteRemoteTarget,
    editingRemote, setEditingRemote, editorDraft, setEditorDraft, editorSaving,
    loadLocal, loadRemote, visibleLocalEntries, visibleRemoteEntries,
    handleUploadEntry, handleDownloadEntry, openRemoteEditor, saveRemoteEditor,
  };
}
