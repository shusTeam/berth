/* @vitest-environment jsdom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { core_FastScanSnapshot, placement_FastScanNode, placement_FastScanProgress, placement_FastScanResult } from "../../../api/types.gen";
import { createStrictDesktopMock } from "../../../test/strictBridgeMock";
import { fastScanNodeToTreemapItems, useFastSpaceScan } from "./useFastSpaceScan";

describe("fastScanNodeToTreemapItems", () => {
  it("空节点返回空数组", () => {
    expect(fastScanNodeToTreemapItems(null)).toEqual([]);
  });

  it("按独占口径排序，正确区分独占/逻辑字节、云占位与缓存分类并保留子层", () => {
    const tree: placement_FastScanNode = {
      Name: "workspace",
      Path: "D:\\workspace",
      IsDir: true,
      LogicalBytes: 5000,
      ExclusiveBytes: 2200,
      FileCount: 12,
      DirCount: 3,
      SkippedCloudCount: 1,
      SkippedCloudBytes: 800,
      Children: [
        {
          Name: "node_modules",
          Path: "D:\\workspace\\node_modules",
          IsDir: true,
          LogicalBytes: 4000,
          ExclusiveBytes: 1800,
          FileCount: 10,
          DirCount: 1,
          SkippedCloudCount: 0,
          SkippedCloudBytes: 0,
          Children: [
            {
              Name: "esbuild",
              Path: "D:\\workspace\\node_modules\\esbuild",
              IsDir: true,
              LogicalBytes: 1800,
              ExclusiveBytes: 1800,
              FileCount: 2,
              DirCount: 0,
              SkippedCloudCount: 0,
              SkippedCloudBytes: 0,
              Children: null,
            },
          ],
        },
        {
          Name: "cloud-archive",
          Path: "D:\\workspace\\cloud-archive",
          IsDir: true,
          LogicalBytes: 800,
          ExclusiveBytes: 0,
          FileCount: 1,
          DirCount: 0,
          SkippedCloudCount: 1,
          SkippedCloudBytes: 800,
          Children: null,
        },
        {
          Name: "src",
          Path: "D:\\workspace\\src",
          IsDir: true,
          LogicalBytes: 200,
          ExclusiveBytes: 400,
          FileCount: 1,
          DirCount: 0,
          SkippedCloudCount: 0,
          SkippedCloudBytes: 0,
          Children: null,
        },
      ],
    };

    const items = fastScanNodeToTreemapItems(tree);
    expect(items.map((entry) => entry.label)).toEqual(["node_modules", "src", "cloud-archive"]);
    expect(items[0].kind).toBe("cache");
    expect(items[0].logicalBytes).toBe(4000);
    expect(items[0].exclusiveBytes).toBe(1800);
    expect(items[0].children?.length).toBe(1);
    expect(items[1].kind).toBe("neutral");
    expect(items[2].kind).toBe("cloud");
  });
});

describe("useFastSpaceScan 完成事件先于 StartFastSpaceScan 返回竞态", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("即使 done 事件早于 StartFastSpaceScan 返回，主动拉取快照仍能进入 completed 并填充结果", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const doneProgress: placement_FastScanProgress = {
      Phase: "completed",
      ScannedFiles: 4,
      ScannedDirs: 1,
      LogicalBytes: 4096,
      ExclusiveBytes: 4096,
      SkippedCloudCount: 0,
      SkippedCloudBytes: 0,
      CurrentPath: "D:\\workspace",
    };
    const doneResult: placement_FastScanResult = {
      Tree: {
        Name: "workspace",
        Path: "D:\\workspace",
        IsDir: true,
        LogicalBytes: 4096,
        ExclusiveBytes: 4096,
        FileCount: 4,
        DirCount: 1,
        SkippedCloudCount: 0,
        SkippedCloudBytes: 0,
        Children: null,
      },
      DurationMs: 12,
      Cancelled: false,
      SkippedCloudCount: 0,
      SkippedCloudBytes: 0,
      Partial: false,
      SkippedPermissionCount: 0,
      SkippedErrorCount: 0,
    };

    const mock = createStrictDesktopMock({
      handlers: {
        StartFastSpaceScan: async () => {
          mock.emit("space:fast_scan:done", {
            scan_id: "scan_race_1",
            root: "D:\\workspace",
            progress: doneProgress,
            result: doneResult,
          });
          return {
            scan_id: "scan_race_1",
            root: "D:\\workspace",
            started_at: "2026-12-07T00:00:00Z",
          };
        },
        GetFastSpaceScan: (): core_FastScanSnapshot => ({
          scan_id: "scan_race_1",
          root: "D:\\workspace",
          started_at: "2026-12-07T00:00:00Z",
          status: "completed",
          progress: doneProgress,
          result: doneResult,
        }),
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    let hook: ReturnType<typeof useFastSpaceScan> | null = null;
    function Harness() {
      hook = useFastSpaceScan();
      return null;
    }

    await act(async () => {
      root!.render(createElement(Harness));
    });

    await act(async () => {
      await hook!.startScan("D:\\workspace");
    });

    expect(hook!.status).toBe("completed");
    expect(hook!.scanning).toBe(false);
    expect(hook!.result?.DurationMs).toBe(12);
    expect(hook!.result?.Tree?.ExclusiveBytes).toBe(4096);
    expect(hook!.error).toBeNull();
  });

  it("done 事件已落地后晚到的 scanning 快照不得覆盖终态", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const scanningProgress: placement_FastScanProgress = {
      Phase: "scanning",
      ScannedFiles: 1,
      ScannedDirs: 1,
      LogicalBytes: 128,
      ExclusiveBytes: 128,
      SkippedCloudCount: 0,
      SkippedCloudBytes: 0,
      CurrentPath: "D:\\workspace\\src",
    };
    const doneProgress: placement_FastScanProgress = {
      Phase: "completed",
      ScannedFiles: 6,
      ScannedDirs: 2,
      LogicalBytes: 8192,
      ExclusiveBytes: 8192,
      SkippedCloudCount: 0,
      SkippedCloudBytes: 0,
      CurrentPath: "D:\\workspace",
    };
    const doneResult: placement_FastScanResult = {
      Tree: {
        Name: "workspace",
        Path: "D:\\workspace",
        IsDir: true,
        LogicalBytes: 8192,
        ExclusiveBytes: 8192,
        FileCount: 6,
        DirCount: 2,
        SkippedCloudCount: 0,
        SkippedCloudBytes: 0,
        Children: null,
      },
      DurationMs: 25,
      Cancelled: false,
      SkippedCloudCount: 0,
      SkippedCloudBytes: 0,
      Partial: false,
      SkippedPermissionCount: 0,
      SkippedErrorCount: 0,
    };

    let releaseSnapshot: ((snap: core_FastScanSnapshot) => void) | null = null;
    const mock = createStrictDesktopMock({
      handlers: {
        StartFastSpaceScan: async () => ({
          scan_id: "scan_race_2",
          root: "D:\\workspace",
          started_at: "2026-12-07T00:00:00Z",
        }),
        GetFastSpaceScan: () =>
          new Promise<core_FastScanSnapshot>((resolve) => {
            releaseSnapshot = resolve;
          }),
      },
    });
    vi.stubGlobal("__berthBridgeCall", mock.call);
    vi.stubGlobal("__berthBridgeOn", mock.on);

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    let hook: ReturnType<typeof useFastSpaceScan> | null = null;
    function Harness() {
      hook = useFastSpaceScan();
      return null;
    }

    await act(async () => {
      root!.render(createElement(Harness));
    });

    let pendingStart: Promise<void> | null = null;
    await act(async () => {
      pendingStart = hook!.startScan("D:\\workspace");
      await Promise.resolve();
    });

    await act(async () => {
      mock.emit("space:fast_scan:done", {
        scan_id: "scan_race_2",
        root: "D:\\workspace",
        progress: doneProgress,
        result: doneResult,
      });
    });
    expect(hook!.status).toBe("completed");

    await act(async () => {
      releaseSnapshot?.({
        scan_id: "scan_race_2",
        root: "D:\\workspace",
        started_at: "2026-12-07T00:00:00Z",
        status: "scanning",
        progress: scanningProgress,
        result: null,
      });
      await pendingStart;
    });

    expect(hook!.status).toBe("completed");
    expect(hook!.result?.DurationMs).toBe(25);
  });
});
