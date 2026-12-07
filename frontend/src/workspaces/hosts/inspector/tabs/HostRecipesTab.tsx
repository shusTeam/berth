import { useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../../api/client";
import type { ActionRun } from "../../../../api/actions";
import type { RemoteRecipeSpec, SSHHostProbe, SSHHostView } from "../../../../api/types";
import { useActivity } from "../../../../state/activity";
import { useHosts } from "../../../../state/hosts";
import { useFeedback } from "../../../../state/feedback";
import { ActionButton, IconButton } from "../../../../ui/buttons";
import { DataTable, type DataTableColumn } from "../../../../ui/data";
import { Select, TextField } from "../../../../ui/form";
import { CopyPill, StatusBadge } from "../../../../ui/readouts";
import { EmptyState, FeedbackBanner } from "../../../../ui/overlays";
import type { AnchoredMenuItem } from "../../../../ui/overlays";
import { resolveRecipeParams } from "../../shared/hostUtils";
import { LastRunSummary, useHostActionGuard } from "../hostDetailShared";
import { useI18n } from "../../../../i18n";

export function HostRecipesTab({ host, probe }: { host: SSHHostView; probe?: SSHHostProbe }) {
  const { t } = useI18n();
  const hostsStore = useHosts();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const recipes = hostsStore.remoteRecipes;
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<ActionRun | undefined>(undefined);
  const [recipeParamDrafts, setRecipeParamDrafts] = useState<Record<string, Record<string, string>>>({});
  const { runGuarded, confirmDialog } = useHostActionGuard(host, setLocalError);
  const caps = new Set(probe?.capabilities ?? []);

  const executeHostRun = async (command: string, recipeId = "", params: Record<string, string> = {}) => {
    setBusyKey(`exec:${host.id}`);
    setLocalError(null);
    try {
      const run = await berthApi.runRemoteRecipe(host.id, recipeId, command, params, true);
      setLastRun(run);
      feedbackStore.showToast(t("ssh.detail.startedTaskToast", { title: run.title }));
      await Promise.all([activityStore.refreshActivityData(), hostsStore.refreshSSH()]);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const executeRollbackRecipe = async (recipeId: string, params: Record<string, string>) => {
    setBusyKey(`rollback:${host.id}:${recipeId}`);
    setLocalError(null);
    try {
      const run = await berthApi.rollbackRemoteRecipe(host.id, recipeId, params, true);
      setLastRun(run);
      feedbackStore.showToast(t("ssh.detail.startedRollbackToast", { title: run.title }));
      await Promise.all([activityStore.refreshActivityData(), hostsStore.refreshSSH()]);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const triggerHostRun = (title: string, command: string, recipeId = "", params: Record<string, string> = {}) => {
    runGuarded(title, command, () => executeHostRun(command, recipeId, params));
  };

  const triggerRollbackRecipe = (rc: RemoteRecipeSpec, params: Record<string, string>) => {
    const command = rc.rollback_command || t("ssh.detail.rollbackCmdFallback", { paths: (rc.backup_paths ?? []).join(", ") });
    runGuarded(t("ssh.detail.rollbackRecipeTitle", { title: rc.title }), command, () => executeRollbackRecipe(rc.id, params));
  };

  const renderParams = (rc: RemoteRecipeSpec) => {
    const paramKey = `${host.id}:${rc.id}`;
    const paramSpecs = Object.entries(rc.parameters ?? {});
    if (paramSpecs.length === 0) return <span className="hs-muted-line">—</span>;
    const currentParams = resolveRecipeParams(rc, recipeParamDrafts[paramKey]);
    return (
      <span className="hs-param-row">
        {paramSpecs.map(([pName, pSpec]) => pSpec.choices && pSpec.choices.length > 0 ? (
          <Select key={pName} label={pName} value={currentParams[pName] ?? ""} onChange={(val) => setRecipeParamDrafts((prev) => ({ ...prev, [paramKey]: { ...(prev[paramKey] ?? {}), [pName]: val } }))} options={pSpec.choices.map((c) => ({ value: c, label: c }))} />
        ) : (
          <TextField key={pName} type="text" aria-label={t("ssh.detail.recipeParamAria", { title: rc.title, param: pName })} placeholder={pSpec.default || pName} value={currentParams[pName] ?? ""} onChange={(e) => setRecipeParamDrafts((prev) => ({ ...prev, [paramKey]: { ...(prev[paramKey] ?? {}), [pName]: e.target.value } }))} />
        ))}
      </span>
    );
  };

  const applicableOf = (rc: RemoteRecipeSpec) => !rc.capabilities?.length || rc.capabilities.every((c) => caps.has(c));
  const canRollback = (rc: RemoteRecipeSpec) => Boolean(rc.rollback_command || (rc.backup_paths && rc.backup_paths.length > 0));
  const executeRecipe = (rc: RemoteRecipeSpec) => {
    const currentParams = resolveRecipeParams(rc, recipeParamDrafts[`${host.id}:${rc.id}`]);
    triggerHostRun(rc.title, rc.command, rc.id, currentParams);
  };
  const rollbackRecipe = (rc: RemoteRecipeSpec) => {
    const currentParams = resolveRecipeParams(rc, recipeParamDrafts[`${host.id}:${rc.id}`]);
    triggerRollbackRecipe(rc, currentParams);
  };

  const columns: DataTableColumn<RemoteRecipeSpec>[] = [
    {
      key: "title",
      header: t("ssh.detail.colRecipe"),
      width: "minmax(141px,1fr)",
      sortValue: (rc) => rc.title,
      render: (rc) => (
        <span className="hs-cell-stack">
          <strong>{rc.title}</strong>
          {rc.summary ? <span className="hs-ellipsis hs-muted-line" title={rc.summary}>{rc.summary}</span> : null}
        </span>
      ),
    },
    { key: "command", header: t("ssh.detail.colCommand"), width: "minmax(121px,0.9fr)", render: (rc) => <CopyPill label={rc.command.length > 38 ? `${rc.command.slice(0, 38)}…` : rc.command} value={rc.command} /> },
    { key: "params", header: t("ssh.detail.colParams"), width: "minmax(111px,0.9fr)", render: renderParams },
    {
      key: "applicable",
      header: t("ssh.detail.colApplicable"),
      width: "71px",
      render: (rc) => (
        <StatusBadge
          tone={applicableOf(rc) ? "neutral" : "warn"}
          label={applicableOf(rc) ? t("ssh.detail.capMatched") : t("ssh.detail.capUnprobed")}
          tooltip={rc.capabilities?.length ? t("ssh.detail.capTooltip", { caps: rc.capabilities.join("、"), suffix: applicableOf(rc) ? t("ssh.detail.capReadySuffix") : t("ssh.detail.capMissingSuffix") }) : t("ssh.detail.capGenericTooltip")}
        />
      ),
    },
  ];

  const menuItems = (rows: RemoteRecipeSpec[]): AnchoredMenuItem[] => {
    const rc = rows[0];
    if (!rc) return [];
    return [
      { label: t("ssh.v2.recipes.runRecipe"), icon: "play" as const, shortcut: "Enter", action: () => executeRecipe(rc) },
      ...(canRollback(rc) ? [{ label: t("ssh.v2.recipes.rollbackDots"), icon: "restore" as const, danger: true, dividerBefore: true, action: () => rollbackRecipe(rc) }] : []),
    ];
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      {recipes.length === 0 ? (
        <EmptyState summary={t("ssh.detail.recipesEmpty")} />
      ) : (
        <DataTable
          ariaLabel={t("ssh.v2.recipes.tableAria", { name: host.name })}
          columns={columns}
          rows={recipes}
          getRowId={(rc) => rc.id}
          onActivate={executeRecipe}
          rowActions={(rc) => (
            <>
              {canRollback(rc) ? (
                <IconButton icon="restore" label={t("ssh.v2.recipes.rollbackItemAria", { title: rc.title })} busy={busyKey === `rollback:${host.id}:${rc.id}`} onClick={() => rollbackRecipe(rc)} />
              ) : null}
              <ActionButton size="sm" variant="secondary" busy={busyKey === `exec:${host.id}`} onClick={() => executeRecipe(rc)}>{t("ssh.workbench.runBtn")}</ActionButton>
            </>
          )}
          contextMenu={menuItems}
        />
      )}
      <LastRunSummary run={lastRun} />
      {confirmDialog}
    </div>
  );
}
