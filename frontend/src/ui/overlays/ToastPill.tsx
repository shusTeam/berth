import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { usePresence } from "./usePresence";
import { type BadgeTone, StatusBadge } from "../readouts";

/** toast 只承载成功与中性提示；失败留在所在区块用 FeedbackBanner，不走 toast。 */
export type ToastTone = "ok" | "info";

export function ToastPill({ message, tone = "ok" }: { message: string | null; tone?: ToastTone }) {
  const { t } = useI18n();
  const [last, setLast] = useState<{ message: string; tone: ToastTone } | null>(message ? { message, tone } : null);
  useEffect(() => {
    if (message) setLast({ message, tone });
  }, [message, tone]);
  const { mounted, stage } = usePresence(Boolean(message));
  const shown = message ? { message, tone } : last;
  if (!mounted || !shown) return null;
  const badgeTone: BadgeTone = shown.tone === "ok" ? "ok" : "info";
  const badgeLabel = shown.tone === "ok" ? t("common.toast.ok") : t("common.toast.info");
  return (
    <div className="ui-toast-pill" data-tone={shown.tone} data-stage={stage} role="status" aria-live="polite">
      <StatusBadge tone={badgeTone} label={badgeLabel} />
      <span>{shown.message}</span>
    </div>
  );
}
