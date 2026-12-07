import { berthApi, classifyError } from "../../../api/client";
import type { ServiceCandidate, ServiceSpecInput, ServiceSpecPatch } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { DataTable, SurfacePanel } from "../../../ui/data";
import { Tooltip } from "../../../ui/overlays";
import type { useProjectWindowController } from "./useProjectWindowController";
import { useI18n } from "../../../i18n";

type Ctx = ReturnType<typeof useProjectWindowController>;

function buildSpec(cand: ServiceCandidate): ServiceSpecInput {
  return {
    command: cand.command,
    working_subdir: cand.working_subdir || undefined,
    port: cand.port && cand.port > 0 ? cand.port : undefined,
    ready_http: cand.ready_http || undefined,
    ready_tcp: cand.ready_tcp,
  };
}

export function ServiceCandidatesPanel({ ctx, projectId, projectPath }: { ctx: Ctx; projectId: string; projectPath: string }) {
  const { t } = useI18n();
  if (ctx.candidates.length === 0) return null;

  const saveCandidate = (cand: ServiceCandidate, start: boolean) => {
    const key = start ? `candstart:${cand.name}` : `candadd:${cand.name}`;
    const exists = ctx.svcs.some((s) => s.name === cand.name);
    const persist = () => {
      if (!exists) {
        return berthApi.saveProjectService(projectId, projectPath, cand.name, buildSpec(cand), true);
      }
      const patch: ServiceSpecPatch = {
        command: cand.command,
        working_subdir: cand.working_subdir ?? "",
        port: cand.port ?? 0,
        ready_http: cand.ready_http ?? "",
        ready_tcp: Boolean(cand.ready_tcp),
      };
      return berthApi.patchProjectService(projectId, projectPath, cand.name, patch, true);
    };
    ctx.setBusyKey(key);
    ctx.setLocalError(null);
    if (start) ctx.setLastStartAttempt(cand.name);
    void persist()
      .then(() => (start ? ctx.projectsStore.controlServices("start", projectId, cand.name) : undefined))
      .then(() => Promise.all([ctx.projectsStore.refreshFleet(true), ctx.machineStore.refreshRuntime(true)]))
      .then(() => ctx.feedbackStore.showToast(start ? t("projects.window.toastSavedStartedCand", { name: cand.name }) : t("projects.window.toastAddedCand", { name: cand.name })))
      .catch((error) => ctx.setLocalError(classifyError(error as Error)))
      .finally(() => ctx.setBusyKey(null));
  };

  return (
    <SurfacePanel title={t("projects.window.candidatesTitle", { count: ctx.candidates.length })} flush>
      <DataTable<ServiceCandidate>
        ariaLabel={t("projects.v2.candidatesAria")}
        rows={ctx.candidates}
        getRowId={(cand) => `${cand.name}:${cand.command}:${cand.working_subdir ?? ""}`}
        compact
        columns={[
          {
            key: "service",
            header: t("projects.window.colCandidateSvc"),
            width: "minmax(0, 1.3fr)",
            render: (cand) => (
              <span className="pj-cell-main">
                <strong>{cand.name}</strong>
                <Tooltip label={cand.working_subdir ? t("projects.window.candSubdirTip", { cmd: cand.command, dir: cand.working_subdir }) : cand.command}>
                  <code className="pj-code-pill">{cand.command}</code>
                </Tooltip>
              </span>
            ),
          },
          {
            key: "source",
            header: t("projects.window.colSourceSubdir"),
            width: "minmax(0, .9fr)",
            render: (cand) => (
              <span className="pj-cell-inline">
                <span className="pj-pill">{cand.source}</span>
                {cand.working_subdir ? <span className="pj-note">{cand.working_subdir}</span> : null}
              </span>
            ),
          },
          { key: "port", header: t("projects.common.port"), width: "var(--table-num-w)", align: "right", mono: true, render: (cand) => (cand.port ? `:${cand.port}` : "—") },
          { key: "actions", header: t("projects.common.actions"), width: "var(--col-actions)", align: "right", render: () => null },
        ]}
        rowActions={(cand) => (
          <>
            <ActionButton size="sm" variant="primary" busy={ctx.busyKey === `candstart:${cand.name}`} onClick={() => saveCandidate(cand, true)}>
              {t("projects.window.saveAndStartBtn")}
            </ActionButton>
            <ActionButton size="sm" variant="ghost" busy={ctx.busyKey === `candadd:${cand.name}`} onClick={() => saveCandidate(cand, false)}>
              {t("projects.window.addOnlyBtn")}
            </ActionButton>
          </>
        )}
      />
    </SurfacePanel>
  );
}
