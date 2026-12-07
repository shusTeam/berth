import type { LocalFileEntry, SSHRemoteFileEntry } from "../../../api/types";
import { ActionButton, MorphIcon } from "../../../ui/buttons";
import { formatRemoteBytes } from "../shared/sshFormatting";
import { useI18n } from "../../../i18n";

export function SftpLocalEntryRow({ entry, selected, onSelect, onOpen, onUpload }: { entry: LocalFileEntry; selected: boolean; onSelect: () => void; onOpen: () => void; onUpload: () => void }) {
  const { t } = useI18n();
  return (
    <div
      className="hs-sftp-row"
      data-selected={selected ? "true" : undefined}
      draggable={!entry.is_dir}
      onDragStart={(e) => {
        e.dataTransfer.setData("application/x-berth-local", JSON.stringify(entry));
        e.dataTransfer.effectAllowed = "copy";
      }}
      onClick={onSelect}
      onDoubleClick={() => (entry.is_dir ? onOpen() : onUpload())}
    >
      <div className="hs-sftp-row-main"><MorphIcon name={entry.is_dir ? "folder" : "code"} size={15} /><span className="hs-sftp-row-name">{entry.name}</span></div>
      <span className="collection-note tabular-nums">{entry.is_dir ? t("ssh.common.directory") : formatRemoteBytes(entry.size)}</span>
    </div>
  );
}

export function SftpRemoteEntryRow({ entry, selected, onSelect, onOpen, onEdit }: { entry: SSHRemoteFileEntry; selected: boolean; onSelect: () => void; onOpen: () => void; onEdit: () => void }) {
  const { t } = useI18n();
  return (
    <div
      className="hs-sftp-row"
      data-selected={selected ? "true" : undefined}
      draggable={!entry.is_dir}
      onDragStart={(e) => {
        e.dataTransfer.setData("application/x-berth-remote", JSON.stringify(entry));
        e.dataTransfer.effectAllowed = "copy";
      }}
      onClick={onSelect}
      onDoubleClick={() => (entry.is_dir ? onOpen() : onEdit())}
    >
      <div className="hs-sftp-row-main"><MorphIcon name={entry.is_dir ? "folder" : "code"} size={15} /><span className="hs-sftp-row-name">{entry.name}</span></div>
      <div className="toolbar-row tabular-nums"><code className="collection-note">{entry.mode}</code><span className="collection-note">{entry.is_dir ? t("ssh.common.directory") : formatRemoteBytes(entry.size)}</span></div>
    </div>
  );
}

export function SftpTransferBridge({ transferBusy, canUpload, canDownload, onUpload, onDownload }: { transferBusy: boolean; canUpload: boolean; canDownload: boolean; onUpload: () => void; onDownload: () => void }) {
  const { t } = useI18n();
  return (
    <div className="hs-sftp-bridge">
      <ActionButton size="sm" variant="primary" busy={transferBusy} disabled={!canUpload} onClick={onUpload}>{t("ssh.sftp.uploadBtn")}</ActionButton>
      <ActionButton size="sm" variant="secondary" busy={transferBusy} disabled={!canDownload} onClick={onDownload}>{t("ssh.sftp.downloadBtn")}</ActionButton>
    </div>
  );
}
