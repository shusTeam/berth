import { useNav } from "../../../state/nav";
import { Checkbox, FormPair, FormRow, SegmentedPicker, Select, TextAreaField, TextField } from "../../../ui/form";
import { ActionButton } from "../../../ui/buttons";
import { InspectorSection } from "../../../ui/inspector";
import { useI18n } from "../../../i18n";

export function BackupPolicyForm({
  hostOptions,
  sourceHostId,
  setSourceHostId,
  targetKind,
  setTargetKind,
  targetHostId,
  setTargetHostId,
  targetDir,
  setTargetDir,
  schedule,
  setSchedule,
  keepCount,
  setKeepCount,
  title,
  setTitle,
  extraPathsText,
  setExtraPathsText,
  dumpDatabases,
  setDumpDatabases,
  busy,
  showCancel,
  onSave,
}: {
  hostOptions: { value: string; label: string }[];
  sourceHostId: string;
  setSourceHostId: (value: string) => void;
  targetKind: "remote_host" | "local_vault";
  setTargetKind: (value: "remote_host" | "local_vault") => void;
  targetHostId: string;
  setTargetHostId: (value: string) => void;
  targetDir: string;
  setTargetDir: (value: string) => void;
  schedule: string;
  setSchedule: (value: string) => void;
  keepCount: number;
  setKeepCount: (value: number) => void;
  title: string;
  setTitle: (value: string) => void;
  extraPathsText: string;
  setExtraPathsText: (value: string) => void;
  dumpDatabases: boolean;
  setDumpDatabases: (value: boolean) => void;
  busy: boolean;
  showCancel: boolean;
  onSave: () => void;
}) {
  const { t } = useI18n();
  const navStore = useNav();
  return (
    <InspectorSection title={t("ssh.backup.createPanelTitle")} meta={t("ssh.v2.backup.createFormMeta")}>
      <div className="workspace-stack hs-gap-3">
        <FormRow label={t("ssh.backup.sourceHostLabel")}>
          <Select label={t("ssh.backup.sourceHostLabel")} value={sourceHostId} onChange={setSourceHostId} options={hostOptions.length > 0 ? hostOptions : [{ value: "", label: t("ssh.backup.noHostsOption") }]} />
        </FormRow>
        <FormRow label={t("ssh.backup.targetLabel")}>
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.backup.targetTypeAria")}
            value={targetKind}
            onChange={(value) => setTargetKind(value as "remote_host" | "local_vault")}
            options={[{ value: "remote_host", label: t("ssh.backup.targetRemote") }, { value: "local_vault", label: t("ssh.backup.targetLocal") }]}
          />
        </FormRow>
        {targetKind === "remote_host" ? (
          <FormRow label={t("ssh.v2.backup.backupHostShort")}>
            <Select label={t("ssh.backup.targetRemote")} value={targetHostId} onChange={setTargetHostId} options={hostOptions.filter((o) => o.value !== sourceHostId)} />
          </FormRow>
        ) : null}
        <FormRow label={t("ssh.backup.storagePathAria")}>
          <TextField className="tabular-nums" aria-label={t("ssh.backup.storagePathAria")} placeholder={targetKind === "remote_host" ? "/var/backups/berth/prod" : t("ssh.backup.localDirPlaceholder")} value={targetDir} onChange={(e) => setTargetDir(e.target.value)} />
        </FormRow>
        <FormRow label={t("ssh.v2.backup.scheduleLabel")}>
          <FormPair
            secondaryLabel={t("ssh.v2.backup.retainLabel")}
            secondaryWidth={81}
            secondary={<TextField type="number" className="tabular-nums" aria-label={t("ssh.backup.keepAria")} min={1} max={365} value={keepCount} onChange={(e) => setKeepCount(Math.max(1, Number.parseInt(e.target.value, 10) || 14))} />}
          >
            <TextField className="tabular-nums" aria-label={t("ssh.backup.cronAria")} placeholder="20 3 * * *" value={schedule} onChange={(e) => setSchedule(e.target.value)} />
          </FormPair>
        </FormRow>
        <FormRow label={t("ssh.backup.policyNameAria")}>
          <TextField aria-label={t("ssh.backup.policyNameAria")} placeholder={t("ssh.v2.backup.policyNamePlaceholder")} value={title} onChange={(e) => setTitle(e.target.value)} />
        </FormRow>
        <FormRow label={t("ssh.backup.extraPathsAria")}>
          <TextAreaField rows={2} className="tabular-nums" aria-label={t("ssh.backup.extraPathsAria")} value={extraPathsText} onChange={(e) => setExtraPathsText(e.target.value)} />
        </FormRow>
        <FormRow label={t("ssh.v2.dbLabel")}>
          <Checkbox checked={dumpDatabases} onChange={setDumpDatabases} label={t("ssh.v2.backup.dumpDbShortLabel")} />
        </FormRow>
        <div className="toolbar-row hs-row-end">
          {showCancel ? <ActionButton size="sm" variant="ghost" onClick={() => navStore.clearRightDockFocus()}>{t("ssh.common.cancel")}</ActionButton> : null}
          <ActionButton size="sm" variant="primary" busy={busy} disabled={!sourceHostId || (targetKind === "remote_host" && !targetHostId)} onClick={onSave}>{t("ssh.backup.savePolicyBtn")}</ActionButton>
        </div>
      </div>
    </InspectorSection>
  );
}
