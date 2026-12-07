import type { SSHMigrationCandidate } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { DataTable, InlineCollapse } from "../../../ui/data";
import { Checkbox, FormRow, SegmentedPicker, Select } from "../../../ui/form";
import { InspectorSection, KeyValueRow } from "../../../ui/inspector";
import { StatusBadge } from "../../../ui/readouts";
import { useI18n } from "../../../i18n";

type StringSet = Set<string>;

export function MigrationPanel({
  hostOptions,
  migSourceId,
  setMigSourceId,
  migTargetId,
  setMigTargetId,
  migCandidate,
  activeMigCandidate,
  selectedSiteDomains,
  setSelectedSiteDomains,
  selectedStackDirs,
  setSelectedStackDirs,
  migDumpDB,
  setMigDumpDB,
  migRewriteGateway,
  setMigRewriteGateway,
  migVerifySmoke,
  setMigVerifySmoke,
  inspectBusy,
  runBusy,
  onInspect,
  onStart,
}: {
  hostOptions: { value: string; label: string }[];
  migSourceId: string;
  setMigSourceId: (value: string) => void;
  migTargetId: string;
  setMigTargetId: (value: string) => void;
  migCandidate: SSHMigrationCandidate | null;
  activeMigCandidate: SSHMigrationCandidate | null;
  selectedSiteDomains: StringSet;
  setSelectedSiteDomains: (value: StringSet) => void;
  selectedStackDirs: StringSet;
  setSelectedStackDirs: (value: StringSet) => void;
  migDumpDB: boolean;
  setMigDumpDB: (value: boolean) => void;
  migRewriteGateway: "preserve" | "caddy";
  setMigRewriteGateway: (value: "preserve" | "caddy") => void;
  migVerifySmoke: boolean;
  setMigVerifySmoke: (value: boolean) => void;
  inspectBusy: boolean;
  runBusy: boolean;
  onInspect: () => void;
  onStart: () => void;
}) {
  const { t } = useI18n();
  return (
    <InspectorSection title={t("ssh.backup.migTitle")} meta={t("ssh.backup.migMeta")}>
      <div className="workspace-stack hs-gap-3">
        <FormRow label={t("ssh.backup.sourceHostLabel")}>
          <Select label={t("ssh.backup.migSourceAria")} value={migSourceId} onChange={(value) => { setMigSourceId(value); }} options={hostOptions} />
        </FormRow>
        <FormRow label={t("ssh.backup.migTargetLabel")}>
          <Select label={t("ssh.backup.migTargetLabel")} value={migTargetId} onChange={setMigTargetId} options={hostOptions.filter((o) => o.value !== migSourceId)} />
        </FormRow>
        <div className="toolbar-row">
          <ActionButton size="sm" variant="secondary" busy={inspectBusy} disabled={!migSourceId} onClick={onInspect}>{t("ssh.backup.scanAssetsBtn")}</ActionButton>
          {migCandidate ? <span className="collection-note">{t("ssh.backup.scanSummary", { sites: migCandidate.sites.length, stacks: migCandidate.stacks.length, dbs: migCandidate.db_containers.length })}</span> : null}
        </div>

        <InlineCollapse open={Boolean(migCandidate)}>
          {activeMigCandidate ? (
            <div className="workspace-stack hs-gap-3">
              <KeyValueRow label={t("ssh.v2.backup.migScopeLabel")} value={t("ssh.v2.backup.migScopeVal", { sites: selectedSiteDomains.size, stacks: selectedStackDirs.size })} mono end={<StatusBadge tone={selectedSiteDomains.size + selectedStackDirs.size > 0 ? "ok" : "neutral"} label={selectedSiteDomains.size + selectedStackDirs.size > 0 ? t("ssh.v2.backup.migReady") : t("ssh.v2.backup.migNoneSelected")} />} />

              {activeMigCandidate.sites.length > 0 ? (
                <InspectorSection title={t("ssh.v2.backup.migSitesTitle", { count: activeMigCandidate.sites.length })} meta={t("ssh.v2.backup.migSitesMeta")}>
                  <DataTable
                    ariaLabel={t("ssh.v2.backup.migSitesTableAria")}
                    rows={activeMigCandidate.sites}
                    getRowId={(site) => site.domain}
                    selectionMode="single"
                    compact
                    columns={[
                      { key: "select", header: t("ssh.v2.backup.colMigrate"), width: "51px", render: (site) => <Checkbox checked={selectedSiteDomains.has(site.domain)} onChange={(checked) => {
                        const next = new Set(selectedSiteDomains);
                        if (checked) {
                          next.add(site.domain);
                          if (site.matched_stack) setSelectedStackDirs(new Set([...selectedStackDirs, site.matched_stack]));
                        } else next.delete(site.domain);
                        setSelectedSiteDomains(next);
                      }} label={t("ssh.v2.backup.migrateItemAria", { name: site.domain })} /> },
                      { key: "domain", header: t("ssh.sites.colDomain"), width: "minmax(121px,1fr)", render: (site) => <strong>{site.domain}</strong> },
                      { key: "target", header: t("ssh.v2.backup.colEngineUpstream"), width: "minmax(121px,1fr)", mono: true, render: (site) => `${site.engine} -> ${site.target}` },
                      { key: "stack", header: t("ssh.v2.backup.colLinkedStack"), width: "minmax(91px,0.7fr)", mono: true, render: (site) => site.matched_stack || "—" },
                    ]}
                  />
                </InspectorSection>
              ) : null}

              {activeMigCandidate.stacks.length > 0 ? (
                <InspectorSection title={t("ssh.v2.backup.migStacksTitle", { count: activeMigCandidate.stacks.length })}>
                  <DataTable
                    ariaLabel={t("ssh.v2.backup.migStacksTableAria")}
                    rows={activeMigCandidate.stacks}
                    getRowId={(stack) => stack.dir}
                    selectionMode="single"
                    compact
                    columns={[
                      { key: "select", header: t("ssh.v2.backup.colMigrate"), width: "51px", render: (stack) => <Checkbox checked={selectedStackDirs.has(stack.dir)} onChange={(checked) => {
                        const next = new Set(selectedStackDirs);
                        if (checked) next.add(stack.dir);
                        else next.delete(stack.dir);
                        setSelectedStackDirs(next);
                      }} label={t("ssh.v2.backup.migrateItemAria", { name: stack.name })} /> },
                      { key: "name", header: t("ssh.docker.colStack"), width: "minmax(111px,0.8fr)", render: (stack) => <strong>{stack.name}</strong> },
                      { key: "dir", header: t("ssh.common.directory"), width: "minmax(141px,1.2fr)", mono: true, render: (stack) => stack.dir },
                      { key: "source", header: t("ssh.docker.colSource"), width: "71px", render: (stack) => <StatusBadge tone={stack.source === "native" ? "neutral" : "info"} label={stack.source} /> },
                    ]}
                  />
                </InspectorSection>
              ) : null}

              <FormRow label={t("ssh.v2.backup.gatewayLandingLabel")}>
                <SegmentedPicker
                  size="sm"
                  ariaLabel={t("ssh.backup.gatewayModeAria")}
                  value={migRewriteGateway}
                  onChange={(value) => setMigRewriteGateway(value as "preserve" | "caddy")}
                  options={[{ value: "caddy", label: t("ssh.backup.gatewayCaddy") }, { value: "preserve", label: t("ssh.backup.gatewayPreserve") }]}
                />
              </FormRow>
              <FormRow label={t("ssh.v2.dbLabel")}>
                <div className="toolbar-row">
                  <Checkbox checked={migDumpDB} onChange={setMigDumpDB} label={t("ssh.backup.migDumpLabel")} />
                  <Checkbox checked={migVerifySmoke} onChange={setMigVerifySmoke} label={t("ssh.backup.migSmokeLabel")} />
                </div>
              </FormRow>
              <div className="toolbar-row hs-row-end">
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={runBusy}
                  disabled={!migTargetId || migSourceId === migTargetId || (selectedSiteDomains.size === 0 && selectedStackDirs.size === 0)}
                  onClick={onStart}
                >{t("ssh.backup.startMigBtn")}</ActionButton>
              </div>
            </div>
          ) : null}
        </InlineCollapse>
      </div>
    </InspectorSection>
  );
}
