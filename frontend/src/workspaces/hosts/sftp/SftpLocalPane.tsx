import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { LocalDirListing, LocalFileEntry } from "../../../api/types";
import { ActionButton, MorphIcon } from "../../../ui/buttons";
import { SearchField, Select, TextField } from "../../../ui/form";
import { EmptyState, InlineActivity } from "../../../ui/overlays";
import { SftpLocalEntryRow } from "./SftpRows";
import { joinLocalPath } from "./useDualSftpController";
import { useI18n } from "../../../i18n";

export function SftpLocalPane({
  localDir,
  localPathInput,
  setLocalPathInput,
  localFilter,
  setLocalFilter,
  localBusy,
  selectedLocal,
  setSelectedLocal,
  localDropOver,
  setLocalDropOver,
  transferBusy,
  newLocalDirName,
  setNewLocalDirName,
  renamingLocal,
  setRenamingLocal,
  visibleLocalEntries,
  loadLocal,
  handleUploadEntry,
  onDownloadDrop,
  setTrashLocalTarget,
  setLocalError,
}: {
  localDir: LocalDirListing | null;
  localPathInput: string;
  setLocalPathInput: (v: string) => void;
  localFilter: string;
  setLocalFilter: (v: string) => void;
  localBusy: boolean;
  selectedLocal: LocalFileEntry | null;
  setSelectedLocal: (v: LocalFileEntry | null) => void;
  localDropOver: boolean;
  setLocalDropOver: (v: boolean) => void;
  transferBusy: boolean;
  newLocalDirName: string | null;
  setNewLocalDirName: (v: string | null) => void;
  renamingLocal: { entry: LocalFileEntry; draft: string } | null;
  setRenamingLocal: (v: { entry: LocalFileEntry; draft: string } | null) => void;
  visibleLocalEntries: LocalFileEntry[];
  loadLocal: (path?: string) => Promise<void>;
  handleUploadEntry: (entry: LocalFileEntry) => Promise<void>;
  onDownloadDrop: (rawPayload: string) => void;
  setTrashLocalTarget: (entry: LocalFileEntry | null) => void;
  setLocalError: (err: StructuredUIError | null) => void;
}) {
  const { t } = useI18n();
  return (
    <section
      className="hs-sftp-pane"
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
        if (raw) onDownloadDrop(raw);
      }}
    >
      <div className="hs-sftp-head">
        <div className="toolbar-row hs-row-between">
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
            <ActionButton size="sm" variant="ghost" onClick={() => setNewLocalDirName("")}>
              {t("ssh.sftp.newFolderBtn")}
            </ActionButton>
            <ActionButton size="sm" variant="ghost" busy={localBusy} onClick={() => void loadLocal(localDir?.path ?? "")}>
              {t("ssh.common.refresh")}
            </ActionButton>
          </div>
        </div>

        <div className="toolbar-row">
          <TextField
            aria-label={t("ssh.sftp.localPathAria")}
            className="hs-grow hs-mono"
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
              className="hs-grow"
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
          <div className="toolbar-row hs-row-between">
            <span className="collection-note hs-ellipsis">
              {t("ssh.sftp.selectedItem", { name: selectedLocal.name })}
            </span>
            <div className="toolbar-row">
              {!selectedLocal.is_dir ? (
                <ActionButton size="sm" variant="primary" busy={transferBusy} onClick={() => void handleUploadEntry(selectedLocal)}>
                  {t("ssh.sftp.uploadBtn")}
                </ActionButton>
              ) : null}
              <ActionButton size="sm" variant="ghost" onClick={() => setRenamingLocal({ entry: selectedLocal, draft: selectedLocal.name })}>
                {t("ssh.common.rename")}
              </ActionButton>
              <ActionButton size="sm" variant="ghost" onClick={() => setTrashLocalTarget(selectedLocal)}>
                {t("ssh.sftp.trashBtn")}
              </ActionButton>
            </div>
          </div>
        ) : null}

        {renamingLocal ? (
          <div className="toolbar-row">
            <TextField
              aria-label={t("ssh.sftp.renameLocalAria")}
              className="hs-grow"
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

      <div className="hs-sftp-list">
        {localBusy && !localDir ? (
          <div className="hs-panel-pad">
            <InlineActivity label={t("ssh.sftp.loadingLocal")} />
          </div>
        ) : visibleLocalEntries.length === 0 ? (
          <EmptyState summary={t("ssh.sftp.localEmpty")} />
        ) : (
          visibleLocalEntries.map((entry) => (
            <SftpLocalEntryRow
              key={entry.path}
              entry={entry}
              selected={selectedLocal?.path === entry.path}
              onSelect={() => setSelectedLocal(entry)}
              onOpen={() => void loadLocal(entry.path)}
              onUpload={() => void handleUploadEntry(entry)}
            />
          ))
        )}
      </div>
    </section>
  );
}
