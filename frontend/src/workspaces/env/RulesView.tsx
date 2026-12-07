import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { ConfigDiagnostic, ExplainedField } from "../../api/types";
import { usePaneVisibleEntities } from "../../state/paneVisibleEntities";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useMachine } from "../../state/machine";
import { useNav } from "../../state/nav";
import { usePlugins } from "../../state/plugins";
import { useSettingsStore } from "../../state/settings";
import { ActionButton } from "../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn } from "../../ui/data";
import { FilePicker, FilterChipBar, Select, SettingRow } from "../../ui/form";
import { CopyPill, PathChip, StatusBadge } from "../../ui/readouts";
import { EmptyState, FeedbackBanner, OverlayDialog, Tooltip } from "../../ui/overlays";
import { formatEffectiveValue, getConfigLayers, useObservedWidth, type ConfigLayerFilter } from "./envUtils";

function layerRows(diagram: Map<string, number>, explained: Map<string, number>) {
  return getConfigLayers().map((layer) => ({
    ...layer,
    errors: diagram.get(layer.id) ?? 0,
    winning: explained.get(layer.id) ?? 0,
  }));
}

function DiagnosticRows({
  diagnostics,
  onOpen,
}: {
  diagnostics: ConfigDiagnostic[];
  onOpen: (diag: ConfigDiagnostic) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {diagnostics.map((diag, idx) => (
        <SettingRow key={`${diag.file}:${diag.line}:${diag.column}:${idx}`} title={`${diag.file}:${diag.line}:${diag.column}`}>
          <StatusBadge tone="danger" label={diag.layer} tooltip={diag.message} />
          <ActionButton size="sm" variant="ghost" onClick={() => onOpen(diag)}>
            {t("settings.env.jumpToLine")}
          </ActionButton>
        </SettingRow>
      ))}
    </>
  );
}

