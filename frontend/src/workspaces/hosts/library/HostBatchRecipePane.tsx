import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { RemoteRecipeSpec, SSHHostView } from "../../../api/types";
import { useHosts } from "../../../state/hosts";
import { useActivity } from "../../../state/activity";
import { useFeedback } from "../../../state/feedback";
import { Checkbox, SearchField, Select, TextField } from "../../../ui/form";
import { ActionButton } from "../../../ui/buttons";
import { SurfacePanel } from "../../../ui/data";
import { TagPill } from "../../../ui/readouts";
import { ConfirmDialog, EmptyState, FeedbackBanner } from "../../../ui/overlays";
import { envLabel, envTagTone, resolveRecipeParams } from "../shared/hostUtils";
import { useI18n } from "../../../i18n";

export function HostBatchRecipePane() {
  const { t } = useI18n();
  const hostsStore = useHosts();
  const activityStore = useActivity();
  const feedbackStore = useFeedback();
  const hosts = hostsStore.sshHosts ?? [];
  const recipes = hostsStore.remoteRecipes;
  const pool = hostsStore.sshPoolStats;

  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [recipeId, setRecipeId] = useState("");
  const [paramDrafts, setParamDrafts] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [batchError, setBatchError] = useState<StructuredUIError | null>(null);
  const [pendingBatchProd, setPendingBatchProd] = useState<{
    hostIds: string[];
    prodNames: string[];
    recipe: RemoteRecipeSpec;
    params: Record<string, string>;
  } | null>(null);

  const selectedRecipe = recipes.find((r) => r.id === (recipeId || recipes[0]?.id)) ?? recipes[0];
  const paramSpecs = Object.entries(selectedRecipe?.parameters ?? {});
  const resolvedParams = selectedRecipe ? resolveRecipeParams(selectedRecipe, paramDrafts) : {};

  const filteredHosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter(
      (h) =>
        h.name.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        (h.group ?? "").toLowerCase().includes(q),
    );
  }, [hosts, query]);

  const dispatchBatch = async (
    hostIds: string[],
    recipe: RemoteRecipeSpec,
    params: Record<string, string>,
    grantSessionMinutes = 0,
  ) => {
    const fromDialog = Boolean(pendingBatchProd);
    let dispatched = false;
    setBusyKey("batchDispatch");
    setLocalError(null);
    setBatchError(null);
    try {
      if (grantSessionMinutes > 0) {
        await berthApi.grantSSHSessionApproval(grantSessionMinutes);
      }
      await Promise.all(hostIds.map((hid) => berthApi.runRemoteRecipe(hid, recipe.id, recipe.command, params, true)));
      dispatched = true;
      setPendingBatchProd(null);
      feedbackStore.showToast(
        grantSessionMinutes > 0
          ? t("ssh.batch.dispatchedApprovedToast", { minutes: grantSessionMinutes, count: hostIds.length })
          : t("ssh.batch.dispatchedToast", { count: hostIds.length }),
      );
      await Promise.all([activityStore.refreshActivityData(), hostsStore.refreshSSH()]);
    } catch (err) {
      const failure = classifyError(err as Error);
      if (fromDialog && !dispatched) setBatchError(failure);
      else setLocalError(failure);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {hosts.length === 0 ? (
        <EmptyState summary={t("ssh.batch.noHosts")} />
      ) : recipes.length === 0 || !selectedRecipe ? (
        <EmptyState summary={t("ssh.batch.noRecipes")} />
      ) : (
        <SurfacePanel
          title={t("ssh.batch.panelTitle", { count: selectedIds.size })}
          meta={t("ssh.batch.panelMeta")}
        >
          <div className="workspace-stack">
            <div className="hs-form-grid">
              <div className="hs-form-field">
                <span className="hs-form-label">{t("ssh.batch.recipeLabel")}</span>
                <Select
                  label={t("ssh.batch.recipeSelectAria")}
                  value={selectedRecipe.id}
                  onChange={(nextId) => {
                    setRecipeId(nextId);
                    setParamDrafts({});
                    setPendingBatchProd(null);
                  }}
                  options={recipes.map((r) => ({ value: r.id, label: r.title }))}
                />
              </div>
              {paramSpecs.map(([pName, pSpec]) => (
                <div key={pName} className="hs-form-field">
                  <span className="hs-form-label">{t("ssh.batch.paramLabel", { name: pName })}</span>
                  {pSpec.choices && pSpec.choices.length > 0 ? (
                    <Select
                      label={t("ssh.batch.paramAria", { name: pName })}
                      value={resolvedParams[pName] ?? ""}
                      onChange={(val) => setParamDrafts((cur) => ({ ...cur, [pName]: val }))}
                      options={pSpec.choices.map((c) => ({ value: c, label: c }))}
                    />
                  ) : (
                    <TextField
                      type="text"
                      aria-label={t("ssh.batch.paramAria", { name: pName })}
                      placeholder={`${pName}${pSpec.default ? ` (${pSpec.default})` : ""}`}
                      value={resolvedParams[pName] ?? ""}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setParamDrafts((cur) => ({ ...cur, [pName]: nextVal }));
                      }}
                    />
                  )}
                </div>
              ))}
            </div>

            {selectedRecipe.summary ? <div className="collection-note">{selectedRecipe.summary}</div> : null}

            <div className="toolbar-row">
              <SearchField value={query} onChange={setQuery} label={t("ssh.batch.searchAria")} placeholder={t("ssh.batch.searchPlaceholder")} />
              <span className="toolbar-spacer" />
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => setSelectedIds(new Set(filteredHosts.map((h) => h.id)))}
              >
                {t("ssh.batch.selectAll", { count: filteredHosts.length })}
              </ActionButton>
              <ActionButton size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>
                {t("ssh.batch.clear")}
              </ActionButton>
            </div>

            <div className="panel-inset">
              <div className="workspace-stack hs-batch-host-list">
                {filteredHosts.map((h) => (
                  <div key={h.id} className="toolbar-row hs-batch-host-row">
                    <Checkbox
                      checked={selectedIds.has(h.id)}
                      onChange={(checked) => {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (checked) next.add(h.id);
                          else next.delete(h.id);
                          return next;
                        });
                      }}
                      label={`${h.name} (${h.user}@${h.host}:${h.port})`}
                    />
                    <TagPill tone={envTagTone(h.env_tag)} label={envLabel(h.env_tag)} />
                  </div>
                ))}
              </div>
            </div>

            <div className="hs-form-footer">
              <ActionButton
                size="sm"
                variant="primary"
                disabled={selectedIds.size === 0}
                busy={busyKey === "batchDispatch"}
                onClick={() => {
                  const hostIds = [...selectedIds];
                  const selectedHostObjs = hostIds
                    .map((id) => hosts.find((x) => x.id === id))
                    .filter((x): x is SSHHostView => Boolean(x));
                  const prodHosts = selectedHostObjs.filter((x) => x.env_tag === "prod" || x.require_confirm);
                  if (prodHosts.length > 0 && !pool?.prod_approved) {
                    setBatchError(null);
                    setPendingBatchProd({
                      hostIds,
                      prodNames: prodHosts.map((x) => x.name),
                      recipe: selectedRecipe,
                      params: resolvedParams,
                    });
                    return;
                  }
                  void dispatchBatch(hostIds, selectedRecipe, resolvedParams, 0);
                }}
              >
                {t("ssh.batch.dispatchBtn", { count: selectedIds.size })}
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      )}

      <ConfirmDialog
        open={Boolean(pendingBatchProd)}
        danger
        title={t("ssh.batch.prodDialogTitle")}
        items={pendingBatchProd?.prodNames ?? []}
        consequence={
          pendingBatchProd
            ? t("ssh.batch.prodDialogConsequence", { count: pendingBatchProd.prodNames.length, title: pendingBatchProd.recipe.title })
            : null
        }
        confirmLabel={t("ssh.batch.prodConfirmOnce")}
        busy={busyKey === "batchDispatch"}
        error={batchError}
        secondary={
          <ActionButton
            disabled={busyKey === "batchDispatch"}
            onClick={() => {
              if (pendingBatchProd) {
                void dispatchBatch(pendingBatchProd.hostIds, pendingBatchProd.recipe, pendingBatchProd.params, 30);
              }
            }}
          >
            {t("ssh.batch.prodApprove30")}
          </ActionButton>
        }
        onConfirm={() => {
          if (pendingBatchProd) {
            void dispatchBatch(pendingBatchProd.hostIds, pendingBatchProd.recipe, pendingBatchProd.params, 0);
          }
        }}
        onCancel={() => {
          setPendingBatchProd(null);
          setBatchError(null);
        }}
      />
    </div>
  );
}

