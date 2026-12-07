import type { ActionDefinition, ActionPreview } from "../../../api/actions";
import { ActionButton } from "../../../ui/buttons";
import { DataTable } from "../../../ui/data";
import { Select, TextField } from "../../../ui/form";
import { EmptyState, SkeletonPanel } from "../../../ui/overlays";
import { TagPill } from "../../../ui/readouts";
import { useI18n } from "../../../i18n";

export interface ActionListRow {
  id: string;
  def: ActionDefinition;
}

export function ActionList({
  rows,
  loading,
  busy,
  previews,
  resolvedParams,
  onParamChange,
  onPreview,
  onRun,
}: {
  rows: ActionListRow[];
  loading: boolean;
  busy: boolean;
  previews: Record<string, ActionPreview>;
  resolvedParams: (actionId: string) => Record<string, string>;
  onParamChange: (actionId: string, name: string, value: string) => void;
  onPreview: (actionId: string) => void;
  onRun: (actionId: string) => void;
}) {
  const { t } = useI18n();
  if (loading) return <SkeletonPanel variant="table" rows={3} />;

  return (
    <>
      <DataTable<ActionListRow>
        ariaLabel={t("projects.v2.actionsAria")}
        rows={rows}
        getRowId={(row) => row.id}
        selectionMode="single"
        onActivate={(row) => onRun(row.id)}
        empty={<EmptyState summary={t("projects.actions.emptyActions")} />}
        contextMenu={(items) => {
          const row = items[0];
          if (!row) return [];
          return [
            ...(row.def.preview_args?.length ? [{ label: t("projects.v2.previewActionMenu"), icon: "check" as const, action: () => onPreview(row.id) }] : []),
            { label: t("projects.v2.runActionMenu"), icon: "play" as const, action: () => onRun(row.id) },
          ];
        }}
        columns={[
          {
            key: "action",
            header: t("projects.actions.colAction"),
            width: "minmax(0, .95fr)",
            sortValue: (row) => row.def.title,
            render: (row) => (
              <span className="pj-cell-main" title={row.def.source.file}>
                <strong>{row.def.title}</strong>
                <span className="pj-note pj-mono">{row.id}</span>
              </span>
            ),
          },
          {
            key: "category",
            header: t("projects.actions.colCategory"),
            width: "var(--table-port-w)",
            render: (row) => <TagPill tone="muted" label={row.def.category} />,
          },
          {
            key: "params",
            header: t("projects.actions.colParams"),
            width: "minmax(0, 1.35fr)",
            render: (row) => {
              const params = Object.entries(row.def.parameters ?? {});
              if (!params.length) return <span className="pj-note">—</span>;
              const currentValues = resolvedParams(row.id);
              return (
                <span className="pj-action-params">
                  {params.map(([name, parameter]) =>
                    parameter.choices.length > 0 ? (
                      <Select
                        key={name}
                        label={name}
                        value={currentValues[name] ?? ""}
                        onChange={(choice) => onParamChange(row.id, name, choice)}
                        options={parameter.choices.map((choice) => ({ value: choice, label: choice }))}
                      />
                    ) : (
                      <TextField
                        key={name}
                        type="text"
                        aria-label={name}
                        placeholder={name}
                        value={currentValues[name] ?? ""}
                        onChange={(event) => onParamChange(row.id, name, event.target.value)}
                      />
                    ),
                  )}
                </span>
              );
            },
          },
          { key: "actions", header: t("projects.common.actions"), width: "var(--col-actions)", align: "right", render: () => null },
        ]}
        rowActions={(row) => {
          const preview = previews[row.id];
          const needsPreview = row.def.category === "release" && !preview;
          return (
            <>
              {row.def.preview_args?.length ? (
                <ActionButton size="sm" variant="ghost" disabled={busy} onClick={() => onPreview(row.id)}>
                  {t("projects.actions.previewBtn")}
                </ActionButton>
              ) : null}
              <ActionButton
                size="sm"
                variant="secondary"
                disabled={busy || needsPreview}
                disabledReason={needsPreview ? t("projects.v2.releaseNeedsPreviewReason") : busy ? t("projects.v2.otherProjectOpBusy") : undefined}
                onClick={() => onRun(row.id)}
              >
                {t("projects.actions.runBtn")}
              </ActionButton>
            </>
          );
        }}
      />

      {Object.entries(previews).map(([actionId, preview]) =>
        preview.result ? (
          <div key={actionId} className="pj-groove">
            <div className="pj-groove-row">
              <strong>{t("projects.actions.previewResultTitle", { title: rows.find((row) => row.id === actionId)?.def.title ?? actionId })}</strong>
              <span className="pj-note tabular-nums">{t("projects.actions.digestPrefix", { digest: preview.plan.digest.slice(0, 12) })}</span>
            </div>
            <pre className="pj-activity-output">{JSON.stringify(preview.result, null, 2)}</pre>
          </div>
        ) : null,
      )}
    </>
  );
}
