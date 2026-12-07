export const BACKUP_CHANGED_EVENT = "berth:ssh-backup-changed";

export function notifyBackupChanged() {
  window.dispatchEvent(new CustomEvent(BACKUP_CHANGED_EVENT));
}
