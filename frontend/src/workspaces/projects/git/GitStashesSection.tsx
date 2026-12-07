import { useState } from "react";
import { berthApi } from "../../../api/client";
import type { GitStashEntry } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { DataTable } from "../../../ui/data";
import { Checkbox, TextField } from "../../../ui/form";
import { EmptyState, Tooltip } from "../../../ui/overlays";
import type { GitPanelController } from "./types";
import { useI18n } from "../../../i18n";

export function GitStashesSection({ ctl }: { ctl: GitPanelController }) {
  const { t } = useI18n();
  const [stashMessage, setStashMessage] = useState("");
  const [stashUntracked, setStashUntracked] = useState(true);

  const stashAction = (stash: GitStashEntry, mode: "pop" | "apply" | "drop", label: string, danger = false) => (
    <ActionButton
      size="sm"
      variant={danger ? "danger" : "ghost"}
      disabled={ctl.busy}
      disabledReason={ctl.busy ? t("projects.git.busyReason") : undefined}
      title={mode === "pop" ? t("projects.git.stashPopTip") : mode === "apply" ? t("projects.git.stashApplyTip") : t("projects.v2.stashDropTip")}
      onClick={() =>
        void ctl.run(`stash${mode}:${stash.ref}`, async () => {
          await berthApi.applyGitStash(ctl.path, stash.ref, mode);
          if (mode !== "drop") await ctl.onChanged();
          return mode === "pop" ? t("projects.git.toastStashPopped", { ref: stash.ref }) : mode === "apply" ? t("projects.git.toastStashApplied", { ref: stash.ref }) : t("projects.git.toastStashDropped", { ref: stash.ref });
        })
      }
    >
      {label}
    </ActionButton>
  );

  return (
    <div className="pj-git-section-scroll">
      <section className="pj-git-subsection">
        <div className="pj-git-subsection-head"><h3>{t("projects.git.newStashPanel")}</h3></div>
        <div className="pj-form-inline">
          <TextField aria-label={t("projects.git.stashMsgAria")} placeholder={t("projects.git.stashMsgPlaceholder")} value={stashMessage} onChange={(event) => setStashMessage(event.target.value)} />
          <Checkbox label={t("projects.git.stashIncludeUntracked")} checked={stashUntracked} onChange={setStashUntracked} />
          <ActionButton
            size="sm"
            variant="primary"
            busy={ctl.pending("stashCreate")}
            disabled={ctl.changedCount === 0 || (ctl.busy && !ctl.pending("stashCreate"))}
            disabledReason={
              ctl.busy && !ctl.pending("stashCreate")
                ? t("projects.git.busyReason")
                : ctl.changedCount === 0
                  ? t("projects.git.stashCleanReason")
                  : undefined
            }
            onClick={() =>
              void ctl.run("stashCreate", async () => {
                await berthApi.stashGitChanges(ctl.path, stashMessage.trim(), stashUntracked);
                setStashMessage("");
                await ctl.onChanged();
                return t("projects.git.toastStashed");
              })
            }
          >
            {t("projects.git.stashBtn")}
          </ActionButton>
        </div>
      </section>
      {ctl.outcome("stashCreate")}

      <section className="pj-git-subsection">
        <div className="pj-git-subsection-head"><h3>{t("projects.git.stashListTitle", { count: ctl.stashes.length })}</h3></div>
        <DataTable<GitStashEntry>
          ariaLabel={t("projects.v2.stashListAria")}
          rows={ctl.stashes}
          getRowId={(stash) => stash.ref}
          compact
          empty={<EmptyState summary={t("projects.git.emptyStashes")} />}
          columns={[
            {
              key: "message",
              header: t("projects.v2.colNote"),
              width: "minmax(var(--git-wb-list-w), 1.4fr)",
              render: (stash) => (
                <Tooltip label={`${stash.ref} · ${stash.message || t("projects.git.noStashNote")}`}>
                  <span>{stash.message || stash.ref}</span>
                </Tooltip>
              ),
            },
            { key: "ref", header: t("projects.v2.colRef"), width: "var(--col-status)", mono: true, render: (stash) => stash.ref },
            { key: "time", header: t("projects.v2.colTime"), width: "minmax(0, 1fr)", render: (stash) => stash.timestamp || t("projects.common.unknown") },
            { key: "actions", header: t("projects.common.actions"), width: "var(--col-actions)", align: "right", render: () => null },
          ]}
          rowActions={(stash) => (
            <>
              {stashAction(stash, "pop", t("projects.git.stashPopBtn"))}
              {stashAction(stash, "apply", t("projects.git.stashApplyBtn"))}
              {stashAction(stash, "drop", t("projects.common.delete"), true)}
            </>
          )}
        />
      </section>
    </div>
  );
}
