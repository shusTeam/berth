import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { ToolchainItem } from "../../api/types";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useSpace } from "../../state/space";
import { ActionButton, IconButton } from "../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn } from "../../ui/data";
import { TextField } from "../../ui/form";
import { PathChip, StatusBadge } from "../../ui/readouts";
import { EmptyState, FeedbackBanner, InlineActivity, OverlayDialog, Tooltip } from "../../ui/overlays";
import { extractVersionNumber, useObservedWidth } from "./envUtils";

type TranslateFn = ReturnType<typeof useI18n>["t"];

function toolchainStatus(tc: ToolchainItem, translate: TranslateFn) {
  if (!tc.installed) return <StatusBadge tone="warn" label={translate("settings.env.notInstalled")} />;
  if ((tc.duplicates ?? []).length > 0) {
    return (
      <StatusBadge
        tone="warn"
        label={translate("settings.v2.env.toolchainDup")}
        tooltip={translate("settings.v2.env.toolchainDupTip", { paths: (tc.duplicates ?? []).join(" · ") })}
      />
    );
  }
  return <StatusBadge tone="neutral" label={translate("settings.plugins.statusReady")} />;
}

function toolchainSource(tc: ToolchainItem, translate: TranslateFn) {
  if (!tc.installed) return translate("common.unknown");
  return tc.active_path ? "PATH" : translate("common.unknown");
}

