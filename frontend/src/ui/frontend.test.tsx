import { describe, expect, it } from "vitest";
import {
  computeTreemapLayout,
  describeGateStatus,
  formatBytes,
  shortenMiddlePath,
  describeService,
  translateBoundRole,
  translateGateViolationCode,
  translateServiceStatus,
  volumeSegments,
} from "../api/viewModels";
import type { DiskGauge, ManagedServiceView, PortPulse, PortSlot, RuntimeSnapshot } from "../api/types";
import { listenerKey } from "../charts/PortBandStrip";
import { appendLogWindow } from "./ServiceLogInspector";
import { classifyError } from "../api/client";
import { applyHoverDeformation, getShapeForTest, shapeToPathD } from "./MorphIcon";
import { buildAppEnvironmentCards } from "../workspaces/RuntimeWorkspace";

describe("Berth 前端视图模型与连续形变图标契约", () => {
  it("读不到的数值返回中文「未知」，绝不伪装成 0", () => {
    expect(formatBytes(null)).toBe("未知");
    expect(formatBytes(undefined)).toBe("未知");
    expect(formatBytes(-1)).toBe("未知");
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1024 * 1024 * 512)).toBe("512 MB");
    expect(shortenMiddlePath(undefined)).toBe("未知");
  });

  it("解析、网络与安全底线拦截错误分别归类表达", () => {
    expect(classifyError("SyntaxError: Unexpected token").kind).toBe("parse");
    expect(classifyError("无法连接本机守护进程").kind).toBe("network");
    expect(classifyError("仓库存在未提交改动，已拦截移入回收站").kind).toBe("blocked");
    expect(translateServiceStatus("Running")).toEqual({ label: "运行中", tone: "ok" });
  });

  it("英文底层错误换成中文说明和下一步，原文留作详情", () => {
    const missing = classifyError('exec: "git": executable file not found in %PATH%');
    expect(missing.message).toBe("找不到 git 命令，请先安装并确认已加入 PATH");
    expect(missing.detail).toContain("executable file not found");

    const refused = classifyError("测连失败: ssh: dial tcp 10.0.0.2:22: connectex: No connection could be made because the target machine actively refused it.");
    expect(refused.kind).toBe("network");
    expect(refused.message).toBe("测连失败：目标拒绝连接，请确认服务或主机已启动、端口正确");

    expect(classifyError("read tcp 127.0.0.1:5000: i/o timeout").kind).toBe("network");
    expect(classifyError("open C:\\x: Access is denied.").kind).toBe("blocked");

    const unknown = classifyError("unexpected status 418");
    expect(unknown.message.startsWith("操作失败：")).toBe(true);
    expect(classifyError("SyntaxError: Unexpected token").message).not.toContain("SyntaxError");
    // 已有中文文案原样保留
    expect(classifyError("仓库存在未提交改动，已拦截移入回收站").message).toBe("仓库存在未提交改动，已拦截移入回收站");
  });

  it("矩形树图按真实字节占比生成不越界的几何块", () => {
    const rects = computeTreemapLayout(
      [
        {
          id: "a",
          category: "tool-cache",
          label: "uv 缓存",
          sublabel: "C:\\dev-cache\\uv",
          bytes: 600,
          estimatedReclaimBytes: 600,
          locked: false,
          sharedLayer: false,
          disposableWarn: false,
          actionTarget: "uv",
        },
        {
          id: "b",
          category: "docker-image",
          label: "postgres:16",
          sublabel: "共享层",
          bytes: 400,
          estimatedReclaimBytes: 180,
          locked: true,
          lockReason: "容器引用",
          sharedLayer: true,
          disposableWarn: false,
          actionTarget: "sha256:abc",
        },
      ],
      735,
      285,
    );
    expect(rects).toHaveLength(2);
    for (const r of rects) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(735.01);
      expect(r.y + r.h).toBeLessThanOrEqual(285.01);
    }
  });

  it("所有状态图标对保持固定 4 段三次贝塞尔拓扑，且 hover 产生局部笔画形变", () => {
    const pairs: Array<[Parameters<typeof getShapeForTest>[0], Parameters<typeof getShapeForTest>[0]]> = [
      ["sun", "moon"],
      ["moon", "system"],
      ["play", "stop"],
      ["chevron-right", "chevron-down"],
      ["menu", "close"],
      ["copy", "check"],
      ["link", "unlink"],
      ["lock", "unlock"],
      ["lock", "trash"],
      ["pin", "unpin"],
      ["maximise", "restore"],
      ["pane-expand", "pane-restore"],
      ["sidebar-open", "sidebar-closed"],
    ];
    for (const [from, to] of pairs) {
      const sA = getShapeForTest(from);
      const sB = getShapeForTest(to);
      expect(sA).toHaveLength(4);
      expect(sB).toHaveLength(4);
      expect(shapeToPathD(sA)).not.toEqual(shapeToPathD(sB));
    }
    const basePlay = getShapeForTest("play");
    const hoverPlay = applyHoverDeformation(basePlay, "play", true);
    expect(shapeToPathD(hoverPlay)).not.toEqual(shapeToPathD(basePlay));
    const baseLock = getShapeForTest("lock");
    expect(shapeToPathD(applyHoverDeformation(baseLock, "lock", true))).not.toEqual(shapeToPathD(baseLock));
    const baseTrash = getShapeForTest("trash");
    expect(shapeToPathD(applyHoverDeformation(baseTrash, "trash", true))).not.toEqual(shapeToPathD(baseTrash));

    // 回归校验：主题切换（sun/moon/system）与窗口/复制轮廓必须首尾四边完整闭合，防止漏画左竖边造成视觉裁剪
    for (const closedIcon of ["sun", "moon", "system", "copy", "maximise", "restore", "stop"] as const) {
      const segs = getShapeForTest(closedIcon);
      expect(segs[3][6]).toBeCloseTo(segs[0][0], 2);
      expect(segs[3][7]).toBeCloseTo(segs[0][1], 2);
    }
  });
});

