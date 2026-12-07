import { FEEDBACK_MS } from "../ui/tokens";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { StructuredUIError } from "../api/client";
import type { ToastTone } from "../ui/overlays";
import type { ReadErrorKey } from "./types";

export interface FeedbackValue {
  reloadingCount: number;
  quietRefreshing: boolean;
  lastUpdatedLabel: string;
  error: StructuredUIError | null;
  setError: (err: StructuredUIError | null) => void;
  toastMsg: string | null;
  toastTone: ToastTone;
  /** 成功只提示一次；tone 默认 ok，中性提示用 info。失败不要走 toast。 */
  showToast: (msg: string, tone?: ToastTone) => void;
  readErrors: Partial<Record<ReadErrorKey, StructuredUIError>>;
}

interface FeedbackRuntimeValue {
  trackLoad: <T>(fn: () => Promise<T>) => Promise<T>;
  noteUpdated: () => void;
  setReadError: (key: ReadErrorKey, err: StructuredUIError | null) => void;
  setError: (err: StructuredUIError | null) => void;
  showToast: (msg: string, tone?: ToastTone) => void;
}

const FeedbackCtx = createContext<FeedbackValue | null>(null);
const FeedbackRuntimeCtx = createContext<FeedbackRuntimeValue | null>(null);

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [reloadingCount, setReloadingCount] = useState(0);
  const [quietRefreshing, setQuietRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number>(() => Date.now());
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [toastTone, setToastTone] = useState<ToastTone>("ok");
  const toastTimer = useRef<number>(0);
  const [readErrors, setReadErrors] = useState<Partial<Record<ReadErrorKey, StructuredUIError>>>({});

  useEffect(() => {
    if (reloadingCount <= 0) {
      setQuietRefreshing(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setQuietRefreshing(true), 205);
    return () => window.clearTimeout(timer);
  }, [reloadingCount]);

  const noteUpdated = useCallback(() => setLastUpdatedAt(Date.now()), []);

  const trackLoad = useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    setReloadingCount((c) => c + 1);
    try {
      const res = await fn();
      setLastUpdatedAt(Date.now());
      return res;
    } finally {
      setReloadingCount((c) => Math.max(0, c - 1));
    }
  }, []);

  const showToast = useCallback((msg: string, tone: ToastTone = "ok") => {
    setToastTone(tone);
    setToastMsg(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), FEEDBACK_MS.toast);
  }, []);

  const setReadError = useCallback((key: ReadErrorKey, err: StructuredUIError | null) => {
    setReadErrors((cur) => {
      if (!err && !cur[key]) return cur;
      const next = { ...cur };
      if (err) next[key] = err;
      else delete next[key];
      return next;
    });
  }, []);

  const lastUpdatedLabel = useMemo(() => {
    const d = new Date(lastUpdatedAt);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
  }, [lastUpdatedAt]);

  const value = useMemo<FeedbackValue>(
    () => ({
      reloadingCount,
      quietRefreshing,
      lastUpdatedLabel,
      error,
      setError,
      toastMsg,
      toastTone,
      showToast,
      readErrors,
    }),
    [reloadingCount, quietRefreshing, lastUpdatedLabel, error, toastMsg, toastTone, showToast, readErrors],
  );

  const runtime = useMemo<FeedbackRuntimeValue>(
    () => ({ trackLoad, noteUpdated, setReadError, setError, showToast }),
    [trackLoad, noteUpdated, setReadError, showToast],
  );

  return (
    <FeedbackRuntimeCtx.Provider value={runtime}>
      <FeedbackCtx.Provider value={value}>{children}</FeedbackCtx.Provider>
    </FeedbackRuntimeCtx.Provider>
  );
}

export function useFeedback(): FeedbackValue {
  const ctx = useContext(FeedbackCtx);
  if (!ctx) throw new Error("useFeedback must be used inside FeedbackProvider");
  return ctx;
}

/** state 内部跨领域协作使用；页面组件统一走 useFeedback。 */
export function useFeedbackRuntime(): FeedbackRuntimeValue {
  const ctx = useContext(FeedbackRuntimeCtx);
  if (!ctx) throw new Error("useFeedbackRuntime must be used inside FeedbackProvider");
  return ctx;
}
