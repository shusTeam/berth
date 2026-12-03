import { useEffect, useRef, useState } from "react";
import { berthApi, classifyError, closeToolWindow, currentToolSession, onDesktopEvent, type StructuredUIError } from "../api/client";
import type { UpdaterSnapshot } from "../api/types";
import { useI18n } from "../i18n";
import { MarkdownView } from "../ui/MarkdownView";
import { MorphIcon } from "../ui/MorphIcon";
import {
  ActionButton,
  CompactWindowBar,
  FeedbackBanner,
  MacSpinner,
  StatusBadge,
  TagPill,
} from "../ui/primitives";

function formatVersion(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`;
}

function formatBytes(bytes?: number): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = n;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatRate(bps?: number): string {
  const n = Number(bps ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "";
  return `${formatBytes(n)}/s`;
}

function formatIsoTime(raw?: string, locale?: string): string {
  if (!raw) return "";
  const ts = Date.parse(raw);
  if (Number.isNaN(ts)) return raw;
  try {
    return new Intl.DateTimeFormat(locale === "en-US" ? "en-US" : "zh-CN", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString();
  }
}

export function UpdaterWindowApp({ initialSnapshot }: { initialSnapshot?: UpdaterSnapshot }) {
  const { locale, t } = useI18n();
  const [snap, setSnap] = useState<UpdaterSnapshot | null>(initialSnapshot ?? null);
  const [actionError, setActionError] = useState<StructuredUIError | null>(null);
  const [busy, setBusy] = useState(false);
  const lastSizeRef = useRef<string>("");

  useEffect(() => {
    if (initialSnapshot) {
      setSnap(initialSnapshot);
    }
  }, [initialSnapshot]);

  useEffect(() => {
    let active = true;
    const off = onDesktopEvent<UpdaterSnapshot>("updater:state", (next) => {
      if (!active || !next) return;
      setSnap(next);
      if (next.state !== "error") {
        setActionError(null);
      }
    });
    if (!initialSnapshot && typeof berthApi.getUpdaterSnapshot === "function") {
      void berthApi
        .getUpdaterSnapshot()
        .then((res) => {
          if (active && res) setSnap(res);
        })
        .catch((err) => {
          if (active) setActionError(classifyError(err as Error));
        });
    }
    return () => {
      active = false;
      off();
    };
  }, [initialSnapshot]);

  useEffect(() => {
    if (!snap || typeof berthApi.resizeUpdaterWindow !== "function") return;
    let w = 365;
    let h = 205;
    if (
      snap.state === "available" ||
      snap.state === "downloading" ||
      snap.state === "verifying" ||
      snap.state === "installing" ||
      snap.state === "ready"
    ) {
      w = 521;
      h = 541;
    } else if (snap.state === "error" || !snap.preflight.can_update) {
      w = 421;
      h = 265;
    } else if (snap.state === "up-to-date" && snap.prefs.skipped_version) {
      w = 405;
      h = 245;
    }
    const key = `${w}x${h}`;
    if (lastSizeRef.current === key) return;
    lastSizeRef.current = key;
    void berthApi.resizeUpdaterWindow(w, h).catch(() => undefined);
  }, [snap]);

  const closeWindow = () => {
    const session = currentToolSession() || "updater";
    void closeToolWindow(session).catch(() => {
      if (typeof window !== "undefined") window.close();
    });
  };

  const openReleasePage = () => {
    const url = snap?.release?.release_url || `https://github.com/${snap?.repository || "shusTeam/berth"}/releases`;
    void berthApi.openExternalURL(url).catch((err) => setActionError(classifyError(err as Error)));
  };

  const handleCheckAgain = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const next = await berthApi.checkAppUpdate(false);
      setSnap(next);
    } catch (err) {
      setActionError(classifyError(err as Error));
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async () => {
    if (!snap?.release?.version) return;
    setBusy(true);
    setActionError(null);
    try {
      await berthApi.downloadAppUpdate(snap.release.version, true);
    } catch (err) {
      setActionError(classifyError(err as Error));
    } finally {
      setBusy(false);
    }
  };

  const handleCancelDownload = async () => {
    setBusy(true);
    try {
      await berthApi.cancelAppUpdateDownload();
    } catch (err) {
      setActionError(classifyError(err as Error));
    } finally {
      setBusy(false);
    }
  };

  const handleSkip = async () => {
    if (!snap?.release?.version) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await berthApi.skipAppUpdateVersion(snap.release.version);
      setSnap(next);
      closeWindow();
    } catch (err) {
      setActionError(classifyError(err as Error));
    } finally {
      setBusy(false);
    }
  };

  const handleClearSkipped = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await berthApi.clearSkippedUpdateVersion();
      const next = await berthApi.checkAppUpdate(false);
      setSnap(next);
    } catch (err) {
      setActionError(classifyError(err as Error));
    } finally {
      setBusy(false);
    }
  };

  const handleRestart = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await berthApi.restartToApplyUpdate(true);
    } catch (err) {
      setActionError(classifyError(err as Error));
    } finally {
      setBusy(false);
    }
  };

  const state = snap?.state ?? "checking";
  const channelText =
    snap?.effective_channel === "rc" ? t("updater.badge.rc") : t("updater.badge.stable");
  const currentVerText = formatVersion(snap?.current_version || "0.1.0-dev");
  const targetVerText = formatVersion(snap?.release?.version);
  const lastCheckedText = snap?.prefs.last_checked_at
    ? t("updater.lastChecked", { time: formatIsoTime(snap.prefs.last_checked_at, locale) })
    : t("updater.lastCheckedNever");

  const stageLabelMap: Record<string, string> = {
    check: t("updater.stage.check"),
    download: t("updater.stage.download"),
    verify: t("updater.stage.verify"),
    install: t("updater.stage.install"),
    restart: t("updater.stage.restart"),
  };

  const canUpdate = snap ? snap.preflight.can_update : true;
  const pct = Math.max(0, Math.min(100, Math.round(snap?.progress?.percent ?? 0)));
  const writtenText = formatBytes(snap?.progress?.written);
  const totalBytes = snap?.progress?.total || snap?.release?.size || 0;
  const totalText = totalBytes > 0 ? formatBytes(totalBytes) : "—";
  const rateText = formatRate(snap?.progress?.rate);

  const isExpandedState =
    state === "available" ||
    state === "downloading" ||
    state === "verifying" ||
    state === "installing" ||
    state === "ready";

  const errorToShow: StructuredUIError | null =
    actionError ??
    (state === "error" && snap?.error
      ? {
          kind: "business",
          message: snap.error,
          detail: snap.error_stage
            ? t("updater.errorStage", { stage: stageLabelMap[snap.error_stage] ?? snap.error_stage })
            : undefined,
        }
      : null);

  return (
    <main className="updater-shell">
      <CompactWindowBar title={t("updater.window.title")} />
      <div className="updater-body">
        <FeedbackBanner error={errorToShow} onDismiss={() => setActionError(null)} />

        {snap && !snap.preflight.can_update ? (
          <section className="updater-notice" data-tone="warn">
            <div className="updater-notice-head">
              <span>{t("updater.preflight.blockedTitle")}</span>
              <ActionButton size="sm" icon="external" onClick={openReleasePage}>
                {t("updater.action.openRelease")}
              </ActionButton>
            </div>
            <p className="updater-notice-copy">
              {snap.preflight.message || t("updater.preflight.blockedFallback")}
            </p>
          </section>
        ) : null}

        {state === "checking" || state === "idle" ? (
          <section className="updater-hero">
            <div className="updater-brand-badge">
              <MacSpinner className="btn-spinner" />
            </div>
            <div className="updater-hero-copy">
              <span className="updater-hero-eyebrow">{t("updater.hero.eyebrow")}</span>
              <h1 className="updater-hero-title">{t("updater.state.checking")}</h1>
              <p className="updater-hero-subtitle">
                {t("updater.state.checkingHint", { channel: channelText })}
              </p>
              <div className="updater-badges">
                <TagPill tone="muted" label={currentVerText} />
                <TagPill tone={snap?.effective_channel === "rc" ? "indigo" : "muted"} label={channelText} />
              </div>
            </div>
          </section>
        ) : null}

        {state === "up-to-date" ? (
          <>
            <section className="updater-hero">
              <div className="updater-brand-badge">
                <MorphIcon name="check" />
              </div>
              <div className="updater-hero-copy">
                <span className="updater-hero-eyebrow">{t("updater.hero.eyebrow")}</span>
                <h1 className="updater-hero-title">{t("updater.state.upToDateTitle")}</h1>
                <p className="updater-hero-subtitle">
                  {t("updater.state.upToDateBody", { version: currentVerText, channel: channelText })}
                </p>
                <div className="updater-badges">
                  <StatusBadge tone="ok" label={currentVerText} />
                  <TagPill tone={snap?.effective_channel === "rc" ? "indigo" : "muted"} label={channelText} />
                  <span className="collection-note">{lastCheckedText}</span>
                </div>
              </div>
            </section>
            {snap?.prefs.skipped_version ? (
              <section className="updater-notice">
                <div className="updater-notice-head">
                  <span>
                    {t("updater.skippedNotice", { version: formatVersion(snap.prefs.skipped_version) })}
                  </span>
                  <ActionButton size="sm" busy={busy} onClick={() => void handleClearSkipped()}>
                    {t("updater.action.restoreSkipped")}
                  </ActionButton>
                </div>
              </section>
            ) : null}
          </>
        ) : null}

        {state === "error" ? (
          <section className="updater-hero">
            <div className="updater-brand-badge">
              <MorphIcon name="berth-mark" />
            </div>
            <div className="updater-hero-copy">
              <span className="updater-hero-eyebrow">
                {snap?.error_stage
                  ? t("updater.errorStage", { stage: stageLabelMap[snap.error_stage] ?? snap.error_stage })
                  : t("updater.hero.eyebrow")}
              </span>
              <h1 className="updater-hero-title">{t("updater.state.errorTitle")}</h1>
              <div className="updater-badges">
                <TagPill tone="muted" label={currentVerText} />
                <span className="collection-note">{lastCheckedText}</span>
              </div>
            </div>
          </section>
        ) : null}

        {isExpandedState ? (
          <>
            <section className="updater-hero">
              <div className="updater-brand-badge">
                <MorphIcon name="berth-mark" />
              </div>
              <div className="updater-hero-copy">
                <span className="updater-hero-eyebrow">{t("updater.hero.eyebrow")}</span>
                <h1 className="updater-hero-title">
                  {state === "ready"
                    ? t("updater.state.readyTitle")
                    : t("updater.state.availableTitle", { version: targetVerText })}
                </h1>
                <p className="updater-hero-subtitle">
                  {state === "ready"
                    ? t("updater.state.readyBody", { version: targetVerText })
                    : t("updater.state.availableSubtitle", {
                        source: snap?.release?.source || snap?.repository || "GitHub Release",
                        size: totalText,
                      })}
                </p>
                <div className="updater-badges">
                  <span className="updater-version-arrow tabular-nums">
                    {currentVerText} → {targetVerText || "—"}
                  </span>
                  <TagPill
                    tone={snap?.release?.channel === "rc" || snap?.effective_channel === "rc" ? "indigo" : "teal"}
                    label={channelText}
                  />
                  {snap?.has_public_key || snap?.release?.verified ? (
                    <StatusBadge
                      tone="ok"
                      label={snap?.has_public_key ? t("updater.badge.signed") : t("updater.badge.digest")}
                    />
                  ) : null}
                </div>
              </div>
            </section>

            {state === "downloading" || state === "verifying" || state === "installing" ? (
              <section className="updater-progress-card">
                <div className="updater-progress-head">
                  <strong>
                    {state === "downloading"
                      ? t("updater.state.downloading")
                      : state === "verifying"
                        ? t("updater.state.verifying")
                        : t("updater.state.installing")}
                  </strong>
                  <span className="tabular-nums">{state === "downloading" ? `${pct}%` : ""}</span>
                </div>
                <div
                  className="updater-progress-track"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={state === "downloading" ? pct : undefined}
                >
                  <div
                    className="updater-progress-fill"
                    data-indeterminate={state !== "downloading" || pct === 0 ? "true" : undefined}
                    style={state === "downloading" && pct > 0 ? { width: `${pct}%` } : undefined}
                  />
                </div>
                <div className="updater-progress-meta tabular-nums">
                  <span>
                    {state === "downloading"
                      ? `${writtenText} / ${totalText}`
                      : state === "verifying"
                        ? t("updater.state.verifyingHint")
                        : t("updater.state.installingHint")}
                  </span>
                  <span>{state === "downloading" ? rateText : ""}</span>
                </div>
              </section>
            ) : null}

            {state === "ready" && (snap?.managed_services_count ?? 0) > 0 ? (
              <section className="updater-notice" data-tone="ok">
                <p className="updater-notice-copy">
                  {t("updater.servicesNotice", { count: snap?.managed_services_count ?? 0 })}
                </p>
              </section>
            ) : null}

            <section className="updater-notes-card">
              <div className="updater-notes-head">
                <span>{t("updater.releaseNotes")}</span>
                {snap?.release?.published_at ? (
                  <span className="collection-note tabular-nums">
                    {t("updater.publishedAt", { time: formatIsoTime(snap.release.published_at, locale) })}
                  </span>
                ) : null}
              </div>
              <div className="updater-notes-scroll">
                {snap?.release?.notes?.trim() ? (
                  <MarkdownView content={snap.release.notes} repo={snap.repository} />
                ) : (
                  <p className="collection-note">{t("updater.releaseNotesEmpty")}</p>
                )}
              </div>
            </section>
          </>
        ) : null}
      </div>

      <footer className="updater-footer">
        <div className="updater-footer-group">
          {state === "available" && snap?.release?.version ? (
            <ActionButton size="sm" variant="ghost" busy={busy} onClick={() => void handleSkip()}>
              {t("updater.action.skip")}
            </ActionButton>
          ) : (
            <ActionButton size="sm" variant="ghost" icon="external" onClick={openReleasePage}>
              {t("updater.action.openRelease")}
            </ActionButton>
          )}
        </div>

        <div className="updater-footer-group">
          {state === "available" ? (
            <>
              <ActionButton size="sm" onClick={closeWindow}>
                {t("updater.action.later")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busy}
                disabled={!canUpdate}
                disabledReason={!canUpdate ? t("updater.preflight.disabledReason") : undefined}
                onClick={() => void handleDownload()}
              >
                {t("updater.action.downloadVerify")}
              </ActionButton>
            </>
          ) : state === "downloading" ? (
            <ActionButton size="sm" variant="danger" busy={busy} onClick={() => void handleCancelDownload()}>
              {t("updater.action.cancel")}
            </ActionButton>
          ) : state === "verifying" || state === "installing" ? (
            <ActionButton size="sm" busy disabled>
              {t("updater.action.downloading")}
            </ActionButton>
          ) : state === "ready" ? (
            <>
              <ActionButton size="sm" onClick={closeWindow}>
                {t("updater.action.later")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busy}
                disabled={!canUpdate}
                disabledReason={!canUpdate ? t("updater.preflight.disabledReason") : undefined}
                onClick={() => void handleRestart()}
              >
                {t("updater.action.restart")}
              </ActionButton>
            </>
          ) : state === "error" ? (
            <>
              <ActionButton size="sm" onClick={closeWindow}>
                {t("updater.action.close")}
              </ActionButton>
              <ActionButton size="sm" variant="primary" busy={busy} onClick={() => void handleCheckAgain()}>
                {t("updater.action.retry")}
              </ActionButton>
            </>
          ) : (
            <>
              <ActionButton
                size="sm"
                icon="refresh"
                busy={busy || state === "checking"}
                onClick={() => void handleCheckAgain()}
              >
                {t("updater.action.checkAgain")}
              </ActionButton>
              <ActionButton size="sm" variant="primary" onClick={closeWindow}>
                {t("updater.action.close")}
              </ActionButton>
            </>
          )}
        </div>
      </footer>
    </main>
  );
}
