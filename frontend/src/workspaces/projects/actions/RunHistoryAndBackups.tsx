import type { ActionRun, ProjectBackup } from "../../../api/actions";
import { actionApi } from "../../../api/client";
import { ActionButton } from "../../../ui/buttons";
import { DataTable } from "../../../ui/data";
import { StatusBadge } from "../../../ui/readouts";
import { runStatus } from "./actionUtils";
import { useI18n } from "../../../i18n";

export function RunHistoryAndBackups({
  project,
  tree,
  runs,
  backups,
  perform,
}: {
  project: string;
  tree: string;
  runs: ActionRun[];
  backups: ProjectBackup[];
  perform: (operation: () => Promise<void>) => Promise<void>;
}) {
  const { t } = useI18n();
  const shownRuns = runs.slice(0, 5);

  return (
    <>
      {shownRuns.length > 0 ? (
        <DataTable<ActionRun>
          ariaLabel={t("projects.actions.recentRunsCol")}
          rows={shownRuns}
          getRowId={(run) => run.run_id}
          selectionMode="single"
          onActivate={(run) => void perform(() => actionApi.show(run.run_id))}
          contextMenu={(items) => {
            const run = items[0];
            return run ? [{ label: t("projects.common.viewOutput"), icon: "logs", action: () => void perform(() => actionApi.show(run.run_id)) }] : [];
          }}
          columns={[
            { key: "title", header: t("projects.actions.recentRunsCol"), width: "minmax(0, 1fr)", render: (run) => run.title },
            {
              key: "status",
              header: t("projects.common.status"),
              width: "var(--col-status)",
              render: (run) => (
                <StatusBadge
                  tone={run.status === "succeeded" ? "ok" : run.status === "failed" ? "danger" : run.status === "running" ? "starting" : "warn"}
                  label={runStatus(run.status, t)}
                />
              ),
            },
            { key: "actions", header: t("projects.common.actions"), width: "var(--col-actions)", align: "right", render: () => null },
          ]}
          rowActions={(run) => (
            <ActionButton size="sm" variant="ghost" onClick={() => void perform(() => actionApi.show(run.run_id))}>
              {t("projects.common.viewOutput")}
            </ActionButton>
          )}
        />
      ) : null}

      {backups.length > 0 ? (
        <div className="pj-row">
          <span className="pj-note">{t("projects.actions.backupsLabel")}</span>
          {backups.map((backup) => (
            <ActionButton
              key={backup.id + backup.path}
              size="sm"
              variant="ghost"
              disabled={!backup.exists}
              disabledReason={!backup.exists ? t("projects.v2.backupDirMissingReason") : undefined}
              onClick={() => void perform(() => actionApi.openBackup(project, tree, backup.id))}
            >
              {backup.label}
            </ActionButton>
          ))}
        </div>
      ) : null}
    </>
  );
}
