import { useCallback, useMemo, useRef, useState } from "react";
import { classifyError, type StructuredUIError } from "../api/client";

type OperationState = { pending: true } | { pending: false; error?: StructuredUIError };

export function useOperations() {
  const [states, setStates] = useState<Record<string, OperationState>>({});
  const pending = useRef(new Set<string>());
  const dismiss = useCallback((key: string) => setStates((previous) => ({ ...previous, [key]: { pending: false } })), []);
  const run = useCallback(async (key: string, apply: () => Promise<void>) => {
    if (pending.current.has(key)) return false;
    pending.current.add(key);
    setStates((previous) => ({ ...previous, [key]: { pending: true } }));
    try {
      await apply();
      dismiss(key);
      return true;
    } catch (error) {
      setStates((previous) => ({ ...previous, [key]: { pending: false, error: classifyError(error instanceof Error ? error : String(error)) } }));
      return false;
    } finally {
      pending.current.delete(key);
    }
  }, [dismiss]);
  return useMemo(() => ({ states, run, dismiss }), [states, run, dismiss]);
}
