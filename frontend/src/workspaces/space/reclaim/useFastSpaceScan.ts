import { useCallback, useEffect, useRef, useState } from "react";
import { berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../../../api/client";
import type {
  core_FastScanEvent,
  core_FastScanSnapshot,
  placement_FastScanNode,
  placement_FastScanProgress,
  placement_FastScanResult,
} from "../../../api/types.gen";
import type { TreemapItem, TreemapTileKind } from "../treemapLayout";

const CACHE_NAME_RE = /(?:^|[\\/])(node_modules|\.cache|\.turbo|\.next|dist|\.vite|target|go-build|__pycache__|\.venv)$/i;
const GIT_NAME_RE = /(?:^|[\\/])(\.berth-worktrees|\.git)$/i;

function classifyFastScanTile(node: placement_FastScanNode): TreemapTileKind {
  if (node.SkippedCloudCount > 0 && node.ExclusiveBytes === 0 && node.LogicalBytes > 0) return "cloud";
  if (CACHE_NAME_RE.test(node.Path) || CACHE_NAME_RE.test(node.Name)) return "cache";
  if (GIT_NAME_RE.test(node.Path) || GIT_NAME_RE.test(node.Name)) return "git";
  return "neutral";
}

function mapChildNode(node: placement_FastScanNode): TreemapItem {
  const validChildren = (node.Children ?? []).filter((c): c is placement_FastScanNode => Boolean(c));
  const children = validChildren
    .filter((child) => child.LogicalBytes > 0 || child.ExclusiveBytes > 0 || child.SkippedCloudCount > 0)
    .map(mapChildNode)
    .sort((a, b) => (b.exclusiveBytes ?? b.logicalBytes) - (a.exclusiveBytes ?? a.logicalBytes));
  return {
    id: node.Path || node.Name,
    label: node.Name || node.Path,
    sublabel: `${node.FileCount}F`,
    kind: classifyFastScanTile(node),
    logicalBytes: Math.max(0, node.LogicalBytes),
    exclusiveBytes: Math.max(0, node.ExclusiveBytes),
    locked: false,
    children: children.length > 0 ? children : undefined,
  };
}

export function fastScanNodeToTreemapItems(root: placement_FastScanNode | null): TreemapItem[] {
  if (!root) return [];
  const children = (root.Children ?? []).filter((c): c is placement_FastScanNode => Boolean(c));
  if (children.length === 0) {
    if (root.LogicalBytes <= 0 && root.ExclusiveBytes <= 0 && root.SkippedCloudCount <= 0) return [];
    return [mapChildNode(root)];
  }
  return children
    .filter((child) => child.LogicalBytes > 0 || child.ExclusiveBytes > 0 || child.SkippedCloudCount > 0)
    .map(mapChildNode)
    .sort((a, b) => (b.exclusiveBytes ?? b.logicalBytes) - (a.exclusiveBytes ?? a.logicalBytes));
}

export function useFastSpaceScan() {
  const [scanId, setScanId] = useState("");
  const [root, setRoot] = useState("");
  const [status, setStatus] = useState<"idle" | "scanning" | "completed" | "cancelled" | "failed">("idle");
  const [progress, setProgress] = useState<placement_FastScanProgress | null>(null);
  const [result, setResult] = useState<placement_FastScanResult | null>(null);
  const [error, setError] = useState<StructuredUIError | null>(null);
  const activeScanRef = useRef("");
  const terminalScanRef = useRef("");

  const applySnapshot = useCallback((snap: core_FastScanSnapshot) => {
    const isTerminal =
      snap.status === "completed" ||
      snap.status === "cancelled" ||
      snap.status === "failed" ||
      Boolean(snap.result?.Cancelled) ||
      Boolean(snap.error);
    if (!isTerminal && terminalScanRef.current === snap.scan_id) {
      return;
    }
    setProgress(snap.progress);
    if (snap.result) setResult(snap.result);
    if (snap.status === "cancelled" || snap.result?.Cancelled) {
      terminalScanRef.current = snap.scan_id;
      setStatus("cancelled");
      return;
    }
    if (snap.status === "failed" || snap.error) {
      terminalScanRef.current = snap.scan_id;
      setStatus("failed");
      setError(classifyError(new Error(snap.error || "fast scan failed")));
      return;
    }
    if (snap.status === "completed") {
      terminalScanRef.current = snap.scan_id;
      setStatus("completed");
      return;
    }
    setStatus("scanning");
  }, []);

  useEffect(() => {
    const stopProgress = onDesktopEvent<core_FastScanEvent>("space:fast_scan:progress", (ev) => {
      if (!ev?.scan_id || ev.scan_id !== activeScanRef.current) return;
      if (terminalScanRef.current === ev.scan_id) return;
      setProgress(ev.progress);
      if (ev.progress?.Phase === "scanning") setStatus("scanning");
    });
    const stopDone = onDesktopEvent<core_FastScanEvent>("space:fast_scan:done", (ev) => {
      if (!ev?.scan_id || ev.scan_id !== activeScanRef.current) return;
      terminalScanRef.current = ev.scan_id;
      setProgress(ev.progress);
      if (ev.result) setResult(ev.result);
      if (ev.result?.Cancelled || ev.progress?.Phase === "cancelled") {
        setStatus("cancelled");
      } else if (ev.error) {
        setStatus("failed");
        setError(classifyError(new Error(ev.error)));
      } else {
        setStatus("completed");
      }
    });
    return () => {
      stopProgress();
      stopDone();
    };
  }, []);

  const startScan = useCallback(async (targetRoot: string) => {
    terminalScanRef.current = "";
    setError(null);
    setResult(null);
    setProgress(null);
    try {
      const started = await berthApi.startFastSpaceScan(targetRoot, 3, 24, true);
      activeScanRef.current = started.scan_id;
      setScanId(started.scan_id);
      setRoot(started.root);
      setStatus("scanning");
      try {
        const snap = await berthApi.getFastSpaceScan(started.scan_id);
        if (activeScanRef.current === started.scan_id) {
          applySnapshot(snap);
        }
      } catch (cause) {
        if (activeScanRef.current === started.scan_id && terminalScanRef.current !== started.scan_id) {
          setStatus("failed");
          setError(classifyError(cause as Error));
        }
      }
    } catch (cause) {
      setStatus("failed");
      setError(classifyError(cause as Error));
    }
  }, [applySnapshot]);

  const cancelScan = useCallback(async () => {
    const id = activeScanRef.current;
    if (!id) return;
    try {
      await berthApi.cancelFastSpaceScan(id);
      const snap = await berthApi.getFastSpaceScan(id);
      if (activeScanRef.current !== id) return;
      applySnapshot(snap);
    } catch (cause) {
      setError(classifyError(cause as Error));
    }
  }, [applySnapshot]);

  const clearScan = useCallback(() => {
    activeScanRef.current = "";
    terminalScanRef.current = "";
    setScanId("");
    setRoot("");
    setStatus("idle");
    setProgress(null);
    setResult(null);
    setError(null);
  }, []);

  return {
    scanId,
    root,
    status,
    scanning: status === "scanning",
    progress,
    result,
    error,
    setError,
    startScan,
    cancelScan,
    clearScan,
  };
}
