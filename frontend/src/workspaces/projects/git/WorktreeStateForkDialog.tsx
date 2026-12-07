import { useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { WorktreeInfo } from "../../../api/types";
import type { projects_StateForkResult, projects_StateForkSpec } from "../../../api/types.gen";
import { useI18n } from "../../../i18n";
import { useFeedback } from "../../../state/feedback";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { SegmentedPicker, TextField } from "../../../ui/form";
import { FeedbackBanner, OverlayDialog } from "../../../ui/overlays";
import { CopyPill, PathChip, TagPill } from "../../../ui/readouts";
import { resolveWorktreePreviewPort } from "./worktreeCarbonModel";

type ForkKind = "files" | "postgres_template";

function forkKindLabel(kind: string, t: ReturnType<typeof useI18n>["t"]): string {
  if (kind === "files") return t("projects.v2.carbon.stateForkKindFile");
  if (kind === "postgres_template") return t("projects.v2.carbon.stateForkKindPg");
  return t("projects.v2.carbon.strategyUnknown");
}

function forkStrategyLabel(strategy: string, t: ReturnType<typeof useI18n>["t"]): string {
  switch (strategy) {
    case "refs_clone":
      return t("projects.v2.carbon.strategyRefsClone");
    case "apfs_clone":
      return t("projects.v2.carbon.strategyApfsClone");
    case "copy_fallback":
      return t("projects.v2.carbon.strategyCopyFallback");
    case "postgres_template":
      return t("projects.v2.carbon.stateForkKindPg");
    default:
      return t("projects.v2.carbon.strategyUnknown");
  }
}

export function WorktreeStateForkDialog({
  open,
  worktree,
  onClose,
  onChanged,
}: {
  open: boolean;
  worktree: WorktreeInfo | null;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const { t } = useI18n();
  const feedbackStore = useFeedback();
  const [kind, setKind] = useState<ForkKind>("files");
  const [sourcePath, setSourcePath] = useState("");
  const [destRelPath, setDestRelPath] = useState("");
  const [baseDb, setBaseDb] = useState("");
  const [targetDb, setTargetDb] = useState("");
  const [envVarName, setEnvVarName] = useState("");
  const [pgUrl, setPgUrl] = useState("");
  const [specs, setSpecs] = useState<projects_StateForkSpec[]>([]);
  const [applied, setApplied] = useState<projects_StateForkResult | null>(null);
  const [appliedPgUrl, setAppliedPgUrl] = useState("");
  const [applyBusy, setApplyBusy] = useState(false);
  const [destroyBusy, setDestroyBusy] = useState(false);
  const [error, setError] = useState<StructuredUIError | null>(null);

  useEffect(() => {
    if (!open) return;
    setSpecs([]);
    setApplied(null);
    setAppliedPgUrl("");
    setError(null);
    setSourcePath("");
    setDestRelPath("");
    setBaseDb("");
    setTargetDb("");
    setEnvVarName("");
  }, [open, worktree?.path]);

  const canAddSpec =
    kind === "files"
      ? Boolean(sourcePath.trim() && destRelPath.trim())
      : Boolean(baseDb.trim() && targetDb.trim() && envVarName.trim());

  const addSpec = () => {
    if (!canAddSpec) return;
    const trimmedEnv = envVarName.trim();
    const entry: projects_StateForkSpec =
      kind === "files"
        ? {
            kind,
            source_path: sourcePath.trim(),
            dest_rel_path: destRelPath.trim(),
            ...(trimmedEnv ? { env_var_name: trimmedEnv } : {}),
          }
        : {
            kind,
            base_db: baseDb.trim(),
            target_db: targetDb.trim(),
            env_var_name: trimmedEnv,
          };
    setSpecs((prev) => [...prev, entry]);
    if (kind === "files") {
      setSourcePath("");
      setDestRelPath("");
      setEnvVarName("");
    } else {
      setBaseDb("");
      setTargetDb("");
      setEnvVarName("");
    }
  };

  const applyForks = async () => {
    if (!worktree || specs.length === 0) return;
    setApplyBusy(true);
    setError(null);
    try {
      const trimmedPg = pgUrl.trim();
      const next = await berthApi.applyWorktreeStateForks(
        {
          worktree_dir: worktree.path,
          specs,
          slot: worktree.slot,
          port: resolveWorktreePreviewPort(worktree),
          compose_project_name: worktree.slug || "berth-wt",
          ...(trimmedPg ? { postgres_url: trimmedPg } : {}),
        },
        { confirmed: true },
      );
      setApplied(next);
      setAppliedPgUrl(trimmedPg);
      await onChanged();
      feedbackStore.showToast(
        t("projects.v2.carbon.stateForkAppliedToast", { count: (next.forks ?? []).length }),
      );
    } catch (cause) {
      setError(classifyError(cause as Error));
    } finally {
      setApplyBusy(false);
    }
  };

  const destroyForks = async () => {
    if (!applied?.operation_id) return;
    setDestroyBusy(true);
    setError(null);
    try {
      await berthApi.destroyWorktreeStateForks(applied.operation_id, appliedPgUrl || pgUrl.trim(), { confirmed: true });
      setApplied(null);
      setAppliedPgUrl("");
      await onChanged();
      feedbackStore.showToast(t("projects.v2.carbon.stateForkDestroyedToast"));
    } catch (cause) {
      setError(classifyError(cause as Error));
    } finally {
      setDestroyBusy(false);
    }
  };

  const busy = applyBusy || destroyBusy;
  const hasPg =
    specs.some((s) => s.kind === "postgres_template") ||
    (applied?.forks ?? []).some((f) => f.kind === "postgres_template") ||
    kind === "postgres_template";

  return (
    <OverlayDialog
      open={open && Boolean(worktree)}
      width="lg"
      label={t("projects.v2.carbon.stateForkTitle")}
      title={t("projects.v2.carbon.stateForkTitle")}
      onCancel={() => {
        if (!busy) onClose();
      }}
      footerStart={
        applied?.operation_id ? (
          <ActionButton
            size="sm"
            variant="danger"
            icon="trash"
            busy={destroyBusy}
            disabled={busy}
            onClick={() => void destroyForks()}
          >
            {t("projects.v2.carbon.stateForkDestroyBtn")}
          </ActionButton>
        ) : undefined
      }
      footer={
        <>
          <ActionButton size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.v2.dialog.close")}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="primary"
            icon="layers"
            busy={applyBusy}
            disabled={busy || specs.length === 0}
            disabledReason={specs.length === 0 ? t("projects.v2.carbon.stateForkNeedSpecReason") : undefined}
            onClick={() => void applyForks()}
          >
            {t("projects.v2.carbon.stateForkApplyBtn")}
          </ActionButton>
        </>
      }
    >
      <div className="pj-carbon-dialog-stack">
        {worktree ? (
          <div className="pj-carbon-meta-bar">
            <span>
              {t("projects.v2.carbon.stateForkWorktreeLabel")}: <strong>{worktree.slug || worktree.branch}</strong>
            </span>
            <PathChip path={worktree.path} maxChars={45} />
          </div>
        ) : null}

        <FeedbackBanner error={error} onDismiss={() => setError(null)} />

        <SegmentedPicker<ForkKind>
          size="sm"
          ariaLabel={t("projects.v2.carbon.stateForkTitle")}
          value={kind}
          onChange={setKind}
          options={[
            { value: "files", label: t("projects.v2.carbon.stateForkKindFile") },
            { value: "postgres_template", label: t("projects.v2.carbon.stateForkKindPg") },
          ]}
        />

        <div className="pj-carbon-fork-inputs">
          {kind === "files" ? (
            <>
              <TextField
                aria-label={t("projects.v2.carbon.stateForkSourcePlaceholder")}
                placeholder={t("projects.v2.carbon.stateForkSourcePlaceholder")}
                value={sourcePath}
                onChange={(e) => setSourcePath(e.target.value)}
              />
              <TextField
                aria-label={t("projects.v2.carbon.stateForkDestPlaceholder")}
                placeholder={t("projects.v2.carbon.stateForkDestPlaceholder")}
                value={destRelPath}
                onChange={(e) => setDestRelPath(e.target.value)}
              />
            </>
          ) : (
            <>
              <TextField
                aria-label={t("projects.v2.carbon.stateForkBaseDbPlaceholder")}
                placeholder={t("projects.v2.carbon.stateForkBaseDbPlaceholder")}
                value={baseDb}
                onChange={(e) => setBaseDb(e.target.value)}
              />
              <TextField
                aria-label={t("projects.v2.carbon.stateForkTargetDbPlaceholder")}
                placeholder={t("projects.v2.carbon.stateForkTargetDbPlaceholder")}
                value={targetDb}
                onChange={(e) => setTargetDb(e.target.value)}
              />
              <TextField
                aria-label={t("projects.v2.carbon.stateForkEnvVarPlaceholder")}
                placeholder={t("projects.v2.carbon.stateForkEnvVarPlaceholder")}
                value={envVarName}
                onChange={(e) => setEnvVarName(e.target.value)}
              />
            </>
          )}
          <ActionButton size="sm" variant="secondary" icon="plus" disabled={!canAddSpec || busy} onClick={addSpec}>
            {t("projects.v2.carbon.stateForkAddSpecBtn")}
          </ActionButton>
        </div>

        {hasPg ? (
          <TextField
            aria-label={t("projects.v2.carbon.stateForkPgUrlPlaceholder")}
            placeholder={t("projects.v2.carbon.stateForkPgUrlPlaceholder")}
            disabled={busy || Boolean(applied && appliedPgUrl)}
            value={pgUrl}
            onChange={(e) => setPgUrl(e.target.value)}
          />
        ) : null}

        {specs.length > 0 ? (
          <div className="pj-carbon-box-list">
            {specs.map((spec, idx) => (
              <div key={`${spec.kind}:${idx}`} className="pj-carbon-box-row">
                <TagPill tone="accent" label={forkKindLabel(spec.kind, t)} />
                <span className="pj-carbon-spec-summary">
                  {spec.kind === "files"
                    ? `${spec.source_path} → ${spec.dest_rel_path}`
                    : `${spec.base_db} → ${spec.target_db}`}
                </span>
                <IconButton
                  icon="close"
                  label={t("projects.common.delete")}
                  disabled={busy}
                  onClick={() => setSpecs((prev) => prev.filter((_, i) => i !== idx))}
                />
              </div>
            ))}
          </div>
        ) : null}

        {applied ? (
          <div className="pj-carbon-box-list">
            <div className="pj-carbon-box-row">
              <span>{t("projects.v2.carbon.stateForkOpLabel")}</span>
              <CopyPill value={applied.operation_id} label={applied.operation_id.slice(0, 14)} />
            </div>
            {(applied.forks ?? []).map((item, idx) => (
              <div key={`${item.destination}:${idx}`} className="pj-carbon-box-row">
                <TagPill tone="ok" label={forkStrategyLabel(item.strategy, t)} />
                <PathChip path={item.destination} maxChars={55} />
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </OverlayDialog>
  );
}
