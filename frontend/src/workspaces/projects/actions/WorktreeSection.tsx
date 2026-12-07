import { useState } from "react";
import { berthApi } from "../../../api/client";
import type { CreateWorktreeOptions, WorktreeInfo } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { DataTable } from "../../../ui/data";
import { Checkbox, Disclosure, Select, TextField } from "../../../ui/form";
import { ConfirmDialog, Tooltip } from "../../../ui/overlays";
import { PathChip, StatusBadge, TagPill } from "../../../ui/readouts";
import { usePlugins } from "../../../state/plugins";
import { useI18n } from "../../../i18n";

export function WorktreeSection({
  trees,
  tree,
  busy,
  perform,
  onTreeSelect,
  onCreateTree,
  onRemoveTree,
}: {
  trees: WorktreeInfo[];
  tree: string;
  busy: boolean;
  perform: (operation: () => Promise<void>) => Promise<void>;
  onTreeSelect: (tree: string) => void;
  onCreateTree: (opts: CreateWorktreeOptions) => Promise<void>;
  onRemoveTree: (target: WorktreeInfo) => Promise<void>;
}) {
  const pluginsStore = usePlugins();
  const { t } = useI18n();
  const [treeSlug, setTreeSlug] = useState("");
  const [treeBranch, setTreeBranch] = useState("");
  const [treeBaseRef, setTreeBaseRef] = useState("HEAD");
  const [createBranch, setCreateBranch] = useState(true);
  const [treeChange, setTreeChange] = useState<{ mode: "create" | "archive"; targetTree?: WorktreeInfo }>();
  const activeTrees = trees.filter((entry) => !entry.prunable);

  if (!trees.length) return null;

  const pluginActions = (entry: WorktreeInfo) => pluginsStore
    .activeMenuActions("git")
    .filter(({ action }) => ["open-git", "diff-git"].includes(action.id))
    .map(({ plugin, action }) => ({
      key: plugin.id + action.id,
      title: action.title,
      icon: action.id === "diff-git" ? "code" as const : "external" as const,
      run: () => void perform(() => berthApi.invokeExtPluginAction(plugin.id, action.id, { path: entry.path })),
    }));

  const statusOf = (entry: WorktreeInfo) => entry.dirty_count > 0
    ? t("projects.v2.wtDirtyCount", { count: entry.dirty_count })
    : entry.unpushed_count > 0
      ? t("projects.actions.badgeUnpushed", { count: entry.unpushed_count })
      : t("projects.actions.badgeClean");
  const keyOf = (entry: WorktreeInfo) => entry.id || entry.path;
  const labelOf = (entry: WorktreeInfo) => entry.branch || entry.head?.slice(0, 8) || entry.slug || t("projects.actions.worktreeFallback");
  const chooseExecutionTree = (entry: WorktreeInfo) => onTreeSelect(entry.is_main ? "" : keyOf(entry));
  const selectedTreeId = tree || activeTrees.find((entry) => entry.is_main)?.id || "";

  return (
    <div className="pj-stack">
      <div className="pj-row">
        <strong className="pj-section-title">{t("projects.actions.worktreesTitle", { count: activeTrees.length })}</strong>
        <span className="pj-spacer" />
        <Select
          label={t("projects.actions.selectWorktree")}
          value={tree || "default"}
          onChange={(next) => onTreeSelect(next === "default" ? "" : next)}
          options={[
            { value: "default", label: t("projects.actions.useMainDir") },
            ...activeTrees.map((entry) => ({
              value: keyOf(entry),
              label: `${labelOf(entry)} · ${entry.path}`,
            })),
          ]}
        />
      </div>

      <DataTable<WorktreeInfo>
        ariaLabel={t("projects.v2.projectWorktreesAria")}
        rows={activeTrees}
        getRowId={keyOf}
        selectionMode="single"
        selectedIds={selectedTreeId ? [selectedTreeId] : []}
        onSelectionChange={(ids) => {
          const next = activeTrees.find((entry) => keyOf(entry) === ids[0]);
          if (next) chooseExecutionTree(next);
        }}
        onActivate={chooseExecutionTree}
        contextMenu={(items) => {
          const entry = items[0];
          if (!entry) return [];
          const branchTitle = labelOf(entry);
          return [
            { label: t("projects.v2.useAsActionWorktree"), icon: "check", action: () => chooseExecutionTree(entry) },
            ...pluginActions(entry).map((item) => ({ label: item.title, icon: item.icon, action: item.run })),
            ...(!entry.is_main && !entry.locked
              ? [{ label: t("projects.v2.removeWorktreeMenu", { name: branchTitle }), icon: "trash" as const, danger: true, dividerBefore: true, action: () => setTreeChange({ mode: "archive", targetTree: entry }) }]
              : []),
          ];
        }}
        columns={[
          {
            key: "branch",
            header: t("projects.actions.colBranchCommit"),
            width: "minmax(0, .95fr)",
            render: (entry) => {
              const branchTitle = labelOf(entry);
              return (
                <Tooltip label={branchTitle} details={[entry.is_main ? t("projects.v2.wtTypeMainDetail") : t("projects.v2.wtTypeManagedDetail", { slot: entry.slot }), t("projects.v2.wtDirDetail", { path: entry.path }), t("projects.v2.wtStatusDetail", { status: statusOf(entry) })]}>
                  <span className="pj-cell-main">
                    <strong className="pj-cell-ellipsis">{branchTitle}</strong>
                    {entry.is_main ? <TagPill tone="muted" label={t("projects.v2.mainWorktreeBadge")} /> : null}
                  </span>
                </Tooltip>
              );
            },
          },
          {
            key: "path",
            header: t("projects.actions.colDirectory"),
            width: "minmax(0, 1fr)",
            render: (entry) => <PathChip path={entry.path} maxChars={34} />,
          },
          {
            key: "state",
            header: t("projects.common.status"),
            width: "var(--col-status)",
            render: (entry) => (
              <StatusBadge
                tone={entry.dirty_count > 0 || entry.unpushed_count > 0 ? "warn" : "ok"}
                label={statusOf(entry)}
                tooltip={t("projects.v2.wtPathTooltip", { path: entry.path })}
              />
            ),
          },
          { key: "actions", header: t("projects.common.actions"), width: "var(--col-actions)", align: "right", render: () => null },
        ]}
        rowActions={(entry) => {
          const branchTitle = labelOf(entry);
          return (
            <span className="pj-row-actions">
              {pluginActions(entry).map((item) => (
                <ActionButton
                  key={item.key}
                  size="sm"
                  variant="ghost"
                  icon={item.icon}
                  compactLabel="compact"
                  title={t("projects.v2.itemWithPath", { title: item.title, path: entry.path })}
                  onClick={item.run}
                >
                  {item.title}
                </ActionButton>
              ))}
              {!entry.is_main && !entry.locked ? (
                <ActionButton
                  size="sm"
                  variant="ghost"
                  icon="trash"
                  compactLabel="compact"
                  title={t("projects.v2.removeWorktreeTip", { name: branchTitle })}
                  disabled={busy}
                  onClick={() => setTreeChange({ mode: "archive", targetTree: entry })}
                >
                  {t("projects.common.remove")}
                </ActionButton>
              ) : null}
            </span>
          );
        }}
      />

      <Disclosure title={t("projects.v2.newManagedWtDisclosure")}>
        <div className="pj-row">
          <TextField
            className="pj-fill"
            aria-label={t("projects.v2.wtSlugAria")}
            placeholder={t("projects.v2.wtSlugInputPlaceholder")}
            value={treeSlug}
            onChange={(event) => setTreeSlug(event.currentTarget.value)}
          />
          <TextField
            aria-label={t("projects.v2.branchNameAria")}
            placeholder={createBranch ? t("projects.v2.newBranchOptionalPlaceholder") : t("projects.v2.existingBranchPlaceholder")}
            value={treeBranch}
            onChange={(event) => setTreeBranch(event.currentTarget.value)}
          />
          <TextField
            aria-label={t("projects.v2.baseRefAria")}
            placeholder="HEAD"
            value={treeBaseRef}
            onChange={(event) => setTreeBaseRef(event.currentTarget.value)}
          />
          <Checkbox label={t("projects.git.wtCreateBranchLabel")} checked={createBranch} onChange={setCreateBranch} />
          <ActionButton
            size="sm"
            variant="primary"
            disabled={busy || !treeSlug.trim() || (!createBranch && !treeBranch.trim() && !treeBaseRef.trim())}
            disabledReason={
              !treeSlug.trim()
                ? t("projects.v2.needWtSlugReason")
                : !createBranch && !treeBranch.trim() && !treeBaseRef.trim()
                  ? t("projects.v2.needExistingBranchReason")
                  : busy
                    ? t("projects.v2.otherProjectOpBusy")
                    : undefined
            }
            onClick={() => setTreeChange({ mode: "create" })}
          >
            {t("projects.actions.createBtn")}
          </ActionButton>
        </div>
      </Disclosure>

      <ConfirmDialog
        open={Boolean(treeChange)}
        danger={treeChange?.mode === "archive"}
        title={treeChange?.mode === "archive" ? t("projects.v2.removeManagedWtTitle") : t("projects.git.newManagedWtPanel")}
        items={[treeChange?.mode === "archive" ? treeChange.targetTree?.path ?? "" : treeSlug]}
        consequence={
          treeChange?.mode === "archive"
            ? t("projects.v2.removeManagedWtConsequence")
            : t("projects.v2.createManagedWtConsequence")
        }
        confirmLabel={t("projects.common.confirm")}
        onCancel={() => setTreeChange(undefined)}
        onConfirm={() => {
          const currentChange = treeChange;
          setTreeChange(undefined);
          if (!currentChange) return;
          void perform(async () => {
            if (currentChange.mode === "archive" && currentChange.targetTree) {
              await onRemoveTree(currentChange.targetTree);
              return;
            }
            const slug = treeSlug.trim();
            await onCreateTree({
              slug,
              branch: createBranch ? (treeBranch.trim() || slug) : (treeBranch.trim() || treeBaseRef.trim()),
              base_ref: createBranch ? (treeBaseRef.trim() || "HEAD") : "",
              create_branch: createBranch,
            });
            setTreeSlug("");
            setTreeBranch("");
            setTreeBaseRef("HEAD");
            setCreateBranch(true);
          });
        }}
      />
    </div>
  );
}
