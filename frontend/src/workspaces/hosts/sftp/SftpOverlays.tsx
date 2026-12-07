import type { LocalFileEntry, SSHRemoteFileContent, SSHRemoteFileEntry } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { TextAreaField } from "../../../ui/form";
import { StatusBadge } from "../../../ui/readouts";
import { ConfirmDialog } from "../../../ui/overlays";
import { useI18n } from "../../../i18n";

export function SftpRemoteEditor({ file, draft, saving, onDraft, onCancel, onSave }: { file: SSHRemoteFileContent; draft: string; saving: boolean; onDraft: (value: string) => void; onCancel: () => void; onSave: () => void }) {
  const { t } = useI18n();
  return (
    <div className="panel-inset workspace-stack hs-gap-2">
      <div className="toolbar-row hs-row-between">
        <div className="toolbar-row"><StatusBadge tone="info" label={t("ssh.sftp.autoBackupBadge")} /><code className="hs-body-text">{file.path}</code></div>
        <div className="toolbar-row"><ActionButton size="sm" variant="ghost" onClick={onCancel}>{t("ssh.sftp.cancelEdit")}</ActionButton><ActionButton size="sm" variant="primary" busy={saving} onClick={onSave}>{t("ssh.common.backupAndSave")}</ActionButton></div>
      </div>
      <TextAreaField rows={12} aria-label={t("ssh.sftp.remoteEditorAria")} className="hs-mono" value={draft} onChange={(e) => onDraft(e.target.value)} />
    </div>
  );
}

export function SftpDeleteDialogs({
  trashLocalTarget,
  deleteRemoteTarget,
  onCancelLocal,
  onConfirmLocal,
  onCancelRemote,
  onConfirmRemote,
}: {
  trashLocalTarget: LocalFileEntry | null;
  deleteRemoteTarget: SSHRemoteFileEntry | null;
  onCancelLocal: () => void;
  onConfirmLocal: (target: LocalFileEntry) => void;
  onCancelRemote: () => void;
  onConfirmRemote: (target: SSHRemoteFileEntry) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <ConfirmDialog open={Boolean(trashLocalTarget)} title={t("ssh.sftp.trashTitle")} items={trashLocalTarget ? [t("ssh.sftp.trashItem", { path: trashLocalTarget.path })] : []} consequence={t("ssh.sftp.trashConsequence")} confirmLabel={t("ssh.sftp.trashConfirm")} onCancel={onCancelLocal} onConfirm={() => trashLocalTarget && onConfirmLocal(trashLocalTarget)} />
      <ConfirmDialog open={Boolean(deleteRemoteTarget)} title={t("ssh.sftp.deleteTitle")} items={deleteRemoteTarget ? [t("ssh.sftp.deleteItem", { path: deleteRemoteTarget.path })] : []} consequence={t("ssh.sftp.deleteConsequence")} confirmLabel={t("ssh.common.confirmDelete")} onCancel={onCancelRemote} onConfirm={() => deleteRemoteTarget && onConfirmRemote(deleteRemoteTarget)} />
    </>
  );
}