const GB = 1024 ** 3;
const disk = (mount: string, total: number, free: number): DiskGauge => ({
  mount, media: "ssd", total_gb: total, free_gb: free, total_bytes: total * GB, free_bytes: free * GB,
  used_gb: total - free, used_pct: 0, low_space: false,
});
const service = (patch: Partial<ManagedServiceView>): ManagedServiceView => ({
  project_id: "atlas", project_name: "atlas", name: "web", command: "pnpm dev", working_dir: "", status: "Stopped",
  running: false, health: "-", pid: 0, restarts: 0, exit_code: 0, approval_required: false, sparkline: [], ...patch,
});

describe("储存、端口与项目三条路径的读数口径", () => {
  it("卷容量条按实测分类、扫描不完整与未覆盖三段展示，分段合计对齐卷容量（ADR 0027）", () => {
    const usage = [
      { mount: "D:\\", category: "cache", bytes: 60 * GB, status: "complete" },
      { mount: "D:\\", category: "cache", bytes: 2 * GB, status: "complete" },
      { mount: "D:\\", category: "artifact", bytes: 1024, status: "complete" },
      { mount: "D:\\", category: "personal", bytes: 5 * GB, status: "timeout" },
    ];
    const c = volumeSegments(disk("C:\\", 477, 245), usage);
    expect(c.segments.map((item) => item.id)).toEqual(["other", "free"]);
    expect(c.segments[0].bytes).toBe(232 * GB);
    const d = volumeSegments(disk("D:\\", 931, 498), usage);
    expect(d.segments.map((item) => [item.id, item.bytes])).toEqual([
      ["cache", 62 * GB],
      ["artifact", 1024],
      ["incomplete", 5 * GB],
      ["other", 433 * GB - 67 * GB - 1024],
      ["free", 498 * GB],
    ]);
    expect(d.segments.reduce((sum, item) => sum + item.bytes, 0)).toBe(d.total);
  });

  it("分类合计超过已用空间时保留已测分类并标记 overAllocated，不清空分类（ADR 0027）", () => {
    const over = volumeSegments(disk("D:\\", 100, 90), [{ mount: "D:\\", category: "cache", bytes: 20 * GB, status: "complete" }]);
    expect(over.overAllocated).toBe(true);
    expect(over.segments.map((item) => item.id)).toEqual(["cache", "free"]);
    const empty = volumeSegments(disk("E:\\", 100, 100), []);
    expect(empty.segments.map((item) => item.id)).toEqual(["free"]);
    expect(empty.segments.find((item) => item.id === "free")?.bytes).toBe(100 * GB);
  });

  it("受管服务区分等待依赖、进程已启动、等待就绪、就绪与超时", () => {
    expect(describeService(service({ status: "Pending" }))).toEqual({ tone: "starting", label: "等待依赖" });
    expect(describeService(service({ status: "Launching" }))).toEqual({ tone: "starting", label: "启动中" });
    expect(describeService(service({ status: "Running", pid: 7 })).label).toBe("进程已启动");
    expect(describeService(service({ status: "Running", pid: 7, readiness_check: true, health: "Not Ready" }))).toEqual({ tone: "starting", label: "等待就绪" });
    expect(describeService(service({ status: "Running", pid: 7, readiness_check: true, health: "Ready" }))).toEqual({ tone: "ok", label: "就绪" });
    expect(describeService(service({ status: "Running", pid: 7, readiness_check: true, action_issue: "等待就绪超时" }))).toEqual({ tone: "danger", label: "等待就绪超时" });
    expect(describeService(service({ status: "Terminating", pid: 7 })).label).toBe("停止中");
  });

  it("日志窗口只追加新增行，窗口滚动和服务重启都不重复已读内容", () => {
    expect(appendLogWindow(["a", "b"], ["a", "b", "c"])).toEqual(["c"]);
    expect(appendLogWindow(["a", "b", "c"], ["b", "c", "d", "e"])).toEqual(["d", "e"]);
    expect(appendLogWindow(["a", "b"], ["a", "b"])).toEqual([]);
    expect(appendLogWindow(["a", "b"], ["x", "y"])).toEqual(["x", "y"]);
  });

  it("同一端口的不同监听者有各自稳定的行标识", () => {
    const slot = (patch: Partial<PortSlot>): PortSlot => ({ port: 5173, band_id: "web", kind: "managed", owner_label: "atlas/web", pid: 55, ...patch });
    const managed = listenerKey(slot({ group_key: "project:atlas", project_id: "atlas", service_name: "web" }));
    expect(managed).toBe(listenerKey(slot({ group_key: "project:atlas", project_id: "atlas", service_name: "web", pid: 79 })));
    expect(managed).not.toBe(listenerKey(slot({ group_key: "app:node", kind: "external", pid: 91 })));
    expect(listenerKey(slot({ kind: "external", pid: 91 }))).toContain("unknown");
    const cSlotA = listenerKey(slot({ group_key: "project:sub2api", port: 28741, container_id: "cid-1", pid: 4242 }));
    const cSlotB = listenerKey(slot({ group_key: "project:sub2api", port: 28741, container_id: "cid-2", pid: 4242 }));
    expect(cSlotA).not.toBe(cSlotB);
  });

  it("开发环境门禁状态、违规类型与错误分类保持统一中文语义", () => {
    expect(translateGateViolationCode("port_drift")).toBe("端口漂移");
    expect(translateGateViolationCode("duplicate_instance")).toBe("重复实例");
    expect(translateGateViolationCode("stale_instance")).toBe("旧构建");
    expect(translateBoundRole("database")).toBe("常驻数据库");
    expect(describeGateStatus("blocked")).toEqual({ label: "门禁拦截", tone: "danger" });
    expect(describeGateStatus("advise")).toEqual({ label: "待收编契约", tone: "info" });
    expect(classifyError("开发环境门禁未通过：存在 2 项阻断级违规").kind).toBe("blocked");
  });

  it("只要端口已开启监听，即使全量扫描尚未追上也立即合成应用卡片的启动脉冲态", () => {
    const emptySnap: RuntimeSnapshot = {
      managed_services: [],
      unregistered: [],
      port_bands: [{ band: { id: "web", label: "Web", start: 3000, end: 5999 }, slots: [] }],
      port_listeners: [],
      conflict_ports: [],
      gate_violations: [],
      running_count: 0,
      sampled_at: "2026-11-23T04:00:00Z",
    };
    const pulses = new Map<number, PortPulse>([
      [28741, { port: 28741, pid: 4242, addresses: ["127.0.0.1"] }],
      [3001, { port: 3001, pid: 9988, addresses: ["127.0.0.1"] }],
    ]);
    const cards = buildAppEnvironmentCards({
      data: emptySnap,
      serviceStates: [],
      fleetProjects: [
        {
          id: "sub2api-panel",
          name: "sub2api-panel",
          local_path: "C:\\workspace\\sub2api-panel",
          kind: "go",
          imported: true,
          starred: false,
          service_count: 0,
          running_count: 0,
          preview_url: "http://127.0.0.1:28741/",
          has_gate: true,
          git: { is_git_repo: true, branch: "main", dirty_count: 0, untracked_count: 0, ahead_count: 0, behind_count: 0, unpushed_count: 0 },
          artifacts: [],
          artifact_bytes: 0,
        },
      ],
      livePortMap: pulses,
      query: "",
      filterMode: "overview",
    });
    expect(cards).toHaveLength(2);
    const knownCard = cards.find((c) => c.projectId === "sub2api-panel");
    expect(knownCard?.tileTone).toBe("starting");
    expect(knownCard?.webEntryPort).toBe(28741);
    expect(knownCard?.items[0]?.status.tone).toBe("starting");

    const unknownCard = cards.find((c) => c.key === "pulse:3001");
    expect(unknownCard?.tileTone).toBe("starting");
    expect(unknownCard?.items[0]?.portLabel).toBe(":3001");
  });
});
