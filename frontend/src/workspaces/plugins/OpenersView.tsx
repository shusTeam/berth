import { useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { OpenerView } from "../../api/types";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useMachine } from "../../state/machine";
import { useSettingsStore } from "../../state/settings";
import { ActionButton } from "../../ui/buttons";
import { DataTable, Toolbar, EdgeView, InlineCollapse, type DataTableColumn } from "../../ui/data";
import { SegmentedPicker, Select, SettingRow, TextField } from "../../ui/form";
import { CopyPill, StatusBadge, TagPill } from "../../ui/readouts";
import { EmptyState, FeedbackBanner, Tooltip } from "../../ui/overlays";
import { getOpenerKinds, toCustomOpenerSpec, type CustomOpenerSpec } from "./pluginUtils";

function SettingsGroup({ title, meta, actions, children }: { title: string; meta?: string; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="set-group">
      <header className="set-group-head"><h2>{title}</h2>{meta ? <span className="set-group-meta">{meta}</span> : null}{actions ? <div className="set-group-actions">{actions}</div> : null}</header>
      <div className="set-group-body">{children}</div>
    </section>
  );
}

export function OpenersView() {
  const { t } = useI18n();
  const machineStore = useMachine();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const [customOpenerOpen, setCustomOpenerOpen] = useState(false);
  const [customLabel, setCustomLabel] = useState("");
  const [customKind, setCustomKind] = useState<"editor" | "terminal" | "ssh" | "database" | "browser">("editor");
  const [customBin, setCustomBin] = useState("");
  const [customArgs, setCustomArgs] = useState("{dir}");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [localErr, setLocalErr] = useState<StructuredUIError | null>(null);
  const openers = settingsStore.openersOverview?.openers ?? [];
  const openerPref = settingsStore.openersOverview?.preference ?? { defaults: {}, project_overrides: {} };
  const customOpeners = openers.filter((item) => item.id.startsWith("custom-"));

  const savePreference = (nextPref: typeof openerPref, nextCustom?: CustomOpenerSpec[]) => {
    setLocalErr(null);
    return berthApi
      .saveOpenersPreference(nextPref, nextCustom)
      .then((overview) => {
        settingsStore.acceptOpenersOverview(overview);
        feedbackStore.showToast(t("settings.plugins.toastDefaultOpenerSaved"));
      })
      .catch((err) => setLocalErr(classifyError(err as Error)));
  };

  const chooseDefault = (kind: string, nextId: string) => {
    void savePreference({ ...openerPref, defaults: { ...openerPref.defaults, [kind]: nextId } });
  };

  const addCustomOpener = async () => {
    const label = customLabel.trim();
    const bin = customBin.trim();
    if (!label || !bin) return;
    setBusyId("__custom_opener__");
    setLocalErr(null);
    try {
      const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      const id = `custom-${slug || Date.now().toString(36)}`;
      const parsedArgs = customArgs.trim().split(/\s+/).filter(Boolean);
      const existingCustom = customOpeners.filter((item) => item.id !== id).map((item) => toCustomOpenerSpec(item, machineStore.platform));
      const created: CustomOpenerSpec = {
        id,
        label,
        kind: customKind,
        platforms: [machineStore.platform],
        candidates: { [machineStore.platform]: [bin] },
        args_template: parsedArgs.length > 0 ? parsedArgs : ["{dir}"],
      };
      const overview = await berthApi.saveOpenersPreference(openerPref, [...existingCustom, created]);
      settingsStore.acceptOpenersOverview(overview);
      setCustomLabel("");
      setCustomBin("");
      setCustomArgs("{dir}");
      setCustomOpenerOpen(false);
      feedbackStore.showToast(t("settings.plugins.toastOpenerAdded", { label }));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const removeCustomOpener = async (targetId: string, label: string) => {
    setBusyId(`rm-opener:${targetId}`);
    setLocalErr(null);
    try {
      const nextCustom = customOpeners.filter((item) => item.id !== targetId).map((item) => toCustomOpenerSpec(item, machineStore.platform));
      const overview = await berthApi.saveOpenersPreference(openerPref, nextCustom);
      settingsStore.acceptOpenersOverview(overview);
      feedbackStore.showToast(t("settings.plugins.toastOpenerRemoved", { label }));
    } catch (err) {
      setLocalErr(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const openerKinds = getOpenerKinds(t);

  const customColumns: DataTableColumn<OpenerView>[] = [
    { key: "name", header: t("settings.plugins.colName"), width: "minmax(121px,0.8fr)", render: (item) => <strong>{item.label}</strong> },
    { key: "kind", header: t("settings.plugins.colType"), width: "91px", render: (item) => <span className="plg-kind-pill">{item.kind}</span> },
    {
      key: "cmd",
      header: t("settings.plugins.colCmdTemplate"),
      width: "minmax(201px,1.4fr)",
      render: (item) => {
        const cmd = `${item.detected_bin || t("common.unknown")} ${(item.args_template ?? []).join(" ")}`.trim();
        return <Tooltip label={cmd}><CopyPill value={cmd} /></Tooltip>;
      },
    },
    {
      key: "status",
      header: t("settings.plugins.colStatus"),
      width: "91px",
      align: "right",
      render: (item) => item.ready ? <StatusBadge tone="ok" label={t("settings.plugins.statusReady")} tooltip={item.detected_bin} /> : <TagPill tone="muted" label={t("settings.plugins.pathNotFound")} />,
    },
  ];

  return (
    <EdgeView toolbar={<Toolbar ariaLabel={t("settings.v2.plugins.openersToolbarAria")}><StatusBadge tone="neutral" label={t("settings.v2.plugins.openersCountBadge", { total: openers.length, custom: customOpeners.length })} /></Toolbar>}>
      <div className="set-page">
        <FeedbackBanner error={localErr} onDismiss={() => setLocalErr(null)} />
        <SettingsGroup title={t("settings.plugins.defaultOpenersPanel")}>
          {openerKinds.map(({ kind, title }) => {
            const candidates = openers.filter((item) => item.kind === kind);
            const current = openerPref.defaults?.[kind] ?? candidates[0]?.id ?? "";
            if (candidates.length === 0) return null;
            const selected = candidates.find((item) => item.id === current) ?? candidates[0];
            const selectedCmd = selected ? `${selected.detected_bin || t("common.unknown")} ${(selected.args_template ?? []).join(" ")}`.trim() : "";
            return (
              <SettingRow key={kind} title={<Tooltip label={selectedCmd}><span>{title}</span></Tooltip>}>
                <span className="set-muted tabular-nums">{t("settings.plugins.statusReady")} {candidates.filter((item) => item.ready).length}/{candidates.length}</span>
                {candidates.length > 3 ? (
                  <Select label={t("settings.plugins.defaultAppLabel", { title })} value={current} onChange={(nextId) => chooseDefault(kind, nextId)} options={candidates.map((item) => ({ value: item.id, label: item.ready ? item.label : t("settings.plugins.notInstalledSuffix", { label: item.label }) }))} />
                ) : (
                  <SegmentedPicker ariaLabel={t("settings.plugins.defaultAppLabel", { title })} value={current} onChange={(nextId) => chooseDefault(kind, nextId)} options={candidates.map((item) => ({ value: item.id, label: item.ready ? item.label : t("settings.plugins.notInstalledSuffix", { label: item.label }) }))} />
                )}
              </SettingRow>
            );
          })}
        </SettingsGroup>

        <SettingsGroup
          title={t("settings.plugins.customOpenersPanel")}
          meta={t("settings.plugins.templateVarsMeta")}
          actions={<ActionButton size="sm" variant={customOpenerOpen ? "ghost" : "primary"} onClick={() => setCustomOpenerOpen((value) => !value)}>{customOpenerOpen ? t("settings.common.collapse") : t("settings.v2.plugins.addBtn")}</ActionButton>}
        >
          <InlineCollapse open={customOpenerOpen}>
            <div className="plg-custom-form">
              <div className="plg-form-grid">
                <TextField type="text" aria-label={t("settings.plugins.openerNameAria")} placeholder={t("settings.plugins.openerNamePlaceholder")} value={customLabel} onChange={(e) => setCustomLabel(e.target.value)} />
                <Select label={t("settings.plugins.openerTypeLabel")} value={customKind} onChange={(next) => setCustomKind(next as typeof customKind)} options={openerKinds.map((item) => ({ value: item.kind, label: item.title }))} />
                <TextField type="text" aria-label={t("settings.plugins.argsTemplateAria")} placeholder={t("settings.plugins.argsTemplatePlaceholder")} value={customArgs} onChange={(e) => setCustomArgs(e.target.value)} />
              </div>
              <div className="plg-form-grid plg-form-grid-bin">
                <TextField type="text" aria-label={t("settings.plugins.binPathAria")} placeholder={t("settings.v2.plugins.binPathShortPlaceholder")} value={customBin} onChange={(e) => setCustomBin(e.target.value)} />
                <ActionButton size="sm" variant="ghost" onClick={() => void berthApi.pickExecutable(t("settings.plugins.pickCustomExecTitle")).then((picked) => { if (picked) setCustomBin(picked); }).catch((err) => setLocalErr(classifyError(err as Error)))}>{t("settings.plugins.pickProgram")}</ActionButton>
                <ActionButton size="sm" variant="primary" busy={busyId === "__custom_opener__"} disabled={!customLabel.trim() || !customBin.trim()} disabledReason={!customLabel.trim() ? t("settings.plugins.missingOpenerName") : !customBin.trim() ? t("settings.plugins.missingOpenerBin") : undefined} onClick={() => void addCustomOpener()}>{t("ssh.common.save")}</ActionButton>
              </div>
            </div>
          </InlineCollapse>
          <DataTable
            ariaLabel={t("settings.plugins.customOpenersPanel")}
            columns={customColumns}
            rows={customOpeners}
            getRowId={(item) => item.id}
            empty={<EmptyState summary={t("settings.plugins.noCustomOpeners")} actionLabel={t("settings.v2.plugins.addOpenerBtn")} onAction={() => setCustomOpenerOpen(true)} />}
            rowActions={(item) => <ActionButton size="sm" variant="ghost" busy={busyId === `rm-opener:${item.id}`} onClick={() => void removeCustomOpener(item.id, item.label)}>{t("settings.common.delete")}</ActionButton>}
            contextMenu={(rows) => rows[0] ? [{ label: t("settings.common.delete"), icon: "trash", danger: true, action: () => void removeCustomOpener(rows[0].id, rows[0].label) }] : []}
          />
        </SettingsGroup>
      </div>
    </EdgeView>
  );
}