export function RulesView() {
  const { t } = useI18n();
  const navStore = useNav();
  const machineStore = useMachine();
  const settingsStore = useSettingsStore();
  const pluginsStore = usePlugins();
  const feedbackStore = useFeedback();
  const [layerFilter, setLayerFilter] = useState<ConfigLayerFilter>("all");
  const [layerModalOpen, setLayerModalOpen] = useState(false);
  const [ignoredModalOpen, setIgnoredModalOpen] = useState(false);
  const [checkResult, setCheckResult] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [rulesLimit, setRulesLimit] = useState(50);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [tableRef, tableWidth] = useObservedWidth<HTMLDivElement>();

  const syncData = settingsStore.sync;
  const diagnostics = syncData?.diagnostics ?? [];
  const diagByLayer = useMemo(() => {
    const map = new Map<string, number>();
    for (const diag of diagnostics) map.set(diag.layer, (map.get(diag.layer) ?? 0) + 1);
    return map;
  }, [diagnostics]);
  const explainedByLayer = useMemo(() => {
    const map = new Map<string, number>();
    for (const ex of syncData?.explained ?? []) map.set(ex.winning_layer, (map.get(ex.winning_layer) ?? 0) + 1);
    return map;
  }, [syncData?.explained]);
  const filteredExplained = useMemo(
    () =>
      layerFilter === "all"
        ? (syncData?.explained ?? [])
        : (syncData?.explained ?? []).filter((ex) => ex.winning_layer === layerFilter),
    [layerFilter, syncData?.explained],
  );
  const visibleExplained = filteredExplained.slice(0, rulesLimit);
  usePaneVisibleEntities("env:rules", visibleExplained.map((ex) => ex.key));

  const selectedRuleKey = navStore.rightDockFocus?.entityType === "env-rule" ? navStore.rightDockFocus.entityId : null;
  const openEnvRule = (key: string) =>
    navStore.focusRightDock({
      entityType: "env-rule",
      entityId: key,
      title: key,
      workspace: "env",
      forceOpen: true,
    });

  const narrow = tableWidth < 641;
  const columns = useMemo<DataTableColumn<ExplainedField>[]>(() => {
    const base: DataTableColumn<ExplainedField>[] = [
      {
        key: "key",
        header: t("settings.env.colConfigKey"),
        width: "minmax(171px,1.1fr)",
        mono: true,
        render: (ex) => <CopyPill value={ex.key} />,
        sortValue: (ex) => ex.key,
      },
      {
        key: "layer",
        header: t("settings.env.colWinningLayer"),
        width: "81px",
        render: (ex) => <span className="ev-layer-pill">{ex.winning_layer}</span>,
        sortValue: (ex) => ex.winning_layer,
      },
      {
        key: "value",
        header: t("settings.env.colEffectiveValue"),
        width: "minmax(121px,0.9fr)",
        mono: true,
        render: (ex) => {
          const value = formatEffectiveValue(ex.effective);
          return (
            <Tooltip label={value}>
              <span className="ev-ellipsis">{value}</span>
            </Tooltip>
          );
        },
      },
    ];
    if (!narrow) {
      base.push({
        key: "source",
        header: t("settings.env.colSourceFile"),
        width: "minmax(151px,1fr)",
        render: (ex) =>
          ex.winning_file ? (
            <Tooltip label={ex.winning_file}>
              <PathChip path={ex.winning_file} maxChars={34} />
            </Tooltip>
          ) : (
            <span className="ev-muted">{t("common.unknown")}</span>
          ),
      });
    }
    return base;
  }, [narrow, t]);

  const runConfigCheck = () => {
    setBusyKey("configCheck");
    setLocalError(null);
    void berthApi
      .checkAllConfigs()
      .then((diags) => {
        setCheckResult(diags.length === 0 ? t("settings.env.checkPassed") : t("settings.env.checkIssues", { count: diags.length }));
        if (diags.length > 0) setLayerModalOpen(true);
        return settingsStore.refreshSync(true);
      })
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusyKey(null));
  };

  const openDiagnostic = (diag: ConfigDiagnostic) => {
    void pluginsStore.openWithWinc(diag.file, diag.line, diag.column).catch((e) => setLocalError(classifyError(e as Error)));
  };

  const configLayers = getConfigLayers();

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("settings.v2.env.rulesToolbarAria")}>
          {narrow ? (
            <Select
              label={t("settings.v2.env.filterByLayerAria")}
              value={layerFilter}
              onChange={(next) => {
                setLayerFilter(next as ConfigLayerFilter);
                setRulesLimit(50);
              }}
              options={[
                { value: "all", label: `${t("runtime.common.all")} ${syncData?.explained.length ?? 0}` },
                ...configLayers.map((layer) => ({
                  value: layer.id,
                  label: `${layer.label} ${explainedByLayer.get(layer.id) ?? 0}`,
                })),
              ]}
            />
          ) : (
            <FilterChipBar<ConfigLayerFilter>
              ariaLabel={t("settings.v2.env.filterByLayerAria")}
              value={layerFilter}
              onChange={(next) => {
                setLayerFilter(next);
                setRulesLimit(50);
              }}
              items={[
                { value: "all", label: t("runtime.common.all"), count: syncData?.explained.length ?? 0 },
                ...configLayers.map((layer) => ({
                  value: layer.id,
                  label: layer.label,
                  count: explainedByLayer.get(layer.id) ?? 0,
                })),
              ]}
            />
          )}
          <ToolbarSpacer />
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("settings.v2.env.layersAndDiags")}>
            <ActionButton
              size="sm"
              variant={diagnostics.length > 0 ? "danger" : "ghost"}
              onClick={() => setLayerModalOpen(true)}
            >
              {diagnostics.length > 0 ? t("settings.v2.env.diagCountBtn", { count: diagnostics.length }) : t("settings.v2.env.layerDiagsBtn")}
            </ActionButton>
          </span>
          {settingsStore.ignoredPatterns.length > 0 ? (
            <span data-toolbar-overflow="secondary" data-toolbar-label={t("settings.v2.env.ignoreRulesOverflow")}>
              <ActionButton size="sm" variant="ghost" onClick={() => setIgnoredModalOpen(true)}>
                {t("runtime.machine.ignoreBtn")} {settingsStore.ignoredPatterns.length}
              </ActionButton>
            </span>
          ) : null}
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("settings.v2.env.importRulesShort")}>
            <FilePicker
              label={t("settings.v2.env.importRulesShort")}
              accept=".toml"
              onPick={(file) => {
                setLocalError(null);
                void file
                  .text()
                  .then((raw) => berthApi.importRules(file.name, raw))
                  .then(() => settingsStore.refreshSync(true))
                  .then(() => feedbackStore.showToast(t("settings.env.toastRulesImported", { name: file.name })))
                  .catch((e) => setLocalError(classifyError(e as Error)));
              }}
            />
          </span>
          <ActionButton size="sm" variant="primary" busy={busyKey === "configCheck"} onClick={runConfigCheck}>
            {t("settings.env.runCheck")}
          </ActionButton>
        </Toolbar>
      }
    >
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      {checkResult ? (
        <div className="ev-inline-status">
          <StatusBadge tone={diagnostics.length > 0 ? "warn" : "ok"} label={checkResult} />
        </div>
      ) : null}
      <div ref={tableRef} className="ev-table-host">
        <DataTable
          ariaLabel={t("settings.nav.sub.envRules")}
          columns={columns}
          rows={visibleExplained}
          getRowId={(ex) => ex.key}
          selectedIds={selectedRuleKey ? [selectedRuleKey] : []}
          selectionMode="single"
          onSelectionChange={(ids) => {
            if (ids[0]) openEnvRule(ids[0]);
          }}
          onActivate={(ex) => openEnvRule(ex.key)}
          empty={<EmptyState summary={t("settings.v2.env.rulesEmpty")} actionLabel={t("settings.env.runCheck")} onAction={runConfigCheck} />}
          contextMenu={(rows) => {
            const ex = rows[0];
            if (!ex) return [];
            return [
              { label: t("settings.v2.env.openInspector"), icon: "sidebar-open", action: () => openEnvRule(ex.key) },
              {
                label: t("settings.v2.env.copyRuleKey"),
                icon: "copy",
                action: () => void navigator.clipboard.writeText(ex.key).catch(() => undefined),
              },
              ...(ex.winning_file
                ? [
                    {
                      label: t("settings.v2.env.openSourceFile"),
                      icon: "external" as const,
                      action: () =>
                        void pluginsStore.openWithWinc(ex.winning_file, 1, 1).catch((e) => setLocalError(classifyError(e as Error))),
                    },
                  ]
                : []),
            ];
          }}
        />
      </div>
      {filteredExplained.length > visibleExplained.length ? (
        <div className="ev-more-row">
          <span className="ev-muted tabular-nums">
            {visibleExplained.length} / {filteredExplained.length}
          </span>
          <ActionButton size="sm" variant="ghost" onClick={() => setRulesLimit((n) => n + 50)}>
            {t("settings.v2.env.loadMore")}
          </ActionButton>
          <ActionButton size="sm" variant="ghost" onClick={() => setRulesLimit(filteredExplained.length)}>
            {t("settings.v2.env.expandAll")}
          </ActionButton>
        </div>
      ) : null}

      <OverlayDialog open={layerModalOpen} label={t("settings.v2.env.layerDialogTitle")} onCancel={() => setLayerModalOpen(false)}>
        <div className="ev-dialog-body">
          <section className="ev-dialog-section">
            <h3>{t("settings.v2.env.layerHealthHeading")}</h3>
            {layerRows(diagByLayer, explainedByLayer).map((layer) => (
              <SettingRow key={layer.id} title={`${layer.label} · ${layer.id}`}>
                <span className="ev-muted tabular-nums">{t("settings.v2.env.layerWinningCount", { count: layer.winning })}</span>
                <StatusBadge tone={layer.errors > 0 ? "warn" : "ok"} label={layer.errors > 0 ? t("settings.env.layerIssuesBadge", { count: layer.errors }) : t("settings.common.normal")} />
              </SettingRow>
            ))}
          </section>
          {diagnostics.length > 0 ? (
            <section className="ev-dialog-section">
              <h3>{t("settings.v2.env.validationIssuesHeading")}</h3>
              <DiagnosticRows diagnostics={diagnostics} onOpen={openDiagnostic} />
            </section>
          ) : null}
          <div className="ev-dialog-actions">
            <ActionButton size="sm" variant="primary" onClick={() => setLayerModalOpen(false)}>
              {t("settings.common.done")}
            </ActionButton>
          </div>
        </div>
      </OverlayDialog>

      <OverlayDialog open={ignoredModalOpen} label={t("settings.env.ignoredPanel")} onCancel={() => setIgnoredModalOpen(false)}>
        <div className="ev-dialog-body">
          {settingsStore.ignoredPatterns.length === 0 ? (
            <EmptyState summary={t("settings.v2.env.noIgnoredRules")} />
          ) : (
            <section className="ev-dialog-section">
              <h3>{t("settings.v2.env.ignoredPatternsHeading")}</h3>
              {settingsStore.ignoredPatterns.map((pat) => (
                <SettingRow key={pat} title={<CopyPill value={pat} />}>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    busy={busyKey === `ign:${pat}`}
                    onClick={() => {
                      const next = settingsStore.ignoredPatterns.filter((x) => x !== pat);
                      setBusyKey(`ign:${pat}`);
                      setLocalError(null);
                      void berthApi
                        .setIgnoredPatterns(next)
                        .then(() => Promise.all([settingsStore.refreshSync(false), machineStore.refreshRuntime(true)]))
                        .then(() => feedbackStore.showToast(t("settings.env.toastIgnoreRemoved", { pattern: pat })))
                        .catch((e) => setLocalError(classifyError(e as Error)))
                        .finally(() => setBusyKey(null));
                    }}
                  >
                    {t("settings.env.restoreAlerts")}
                  </ActionButton>
                </SettingRow>
              ))}
            </section>
          )}
          <div className="ev-dialog-actions">
            <ActionButton size="sm" variant="primary" onClick={() => setIgnoredModalOpen(false)}>
              {t("projects.common.close")}
            </ActionButton>
          </div>
        </div>
      </OverlayDialog>
    </EdgeView>
  );
}
