import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { type StructuredUIError, type UIErrorKind } from "../../api/client";
import { usePresence } from "./usePresence";
import { ActionButton, IconButton } from "../buttons";

const TONE_BY_KIND: Record<UIErrorKind, "danger" | "warn" | "info" | "ok"> = {
  network: "danger",
  parse: "danger",
  business: "danger",
  blocked: "warn",
  info: "info",
  success: "ok",
};

export function FeedbackBanner({
  error,
  onDismiss,
  dismissLabel,
}: {
  error: StructuredUIError | null;
  onDismiss?: () => void;
  dismissLabel?: string;
}) {
  const { t } = useI18n();
  const [lastError, setLastError] = useState<StructuredUIError | null>(error);
  useEffect(() => {
    if (error) setLastError(error);
  }, [error]);
  const { mounted, stage } = usePresence(Boolean(error));
  const shown = error ?? lastError;
  if (!mounted || !shown) return null;
  const tone = TONE_BY_KIND[shown.kind];
  return (
    <div
      className="ui-feedback"
      data-kind={shown.kind}
      data-tone={tone}
      data-stage={stage}
      role={shown.kind === "info" || shown.kind === "success" ? "status" : "alert"}
    >
      <span className="ui-feedback-strip" aria-hidden="true" />
      <span className="ui-feedback-message" title={shown.detail}>{shown.message}</span>
      {onDismiss ? (
        dismissLabel ? <ActionButton size="sm" onClick={onDismiss}>{dismissLabel}</ActionButton>
          : <IconButton icon="close" label={shown.kind === "info" || shown.kind === "success" ? t("common.banner.dismissInfo") : t("common.banner.dismissError")} onClick={onDismiss} />
      ) : null}
    </div>
  );
}
