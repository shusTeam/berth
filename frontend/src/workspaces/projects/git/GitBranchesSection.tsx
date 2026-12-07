import { useState } from "react";
import { berthApi } from "../../../api/client";
import type { GitBranchInfo } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { DataTable } from "../../../ui/data";
import { TextField } from "../../../ui/form";
import { EmptyState, Tooltip } from "../../../ui/overlays";
import { StatusBadge } from "../../../ui/readouts";
import type { GitPanelController } from "./types";
import { useI18n } from "../../../i18n";

function branchDetail(branch: GitBranchInfo) {
  if (!branch.subject) return branch.short_hash || "—";
  return (
    <Tooltip label={`${branch.short_hash ? `${branch.short_hash} · ` : ""}${branch.subject}`}>
      <span>{branch.subject}</span>
    </Tooltip>
  );
}

export function GitBranchesSection({ ctl }: { ctl: GitPanelController }) {
  const { t } = useI18n();
  const [newBranchName, setNewBranchName] = useState("");

  return (
    <div className="pj-git-section-scroll">
      <section className="pj-git-subsection">
        <div className="pj-git-subsection-head"><h3>{t("projects.git.newBranchPanel")}</h3></div>
        <div className="pj-form-inline">
          <TextField
            aria-label={t("projects.git.newBranchAria")}
            placeholder={t("projects.git.newBranchPlaceholder")}
            value={newBranchName}
            onChange={(event) => setNewBranchName(event.target.value)}
          />
          <ActionButton
            size="sm"
            variant="primary"
            busy={ctl.pending("newBranch")}
            disabled={!newBranchName.trim() || (ctl.busy && !ctl.pending("newBranch"))}
            disabledReason={
              ctl.busy && !ctl.pending("newBranch")
                ? t("projects.git.busyReason")
                : !newBranchName.trim()
                  ? t("projects.git.needBranchNameReason")
                  : undefined
            }
            onClick={() =>
              void ctl.run("newBranch", async () => {
                const target = newBranchName.trim();
                await berthApi.checkoutGitBranch(ctl.path, target, true, "");
                setNewBranchName("");
                await ctl.onChanged();
                return t("projects.git.toastCreatedSwitchedBranch", { name: target });
              })
            }
          >
            {t("projects.git.createSwitchBtn")}
          </ActionButton>
        </div>
      </section>
      {ctl.outcome("newBranch")}

      <section className="pj-git-subsection">
        <div className="pj-git-subsection-head"><h3>{t("projects.git.localBranchesTitle", { count: ctl.localBranches.length })}</h3></div>
        <DataTable<GitBranchInfo>
          ariaLabel={t("projects.v2.localBranchesAria")}
          rows={ctl.localBranches}
          getRowId={(branch) => branch.name}
          compact
          empty={<EmptyState summary={t("projects.git.emptyLocalBranches")} />}
          columns={[
            {
              key: "name",
              header: t("projects.v2.colBranch"),
              width: "minmax(var(--git-wb-side-w), 1fr)",
              render: (branch) => (
                <Tooltip label={branch.upstream ? `${branch.name} → ${branch.upstream}` : branch.name}>
                  <span className="pj-cell-main">
                    <strong>{branch.name}</strong>
                    {branch.is_current ? <span className="pj-note">{t("projects.git.graphScopeCurrent")}</span> : branch.upstream ? <span className="pj-note">{t("projects.git.trackingMeta", { upstream: branch.upstream })}</span> : null}
                  </span>
                </Tooltip>
              ),
            },
            {
              key: "head",
              header: t("projects.v2.colLatestCommit"),
              width: "minmax(var(--git-wb-list-w), 1.4fr)",
              render: branchDetail,
            },
            {
              key: "state",
              header: t("projects.common.status"),
              width: "var(--col-status)",
              render: (branch) => (branch.is_current ? <StatusBadge tone="ok" label="HEAD" tooltip={t("projects.git.headBadgeTip")} /> : <span className="pj-note">{t("common.volume.cat.free")}</span>),
            },
            {
              key: "actions",
              header: t("projects.common.actions"),
              width: "var(--col-actions)",
              align: "right",
              render: () => null,
            },
          ]}
          rowActions={(branch) =>
            !branch.is_current ? (
              <>
                <ActionButton
                  size="sm"
                  variant="secondary"
                  disabled={ctl.busy}
                  disabledReason={ctl.busy ? t("projects.git.busyReason") : undefined}
                  onClick={() =>
                    void ctl.run(`checkout:${branch.name}`, async () => {
                      await berthApi.checkoutGitBranch(ctl.path, branch.name, false, "");
                      await ctl.onChanged();
                      return t("projects.git.toastCheckedOut", { name: branch.name });
                    })
                  }
                >
                  {t("projects.git.switchHoverHint")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="danger"
                  disabled={ctl.busy}
                  disabledReason={ctl.busy ? t("projects.git.busyReason") : undefined}
                  onClick={() =>
                    void ctl.run(`delbr:${branch.name}`, async () => {
                      await berthApi.deleteGitBranch(ctl.path, branch.name, false);
                      return t("projects.git.toastDeletedBranch", { name: branch.name });
                    })
                  }
                >
                  {t("projects.common.delete")}
                </ActionButton>
              </>
            ) : null
          }
        />
      </section>

      {ctl.remoteBranches.length > 0 ? (
        <section className="pj-git-subsection">
          <div className="pj-git-subsection-head"><h3>{t("projects.git.remoteBranchesTitle", { count: ctl.remoteBranches.length })}</h3></div>
          <DataTable<GitBranchInfo>
            ariaLabel={t("projects.v2.remoteBranchesAria")}
            rows={ctl.remoteBranches}
            getRowId={(branch) => branch.name}
            compact
            columns={[
              {
                key: "name",
                header: t("projects.v2.colBranch"),
                width: "minmax(var(--git-wb-side-w), 1fr)",
                render: (branch) => (
                  <Tooltip label={branch.name}><span>{branch.name}</span></Tooltip>
                ),
              },
              {
                key: "head",
                header: t("projects.v2.colLatestCommit"),
                width: "minmax(var(--git-wb-list-w), 1.4fr)",
                render: branchDetail,
              },
              {
                key: "actions",
                header: t("projects.common.actions"),
                width: "var(--col-actions)",
                align: "right",
                render: () => null,
              },
            ]}
            rowActions={(branch) => (
              <ActionButton
                size="sm"
                variant="secondary"
                disabled={ctl.busy}
                disabledReason={ctl.busy ? t("projects.git.busyReason") : undefined}
                onClick={() =>
                  void ctl.run(`checkout:${branch.name}`, async () => {
                    await berthApi.checkoutGitBranch(ctl.path, branch.name, false, "");
                    await ctl.onChanged();
                    return t("projects.git.toastCheckedOutRemote", { name: branch.name });
                  })
                }
              >
                {t("projects.git.checkoutBtn")}
              </ActionButton>
            )}
          />
        </section>
      ) : null}
    </div>
  );
}
