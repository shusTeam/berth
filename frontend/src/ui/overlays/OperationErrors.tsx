import { type StructuredUIError } from "../../api/client";
import { FeedbackBanner } from "./FeedbackBanner";

export function OperationErrors({
  states,
  keys,
  onDismiss,
}: {
  states: Record<string, { pending: boolean; error?: StructuredUIError }>;
  keys?: string[];
  onDismiss: (key: string) => void;
}) {
  return (
    <>
      {(keys ?? Object.keys(states)).map((key) => {
        const state = states[key];
        return state && !state.pending && state.error ? (
          <FeedbackBanner key={key} error={state.error} onDismiss={() => onDismiss(key)} />
        ) : null;
      })}
    </>
  );
}
