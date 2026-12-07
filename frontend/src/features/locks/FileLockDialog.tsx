import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { core_UnlockHolderOutcome, lockprobe_LockHolder, lockprobe_LockInspectResult } from "../../api/types.gen";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { ActionButton } from "../../ui/buttons";
import { Checkbox, TextField } from "../../ui/form";
import { EmptyState, FeedbackBanner, InlineActivity, OverlayDialog, SkeletonRows } from "../../ui/overlays";
import { AppIcon, CopyPill, PathChip, StatusBadge, TagPill } from "../../ui/readouts";

function tierLabel(tier: string, t: ReturnType<typeof useI18n>["t"]): string {
  switch (tier) {
    case "os_rm":
      return t("runtime.v2.locks.tierOsRm");
    case "os_proc":
      return t("runtime.v2.locks.tierOsProc");
    default:
      return t("runtime.v2.locks.tierFast");
  }
}

function isOsVerifiedHolder(holder: lockprobe_LockHolder): boolean {
  return holder.match_tier === "os_rm" || holder.match_tier === "os_proc";
}

function outcomeBadge(outcome: core_UnlockHolderOutcome, t: ReturnType<typeof useI18n>["t"]) {
  const tip = outcome.reason || undefined;
  if (outcome.status === "stopped") {
    return (
      <TagPill
        key={outcome.pid}
        tone="ok"
        label={`PID ${outcome.pid} · ${t("runtime.v2.locks.outcomeStopped")}`}
        title={tip}
      />
    );
  }
  if (outcome.status === "blocked_critical" || outcome.status === "blocked_sandbox") {
    return (
      <TagPill
        key={outcome.pid}
        tone="danger"
        label={`PID ${outcome.pid} · ${t("runtime.v2.locks.outcomeBlocked")}`}
        title={tip}
      />
    );
  }
  if (outcome.status === "unverified_holder" || outcome.status === "not_holder" || outcome.status === "identity_unverified") {
    return (
      <TagPill
        key={outcome.pid}
        tone="warn"
        label={`PID ${outcome.pid} · ${t("runtime.v2.locks.outcomeUnverified")}`}
        title={tip}
      />
    );
  }
  return (
    <TagPill
      key={outcome.pid}
      tone="warn"
      label={`PID ${outcome.pid} · ${t("runtime.v2.locks.outcomeFailed")}`}
      title={tip}
    />
  );
}

