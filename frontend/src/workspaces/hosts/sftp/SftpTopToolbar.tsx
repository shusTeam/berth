import type { SSHHostView } from "../../../api/types";
import { Checkbox, Select } from "../../../ui/form";
import { ActionButton } from "../../../ui/buttons";
import { Toolbar, ToolbarSpacer } from "../../../ui/data";
import { useI18n } from "../../../i18n";

export function SftpTopToolbar({
  hosts,
  selectedHostId,
  showHidden,
  detached,
  embedded = false,
  onSelectHost,
  onShowHidden,
  onOpenWorkbench,
  onOpenDetached,
}: {
  hosts: SSHHostView[];
  selectedHostId: string;
  showHidden: boolean;
  detached: boolean;
  embedded?: boolean;
  onSelectHost: (hostId: string) => void;
  onShowHidden: (value: boolean) => void;
  onOpenWorkbench: () => void;
  onOpenDetached: () => void;
}) {
  const { t } = useI18n();
  return (
    <Toolbar ariaLabel={t("ssh.v2.sftp.toolbarAria")}>
        <Select label={t("ssh.sftp.selectHostAria")} value={selectedHostId} options={hosts.map((h) => ({ value: h.id, label: `${h.name} (${h.user}@${h.host}:${h.port})` }))} onChange={onSelectHost} />
        <label className="toolbar-row"><Checkbox checked={showHidden} onChange={onShowHidden} label={t("ssh.sftp.showHiddenAria")} /><span className="collection-note">{t("ssh.sftp.hiddenFilesLabel")}</span></label>
      <ToolbarSpacer />
        {!embedded ? <ActionButton size="sm" variant="ghost" onClick={onOpenWorkbench}>{t("ssh.sftp.workbenchBtn")}</ActionButton> : null}
        {!detached && selectedHostId ? <ActionButton size="sm" variant="secondary" onClick={onOpenDetached}>{t("ssh.common.standaloneWindow")}</ActionButton> : null}
    </Toolbar>
  );
}
