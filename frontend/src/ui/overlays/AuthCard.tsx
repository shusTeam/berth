import type { ReactNode } from "react";
import type { StructuredUIError } from "../../api/client";
import { FeedbackBanner } from "./FeedbackBanner";
import { InlineActivity } from "./InlineActivity";

export function AuthCard({
  summary,
  state = "idle",
  detail,
  error,
  onDismissError,
  secondary,
  primary,
  className,
  children,
}: {
  summary: string;
  state?: "idle" | "pending" | "success" | "failed" | "expired" | "unavailable";
  detail?: string;
  error?: StructuredUIError | null;
  onDismissError?: () => void;
  secondary?: ReactNode;
  primary?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={["auth-card", className].filter(Boolean).join(" ")} data-state={state}>
      {state === "pending" ? <InlineActivity label={summary} detail={detail} /> : (
        <div className="auth-card-summary" role={state === "failed" || state === "expired" ? "alert" : "status"}>
          {summary}
        </div>
      )}
      {onDismissError ? <FeedbackBanner error={error ?? null} onDismiss={onDismissError} /> : null}
      {children}
      {secondary || primary ? <div className="auth-card-actions">{secondary}{primary}</div> : null}
    </div>
  );
}