export function FileLockDialog({
  open,
  initialPath,
  onClose,
  onUnlocked,
}: {
  open: boolean;
  initialPath: string;
  onClose: () => void;
  onUnlocked?: () => void;
}) {
  const { t } = useI18n();
  const feedbackStore = useFeedback();
  const [targetPath, setTargetPath] = useState(initialPath);
  const [loading, setLoading] = useState(false);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [result, setResult] = useState<lockprobe_LockInspectResult | null>(null);
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [selectedPids, setSelectedPids] = useState<Set<number>>(() => new Set());
  const [outcomes, setOutcomes] = useState<core_UnlockHolderOutcome[]>([]);
  const probeSeq = useRef(0);

  const runProbe = useCallback(async (
    pathToProbe: string,
    includeOSProbe: boolean,
    timeoutMs = 1500,
    preserveOutcomes = false,
  ) => {
    const trimmed = pathToProbe.trim();
    if (!trimmed) return;
    const seq = ++probeSeq.current;
    setLoading(true);
    setResult(null);
    setSelectedPids(new Set());
    setError(null);
    if (!preserveOutcomes) {
      setOutcomes([]);
    }
    try {
      const next = await berthApi.inspectFileLocks(trimmed, includeOSProbe, timeoutMs);
      if (seq !== probeSeq.current) return;
      setResult(next);
      const selectable = (next.holders ?? [])
        .filter((h) => h.app_type !== "critical" && isOsVerifiedHolder(h) && Boolean(h.create_time && h.exe_path))
        .map((h) => h.pid);
      setSelectedPids(new Set(selectable));
    } catch (cause) {
      if (seq !== probeSeq.current) return;
      setError(classifyError(cause as Error));
    } finally {
      if (seq === probeSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setTargetPath(initialPath);
    setResult(null);
    setError(null);
    setOutcomes([]);
    setSelectedPids(new Set());
    if (initialPath.trim()) {
      void runProbe(initialPath, false, 1500);
    }
  }, [open, initialPath, runProbe]);

  const holders: lockprobe_LockHolder[] = useMemo(() => result?.holders ?? [], [result]);
  const unlockableSelectedHolders = useMemo(
    () =>
      holders.filter(
        (h) =>
          h.app_type !== "critical" &&
          isOsVerifiedHolder(h) &&
          Boolean(h.create_time && h.exe_path) &&
          selectedPids.has(h.pid),
      ),
    [holders, selectedPids],
  );

  const togglePid = (holder: lockprobe_LockHolder, nextChecked: boolean) => {
    if (holder.app_type === "critical" || !isOsVerifiedHolder(holder) || !holder.create_time || !holder.exe_path) return;
    setSelectedPids((prev) => {
      const next = new Set(prev);
      if (nextChecked) next.add(holder.pid);
      else next.delete(holder.pid);
      return next;
    });
  };

  const pickDirectory = async () => {
    try {
      const picked = await berthApi.pickDirectory(t("runtime.v2.locks.dialogTitle"), targetPath.trim());
      if (picked) {
        probeSeq.current += 1;
        setTargetPath(picked);
        setResult(null);
        setSelectedPids(new Set());
        setOutcomes([]);
        setError(null);
        void runProbe(picked, false, 1500);
      }
    } catch (cause) {
      setError(classifyError(cause as Error));
    }
  };

  const handleUnlock = async () => {
    const probedPath = result?.target_path?.trim() ?? "";
    if (!probedPath || unlockableSelectedHolders.length === 0) return;
    setUnlockBusy(true);
    setError(null);
    try {
      const identities = unlockableSelectedHolders.map((h) => ({
        pid: h.pid,
        create_time: h.create_time ?? 0,
        exe: h.exe_path,
      }));
      const res = await berthApi.unlockFileHolders(probedPath, identities, true);
      const list = res.outcomes ?? [];
      setOutcomes(list);
      const stoppedCount = list.filter((item) => item.status === "stopped").length;
      if (stoppedCount > 0) {
        feedbackStore.showToast(t("runtime.v2.locks.toastUnlocked", { count: stoppedCount }));
        onUnlocked?.();
      }
      await runProbe(probedPath, result?.tier !== "fast_cwd", 1500, true);
    } catch (cause) {
      setError(classifyError(cause as Error));
    } finally {
      setUnlockBusy(false);
    }
  };

  const trimmedPath = targetPath.trim();

  return (
    <OverlayDialog
      open={open}
      width="lg"
      label={t("runtime.v2.locks.dialogTitle")}
      title={t("runtime.v2.locks.dialogTitle")}
      onCancel={onClose}
      footerStart={
        trimmedPath ? (
          <ActionButton
            size="sm"
            variant="secondary"
            icon="search"
            disabled={loading || unlockBusy}
            onClick={() => void runProbe(trimmedPath, true, 1500)}
          >
            {t("runtime.v2.locks.osProbeBtn")}
          </ActionButton>
        ) : undefined
      }
      footer={
        <>
          <ActionButton size="sm" variant="ghost" onClick={onClose}>
            {t("common.v2.dialog.close")}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="danger"
            icon="unlock"
            busy={unlockBusy}
            disabled={loading || unlockBusy || !result?.target_path || unlockableSelectedHolders.length === 0}
            disabledReason={
              !trimmedPath
                ? t("runtime.v2.locks.needPathReason")
                : !result?.target_path || unlockableSelectedHolders.length === 0
                  ? t("runtime.v2.locks.selectOneReason")
                  : undefined
            }
            onClick={() => void handleUnlock()}
          >
            {t("runtime.v2.locks.unlockSelectedBtn", { count: unlockableSelectedHolders.length })}
          </ActionButton>
        </>
      }
    >
      <div className="flk-stack">
        <div className="flk-controls">
          <TextField
            aria-label={t("runtime.v2.locks.dialogTitle")}
            placeholder={t("runtime.v2.locks.pathPlaceholder")}
            value={targetPath}
            onChange={(event) => {
              probeSeq.current += 1;
              setTargetPath(event.target.value);
              setLoading(false);
              setResult(null);
              setSelectedPids(new Set());
              setOutcomes([]);
              setError(null);
            }}
          />
          <ActionButton size="sm" variant="ghost" icon="folder" disabled={loading || unlockBusy} onClick={() => void pickDirectory()}>
            {t("runtime.v2.locks.pickDirBtn")}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="primary"
            icon="lock"
            disabled={loading || unlockBusy || !trimmedPath}
            disabledReason={!trimmedPath ? t("runtime.v2.locks.needPathReason") : undefined}
            onClick={() => void runProbe(trimmedPath, false, 1500)}
          >
            {t("runtime.v2.locks.fastProbeBtn")}
          </ActionButton>
        </div>

        <FeedbackBanner error={error} onDismiss={() => setError(null)} />

        {outcomes.length > 0 ? (
          <div className="flk-outcomes">
            {outcomes.map((outcome) => outcomeBadge(outcome, t))}
          </div>
        ) : null}

        {loading ? (
          <div className="flk-stack">
            <InlineActivity label={t("runtime.v2.locks.loading")} />
            <SkeletonRows rows={3} />
          </div>
        ) : null}

        {!loading && result?.timed_out ? (
          <div className="flk-timeout-card">
            <div className="flk-timeout-copy">
              <strong>{t("runtime.v2.locks.timedOutTitle", { ms: result.elapsed_ms })}</strong>
              <span>{t("runtime.v2.locks.timedOutHint")}</span>
            </div>
            <ActionButton
              size="sm"
              variant="secondary"
              onClick={() => void runProbe(trimmedPath, true, 3000)}
            >
              {t("runtime.v2.locks.retryLongBtn")}
            </ActionButton>
          </div>
        ) : null}

        {!loading && result ? (
          <div className="flk-meta-row">
            <span className="tabular-nums">
              {t("runtime.v2.locks.summaryMeta", {
                count: holders.length,
                tier: tierLabel(result.tier, t),
                ms: result.elapsed_ms,
              })}
            </span>
            {result.target_path ? <PathChip path={result.target_path} maxChars={45} /> : null}
            {result.error ? <span>{result.error}</span> : null}
          </div>
        ) : null}

        {!loading && result && holders.length === 0 ? (
          <EmptyState
            icon="check"
            title={t("runtime.v2.locks.emptyTitle")}
            summary={result.tier === "fast_cwd" ? t("runtime.v2.locks.emptyFastDesc") : t("runtime.v2.locks.emptyOsDesc")}
            actionLabel={result.tier === "fast_cwd" && trimmedPath ? t("runtime.v2.locks.escalateOsBtn") : undefined}
            onAction={result.tier === "fast_cwd" && trimmedPath ? () => void runProbe(trimmedPath, true, 1500) : undefined}
          />
        ) : null}

        {!loading && holders.length > 0 ? (
          <div className="flk-list">
            {holders.map((holder) => {
              const critical = holder.app_type === "critical";
              const osVerified = isOsVerifiedHolder(holder);
              const hasIdentity = Boolean(holder.create_time && holder.exe_path);
              const pathText = holder.cwd || holder.exe_path;
              return (
                <div key={`${holder.pid}:${holder.match_tier}`} className="flk-row" data-critical={critical ? "true" : undefined}>
                  <Checkbox
                    label={t("runtime.v2.locks.selectHolderAria", { name: holder.name || "process", pid: holder.pid })}
                    disabled={critical || !osVerified || !hasIdentity || unlockBusy}
                    disabledReason={
                      critical
                        ? t("runtime.v2.locks.criticalBadge")
                        : !osVerified || !hasIdentity
                          ? t("runtime.v2.locks.fastTierNeedOsReason")
                          : undefined
                    }
                    checked={!critical && osVerified && hasIdentity && selectedPids.has(holder.pid)}
                    onChange={(checked) => togglePid(holder, checked)}
                  />
                  <AppIcon path={holder.exe_path} fallback="runtime" />
                  <div className="flk-row-main">
                    <div className="flk-row-head">
                      <strong>{holder.name || `PID ${holder.pid}`}</strong>
                      <CopyPill value={String(holder.pid)} label={`PID ${holder.pid}`} />
                      <TagPill tone="muted" label={tierLabel(holder.match_tier, t)} />
                      {holder.service_name ? <TagPill tone="accent" label={holder.service_name} /> : null}
                      {critical ? <StatusBadge tone="danger" label={t("runtime.v2.locks.criticalBadge")} /> : null}
                    </div>
                    {pathText ? (
                      <div className="flk-row-sub">
                        <PathChip path={pathText} maxChars={59} />
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </OverlayDialog>
  );
}
