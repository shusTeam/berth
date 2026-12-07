import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { actionApi, berthApi, onDesktopEvent } from "../api/client";
import type { ActionRun, ApprovalRequest } from "../api/actions";
import type { JournalEntry } from "../api/types";
import { t } from "../i18n";
import { mergeActionRuns, readCached, writeCached } from "./cache";
import { useFeedbackRuntime } from "./feedback";

export interface ActivityValue {
  runs: ActionRun[];
  approvals: ApprovalRequest[];
  activityJournals: JournalEntry[];
  refreshActivityData: () => Promise<void>;
}

const ActivityCtx = createContext<ActivityValue | null>(null);

export function ActivityProvider({ children }: { children: ReactNode }) {
  const { setError } = useFeedbackRuntime();
  const [runs, setRuns] = useState<ActionRun[]>(() => readCached<ActionRun[]>("runs") ?? []);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [activityJournals, setActivityJournals] = useState<JournalEntry[]>([]);

  const refreshActivityData = useCallback(async () => {
    try {
      const [runRows, appRows, journalRows] = await Promise.all([
        actionApi.runs(""),
        actionApi.approvals().catch(() => null),
        berthApi.listJournals().catch(() => null),
      ]);
      setRuns((cur) => {
        const merged = mergeActionRuns(runRows, cur);
        writeCached("runs", merged.slice(0, 40));
        return merged;
      });
      if (appRows) setApprovals(appRows);
      if (journalRows) setActivityJournals(journalRows);
    } catch {
      // keep cached
    }
  }, []);

  useEffect(() => {
    return onDesktopEvent<ActionRun>("job:changed", (run) => {
      setRuns((cur) => {
        const next = mergeActionRuns([run], cur);
        writeCached("runs", next.slice(0, 40));
        return next;
      });
      // 后台写操作进入失败终态时给出全局反馈横幅（失败不走 toast），
      // 否则自动回滚完成后界面毫无感知。
      if (run.status === "failed") {
        setError({
          kind: "business",
          message: t("common.store.taskFailedWithError", {
            title: run.title,
            error: run.error || t("common.store.autoRolledBack"),
          }),
          detail: run.error,
        });
      }
    });
  }, [setError]);

  const value = useMemo<ActivityValue>(
    () => ({ runs, approvals, activityJournals, refreshActivityData }),
    [runs, approvals, activityJournals, refreshActivityData],
  );

  return <ActivityCtx.Provider value={value}>{children}</ActivityCtx.Provider>;
}

export function useActivity(): ActivityValue {
  const ctx = useContext(ActivityCtx);
  if (!ctx) throw new Error("useActivity must be used inside ActivityProvider");
  return ctx;
}
