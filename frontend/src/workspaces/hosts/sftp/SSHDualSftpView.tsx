import { berthApi, classifyError } from "../../../api/client";
import type { LocalFileEntry, SSHRemoteFileEntry } from "../../../api/types";
import { useNav } from "../../../state/nav";
import { useHosts } from "../../../state/hosts";
import { useFeedback } from "../../../state/feedback";
import { SearchField, TextField } from "../../../ui/form";
import { MorphIcon, ActionButton } from "../../../ui/buttons";
import { EmptyState, FeedbackBanner, InlineActivity } from "../../../ui/overlays";
import { parentPosixPath } from "../shared/sshFormatting";
import { SftpRemoteEntryRow, SftpTransferBridge } from "./SftpRows";
import { SftpLocalPane } from "./SftpLocalPane";
import { SftpTopToolbar } from "./SftpTopToolbar";
import { SftpDeleteDialogs, SftpRemoteEditor } from "./SftpOverlays";
import { joinRemotePath, useDualSftpController } from "./useDualSftpController";
import { useI18n } from "../../../i18n";

export function SSHDualSftpView({
  initialHostId,
  detached = false,
  embedded = false,
}: {
  initialHostId?: string;
  detached?: boolean;
  embedded?: boolean;
}) {
  const { t } = useI18n();
  const navStore = useNav();
  const hostsStore = useHosts();
  const feedbackStore = useFeedback();
  const hosts = hostsStore.sshHosts ?? [];

  const {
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
  } = useDualSftpController(initialHostId);

  if (hosts.length === 0) {
    return (
      <EmptyState
        summary={t("ssh.sftp.emptyHosts")}
        actionLabel={detached ? undefined : t("ssh.common.goToVaultAdd")}
        onAction={detached ? undefined : () => navStore.setHostsTab("library")}
      />
    );
  }

  return (
    <div className="workspace-stack hs-dual-sftp-root" data-detached={detached ? "true" : undefined}>
      <SftpTopToolbar
        hosts={hosts}
        selectedHostId={selectedHostId}
        showHidden={showHidden}
        detached={detached}
        embedded={embedded}
        onSelectHost={(next) => {
          setSelectedHostId(next);
          navStore.setActiveSSHHostId(next);
        }}
        onShowHidden={setShowHidden}
        onOpenWorkbench={() => {
          if (detached) void berthApi.openSSHWorkbenchWindow(selectedHostId, "");
          else navStore.openHostWorkbench(selectedHostId);
        }}
        onOpenDetached={() => void berthApi.openSSHSFTPWindow(selectedHostId).catch((e) => setLocalError(classifyError(e)))}
      />

      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {editingRemote ? (
        <SftpRemoteEditor
          file={editingRemote}
          draft={editorDraft}
          saving={editorSaving}
          onDraft={setEditorDraft}
          onCancel={() => setEditingRemote(null)}
          onSave={() => void saveRemoteEditor()}
        />
      ) : null}

      <div className="hs-dual-sftp">
        <SftpLocalPane
          localDir={localDir}
          localPathInput={localPathInput}
          setLocalPathInput={setLocalPathInput}
          localFilter={localFilter}
          setLocalFilter={setLocalFilter}
          localBusy={localBusy}
          selectedLocal={selectedLocal}
          setSelectedLocal={setSelectedLocal}
          localDropOver={localDropOver}
          setLocalDropOver={setLocalDropOver}
          transferBusy={transferBusy}
          newLocalDirName={newLocalDirName}
          setNewLocalDirName={setNewLocalDirName}
          renamingLocal={renamingLocal}
          setRenamingLocal={setRenamingLocal}
          visibleLocalEntries={visibleLocalEntries}
          loadLocal={loadLocal}
          handleUploadEntry={handleUploadEntry}
          onDownloadDrop={(raw) => {
            try {
              const entry = JSON.parse(raw) as SSHRemoteFileEntry;
              void handleDownloadEntry(entry);
            } catch {
              // ignore malformed payload
            }
          }}
          setTrashLocalTarget={setTrashLocalTarget}
          setLocalError={setLocalError}
        />

        {/* 中间双向传输桥 */}
        <SftpTransferBridge
          transferBusy={transferBusy}
          canUpload={Boolean(selectedLocal && !selectedLocal.is_dir && remoteDir)}
          canDownload={Boolean(selectedRemote && !selectedRemote.is_dir && localDir)}
          onUpload={() => selectedLocal && void handleUploadEntry(selectedLocal)}
          onDownload={() => selectedRemote && void handleDownloadEntry(selectedRemote)}
        />

        {/* 右栏：远端主机目录 */}
        <section
          className="hs-sftp-pane"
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
          <div className="hs-sftp-head">
            <div className="toolbar-row hs-row-between">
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
                        feedbackStore.showToast(t("ssh.sftp.uploadedToToast", { path: res.remote_path }));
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
                className="hs-grow hs-mono"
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
                  className="hs-grow"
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
              <div className="toolbar-row hs-row-between">
                <span className="collection-note hs-ellipsis">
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
                  className="hs-grow"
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
                  className="hs-col-status"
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
                      feedbackStore.showToast(t("ssh.sftp.chmodToast", { mode: chmodTarget.mode }));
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

          <div className="hs-sftp-list">
            {remoteBusy && !remoteDir ? (
              <div className="hs-panel-pad">
                <InlineActivity label={t("ssh.sftp.loadingRemote")} />
              </div>
            ) : visibleRemoteEntries.length === 0 ? (
              <EmptyState summary={t("ssh.sftp.remoteEmpty")} />
            ) : (
              visibleRemoteEntries.map((entry) => (
                <SftpRemoteEntryRow
                  key={entry.path}
                  entry={entry}
                  selected={selectedRemote?.path === entry.path}
                  onSelect={() => setSelectedRemote(entry)}
                  onOpen={() => void loadRemote(selectedHostId, entry.path)}
                  onEdit={() => void openRemoteEditor(entry)}
                />
              ))
            )}
          </div>
        </section>
      </div>

      <SftpDeleteDialogs
        trashLocalTarget={trashLocalTarget}
        deleteRemoteTarget={deleteRemoteTarget}
        onCancelLocal={() => setTrashLocalTarget(null)}
        onConfirmLocal={(target) => {
          setTrashLocalTarget(null);
          void berthApi.trashLocalEntry(target.path, true)
            .then(() => {
              feedbackStore.showToast(t("ssh.sftp.trashedToast", { name: target.name }));
              if (localDir) void loadLocal(localDir.path);
            })
            .catch((e) => setLocalError(classifyError(e)));
        }}
        onCancelRemote={() => setDeleteRemoteTarget(null)}
        onConfirmRemote={(target) => {
          setDeleteRemoteTarget(null);
          if (!selectedHostId) return;
          void berthApi.removeSSHRemote(selectedHostId, target.path, true)
            .then(() => {
              feedbackStore.showToast(t("ssh.sftp.deletedRemoteToast", { name: target.name }));
              if (remoteDir) void loadRemote(selectedHostId, remoteDir.path);
            })
            .catch((e) => setLocalError(classifyError(e)));
        }}
      />
    </div>
  );
}
