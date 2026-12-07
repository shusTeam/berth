import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { projects_ReapCandidate, projects_ReapPlanResult } from "../../../api/types.gen";
import { useI18n } from "../../../i18n";
import { useFeedback } from "../../../state/feedback";
import { ActionButton } from "../../../ui/buttons";
import { Checkbox } from "../../../ui/form";
import { EmptyState, FeedbackBanner, InlineActivity, OverlayDialog, SkeletonRows } from "../../../ui/overlays";
import { CopyPill, PathChip, StatusBadge, TagPill } from "../../../ui/readouts";

export function WorktreeReaperDialog({
  open,
  targetKey,
  onClose,
  onReaped,
}: {
  open: boolean;
  targetKey: string;
  onClose: () => void;
  onReaped: () => Promise<void>;
}) {
  const { t } = useI18n();
  const feedbackStore = useFeedback();
  const [loading, setLoading] = useState(false);
  const [planBusy, setPlanBusy] = useState(false);
  const [execBusy, setExecBusy] = useState(false);
  const [candidates, setCandidates] = useState<projects_ReapCandidate[]>([]);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [plan, setPlan] = useState<projects_ReapPlanResult | null>(null);
  const [error, setError] = useState<StructuredUIError | null>(null);

  const loadCandidates = useCallback(async () => {
    if (!targetKey) return;
    setLoading(true);
    setError(null);
    setPlan(null);
    try {
      const next = await berthApi.inspectWorktreeReap(targetKey, {});
      setCandidates(next);
      setSelectedPaths(new Set(next.filter((c) => c.eligible).map((c) => c.worktree.path)));
    } catch (cause) {
      setError(classifyError(cause as Error));
    } finally {
      setLoading(false);
    }
  }, [targetKey]);

  useEffect(() => {
    if (!open) return;
    void loadCandidates();
  }, [open, loadCandidates]);

  const eligibleCount = useMemo(() => candidates.filter((c) => c.eligible).length, [candidates]);
  const blockedCount = candidates.length - eligibleCount;
  const chosenPaths = useMemo(
    () => candidates.filter((c) => c.eligible && selectedPaths.has(c.worktree.path)).map((c) => c.worktree.path),
    [candidates, selectedPaths],
  );

  const togglePath = (path: string, checked: boolean) => {
    setPlan(null);
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (checked) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  const generatePlan = async () => {
    if (chosenPaths.length === 0) return;
    setPlanBusy(true);
    setError(null);
    try {
      const nextPlan = await berthApi.planWorktreeReap(targetKey, { worktree_paths: chosenPaths });
      setPlan(nextPlan);
    } catch (cause) {
      setError(classifyError(cause as Error));
    } finally {
      setPlanBusy(false);
    }
  };

  const executeReap = async () => {
    if (!plan?.plan_digest) return;
    setExecBusy(true);
    setError(null);
    try {
      const res = await berthApi.executeWorktreeReap(targetKey, plan.plan_digest, {
        confirmed: true,
        plan_id: plan.plan_id,
        plan_digest: plan.plan_digest,
      });
      await onReaped();
      feedbackStore.showToast(t("projects.v2.carbon.reaperToastDone", { count: (res.reaped ?? []).length }));
      onClose();
    } catch (cause) {
      setError(classifyError(cause as Error));
    } finally {
      setExecBusy(false);
    }
  };

  const busy = loading || planBusy || execBusy;

  return (
    <OverlayDialog
      open={open}
      width="lg"
      label={t("projects.v2.carbon.reaperTitle")}
      title={t("projects.v2.carbon.reaperTitle")}
      onCancel={() => {
        if (!planBusy && !execBusy) onClose();
      }}
      footerStart={
        <ActionButton
          size="sm"
          variant="secondary"
          icon="refresh"
          busy={planBusy}
          disabled={busy || chosenPaths.length === 0}
          disabledReason={chosenPaths.length === 0 ? t("projects.v2.carbon.reaperNeedOneReason") : undefined}
          onClick={() => void generatePlan()}
        >
          {t("projects.v2.carbon.reaperPlanBtn")}
        </ActionButton>
      }
      footer={
        <>
          <ActionButton size="sm" variant="ghost" disabled={planBusy || execBusy} onClick={onClose}>
            {t("common.cancel")}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="danger"
            icon="trash"
            busy={execBusy}
            disabled={busy || !plan?.plan_digest || chosenPaths.length === 0}
            disabledReason={
              chosenPaths.length === 0
                ? t("projects.v2.carbon.reaperNeedOneReason")
                : !plan?.plan_digest
                  ? t("projects.v2.carbon.reaperNeedPlanReason")
                  : undefined
            }
            onClick={() => void executeReap()}
          >
            {t("projects.v2.carbon.reaperExecBtn", { count: chosenPaths.length })}
          </ActionButton>
        </>
      }
    >
      <div className="pj-carbon-dialog-stack">
        <FeedbackBanner error={error} onDismiss={() => setError(null)} />

        {loading ? (
          <div className="pj-carbon-dialog-stack">
            <InlineActivity label={t("projects.v2.carbon.reaperLoading")} />
            <SkeletonRows rows={3} />
          </div>
        ) : candidates.length === 0 ? (
          <EmptyState summary={t("projects.v2.carbon.reaperEmpty")} />
        ) : (
          <>
            <div className="pj-carbon-meta-bar">
              <span>{t("projects.v2.carbon.reaperSummary", { eligible: eligibleCount, blocked: blockedCount })}</span>
              {plan?.plan_digest ? (
                <span className="pj-carbon-digest">
                  <span>{t("projects.v2.carbon.reaperPlanDigestLabel")}</span>
                  <CopyPill value={plan.plan_digest} label={plan.plan_digest.slice(0, 14)} />
                </span>
              ) : null}
            </div>
            <div className="pj-carbon-box-list">
              {candidates.map((candidate) => {
                const wt = candidate.worktree;
                const blockers = candidate.blockers ?? [];
                return (
                  <div
                    key={wt.path}
                    className="pj-carbon-box-row"
                    data-blocked={!candidate.eligible ? "true" : undefined}
                  >
                    <Checkbox
                      label={t("projects.v2.carbon.reaperSelectAria", { slug: wt.slug || wt.branch || wt.path })}
                      disabled={!candidate.eligible || busy}
                      checked={candidate.eligible && selectedPaths.has(wt.path)}
                      onChange={(checked) => togglePath(wt.path, checked)}
                    />
                    <div className="pj-carbon-box-main">
                      <div className="pj-carbon-box-head">
                        <strong>{wt.slug || wt.branch}</strong>
                        <TagPill tone="muted" label={wt.branch || "HEAD"} />
                        {candidate.eligible ? (
                          <StatusBadge tone="ok" label={t("projects.v2.carbon.reaperEligibleBadge")} />
                        ) : (
                          <StatusBadge tone="danger" label={t("projects.v2.carbon.reaperBlockedBadge")} />
                        )}
                      </div>
                      <PathChip path={wt.path} maxChars={55} />
                      {blockers.length > 0 ? (
                        <div className="pj-carbon-blockers">
                          {blockers.map((b, idx) => (
                            <span key={`${b.code}:${idx}`} className="pj-carbon-blocker-reason">
                              {b.reason}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </OverlayDialog>
  );
}
