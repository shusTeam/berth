import type { SSHBackupSnapshot } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { DataTable } from "../../../ui/data";
import { RelativeTime, StatusBadge } from "../../../ui/readouts";
import { formatRemoteBytes } from "../shared/sshFormatting";
import { useI18n } from "../../../i18n";

export function BackupSnapshotTable({ snaps, onRestore }: { snaps: SSHBackupSnapshot[]; onRestore: (snap: SSHBackupSnapshot) => void }) {
  const { t } = useI18n();
  return (
    <DataTable
      ariaLabel={t("ssh.v2.backup.snapsTableAria")}
      rows={snaps}
      getRowId={(sn) => sn.id}
      selectionMode="single"
      compact
      columns={[
        { key: "id", header: t("ssh.backup.colSnapId"), width: "minmax(141px,1.1fr)", mono: true, render: (sn) => <span><strong>{sn.id}</strong> {sn.is_latest ? <StatusBadge tone="ok" label={t("ssh.backup.latestBadge")} /> : null}</span> },
        { key: "created", header: t("ssh.backup.colCreatedAt"), width: "minmax(131px,0.9fr)", mono: true, render: (sn) => <RelativeTime iso={sn.created_at} />, sortValue: (sn) => sn.created_at },
        { key: "size", header: t("ssh.backup.colSizeDelta"), width: "minmax(121px,0.8fr)", align: "right", mono: true, render: (sn) => `${formatRemoteBytes(sn.total_bytes)}${sn.delta_bytes !== undefined ? t("ssh.backup.deltaSize", { size: formatRemoteBytes(sn.delta_bytes) }) : ""}`, sortValue: (sn) => sn.total_bytes },
        { key: "db", header: t("ssh.backup.colDbDump"), width: "81px", align: "left", render: (sn) => <StatusBadge tone={sn.has_db_dump ? "ok" : "neutral"} label={sn.has_db_dump ? t("ssh.backup.hasDbDump") : t("ssh.backup.filesOnly")} /> },
      ]}
      rowActions={(sn) => <ActionButton size="sm" variant="secondary" onClick={() => onRestore(sn)}>{t("ssh.backup.restoreBtn")}</ActionButton>}
    />
  );
}