export function ToolchainsView() {
  const { t } = useI18n();
  const spaceStore = useSpace();
  const feedbackStore = useFeedback();
  const [installOpen, setInstallOpen] = useState(false);
  const [installSpec, setInstallSpec] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [tableRef, tableWidth] = useObservedWidth<HTMLDivElement>();
  const toolchains = spaceStore.storage?.toolchains ?? [];
  const narrow = tableWidth < 641;

  const runInstall = (spec: string, success: string) => {
    setBusyKey(spec.startsWith("use:") ? spec : `inst:${spec}`);
    setLocalError(null);
    const useMatch = spec.startsWith("use:");
    const request = useMatch ? berthApi.miseUse(spec.slice(4)) : berthApi.miseInstall(spec);
    void request
      .then(() => spaceStore.refreshStorage(true))
      .then(() => feedbackStore.showToast(success))
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusyKey(null));
  };

  const columns = useMemo<DataTableColumn<ToolchainItem>[]>(() => {
    const base: DataTableColumn<ToolchainItem>[] = [
      {
        key: "tool",
        header: t("settings.env.colTool"),
        width: "minmax(105px,0.8fr)",
        render: (tc) => <strong>{tc.id}</strong>,
        sortValue: (tc) => tc.id,
      },
      {
        key: "version",
        header: t("settings.v2.env.colCurrentVersion"),
        width: "minmax(151px,1.2fr)",
        mono: true,
        render: (tc) => {
          const rawVersion = tc.installed ? tc.version || t("settings.env.installed") : t("common.unknown");
          const version = tc.installed ? extractVersionNumber(tc.version) : t("common.unknown");
          return (
            <Tooltip label={rawVersion}>
              <span className="ev-ellipsis">{version}</span>
            </Tooltip>
          );
        },
        sortValue: (tc) => tc.version ?? "",
      },
    ];
    if (!narrow) {
      base.push({
        key: "source",
        header: t("runtime.ports.colSource"),
        width: "75px",
        render: (tc) => <span className="ev-muted">{toolchainSource(tc, t)}</span>,
        sortValue: (tc) => toolchainSource(tc, t),
      });
    }
    base.push(
      {
        key: "path",
        header: t("settings.v2.env.colPath"),
        width: "minmax(141px,1fr)",
        render: (tc) =>
          tc.active_path ? (
            <Tooltip label={tc.active_path}>
              <PathChip path={tc.active_path} maxChars={narrow ? 25 : 38} />
            </Tooltip>
          ) : (
            <span className="ev-muted">{t("common.unknown")}</span>
          ),
      },
      {
        key: "status",
        header: t("settings.plugins.colStatus"),
        width: "81px",
        align: "right",
        render: (tc) => toolchainStatus(tc, t),
      },
    );
    return base;
  }, [narrow, t]);

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("settings.v2.env.toolchainsToolbarAria")}>
          <StatusBadge tone="neutral" label={t("settings.v2.env.toolchainsDetected", { count: toolchains.length })} />
          <ToolbarSpacer />
          <ActionButton size="sm" variant="primary" icon="plus" onClick={() => setInstallOpen(true)}>
            {t("settings.v2.env.installVersion")}
          </ActionButton>
        </Toolbar>
      }
    >
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <div ref={tableRef} className="ev-table-host">
        <DataTable
          ariaLabel={t("settings.v2.env.toolchainsTableAria")}
          columns={columns}
          rows={toolchains}
          getRowId={(tc) => tc.id}
          loading={!spaceStore.storage && toolchains.length === 0}
          empty={spaceStore.storage ? <EmptyState summary={t("settings.v2.env.toolchainsEmpty")} actionLabel={t("settings.v2.env.installVersion")} onAction={() => setInstallOpen(true)} /> : <InlineActivity label={t("settings.env.probingToolchains")} />}
          rowActions={(tc) =>
            tc.installed ? (
              <>
                <IconButton
                  icon="check"
                  label={t("settings.v2.env.switchGlobalTip", { id: tc.id })}
                  busy={busyKey === `use:${tc.id}@latest`}
                  onClick={() => runInstall(`use:${tc.id}@latest`, t("settings.env.toastGlobalSwitched", { id: tc.id }))}
                />
                <IconButton
                  icon="plus"
                  label={t("settings.v2.env.installNewVersionTip", { id: tc.id })}
                  onClick={() => {
                    setInstallSpec(`${tc.id}@`);
                    setInstallOpen(true);
                  }}
                />
              </>
            ) : (
              <IconButton
                icon="plus"
                label={t("settings.v2.env.installToolTip", { id: tc.id })}
                busy={busyKey === `inst:${tc.id}@latest`}
                onClick={() => runInstall(`${tc.id}@latest`, t("settings.env.toastToolInstalled", { id: tc.id }))}
              />
            )
          }
          contextMenu={(rows) => {
            const tc = rows[0];
            if (!tc) return [];
            return [
              {
                label: tc.installed ? t("settings.v2.env.setGlobalLatest") : t("settings.v2.env.installLatest"),
                icon: "plus",
                action: () => runInstall(`${tc.id}@latest`, tc.installed ? t("settings.env.toastGlobalSwitched", { id: tc.id }) : t("settings.env.toastToolInstalled", { id: tc.id })),
              },
            ];
          }}
        />
      </div>
      <OverlayDialog open={installOpen} label={t("settings.v2.env.installDialogTitle")} onCancel={() => setInstallOpen(false)}>
        <div className="ev-dialog-body">
          <TextField
            aria-label={t("settings.v2.env.specInputAria")}
            placeholder={t("settings.v2.env.specPlaceholder")}
            value={installSpec}
            onChange={(e) => setInstallSpec(e.target.value)}
          />
          <div className="ev-card-actions">
            <ActionButton size="sm" variant="ghost" onClick={() => setInstallOpen(false)}>{t("settings.common.cancel")}</ActionButton>
            <ActionButton
              size="sm"
              variant="primary"
              busy={busyKey === `inst:${installSpec.trim()}`}
              disabled={!installSpec.trim()}
              disabledReason={!installSpec.trim() ? t("settings.v2.env.specRequired") : undefined}
              onClick={() => {
                const spec = installSpec.trim();
                runInstall(spec, t("settings.env.toastToolInstalled", { id: spec }));
                setInstallOpen(false);
              }}
            >{t("settings.common.install")}</ActionButton>
          </div>
        </div>
      </OverlayDialog>
    </EdgeView>
  );
}
