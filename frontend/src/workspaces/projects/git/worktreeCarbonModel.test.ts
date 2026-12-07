import { describe, expect, it } from "vitest";
import type { projects_WorktreeLease } from "../../../api/types.gen";
import {
  chooseDefaultSpotlightListenAddr,
  groupLeasesByWorktree,
  isSpotlightOnWorktree,
  normalizeLoopbackListenAddr,
  normalizeWorktreePath,
  parseListenPort,
  parsePortFromUrl,
  resolveWorktreePreviewPort,
} from "./worktreeCarbonModel";

describe("worktreeCarbonModel", () => {
  it("normalizeWorktreePath 对正反斜杠、末尾分隔符与大小写归一化", () => {
    expect(normalizeWorktreePath("D:/Work/.berth-worktrees/proj/feat-a/")).toBe(
      normalizeWorktreePath("d:\\work\\.berth-worktrees\\proj\\feat-a"),
    );
  });

  it("groupLeasesByWorktree 正确区分活跃 Agent 租约与孤儿进程", () => {
    const leases: projects_WorktreeLease[] = [
      {
        worktree_id: "wt-1",
        worktree_path: "D:/repo/.berth-worktrees/proj/feat-a",
        slug: "feat-a",
        branch: "feat-a",
        process: { pid: 1001, create_time: 1, exe: "codex.exe" },
        agent_pid: 1001,
        preset_id: "codex",
        orphan: false,
      },
      {
        worktree_id: "wt-1",
        worktree_path: "d:\\repo\\.berth-worktrees\\proj\\feat-a\\",
        slug: "feat-a",
        branch: "feat-a",
        process: { pid: 1002, create_time: 2, exe: "node.exe" },
        orphan: true,
      },
    ];
    const grouped = groupLeasesByWorktree(leases);
    const bucket = grouped.get(normalizeWorktreePath("D:\\repo\\.berth-worktrees\\proj\\feat-a"));
    expect(bucket?.active.map((x) => x.preset_id)).toEqual(["codex"]);
    expect(bucket?.orphans.map((x) => x.process.pid)).toEqual([1002]);
  });

  it("端口推算保持真实目标端口，默认 Spotlight 监听地址自动避让主/子工作树端口", () => {
    expect(resolveWorktreePreviewPort({ slot: 2, port_offset: 0 })).toBe(3002);
    expect(resolveWorktreePreviewPort({ slot: 1, port_offset: 5 })).toBe(3005);
    expect(resolveWorktreePreviewPort({ slot: 0, port_offset: 0 }, 3000)).toBe(3000);
    expect(resolveWorktreePreviewPort({ slot: 1, port_offset: 100 }, 5173)).toBe(5273);
    expect(chooseDefaultSpotlightListenAddr([{ slot: 0, port_offset: 0 }], 3000)).toBe("127.0.0.1:3900");
    expect(chooseDefaultSpotlightListenAddr([{ slot: 0, port_offset: 0 }], 5173)).toBe("127.0.0.1:3000");
    expect(chooseDefaultSpotlightListenAddr([{ slot: 0, port_offset: 0 }, { slot: 1, port_offset: 900 }], 3000)).toBe("127.0.0.1:3901");
    expect(parseListenPort("127.0.0.1:3000")).toBe(3000);
    expect(parsePortFromUrl("http://127.0.0.1:5173")).toBe(5173);
    expect(normalizeLoopbackListenAddr("   ")).toBe("127.0.0.1:3000");
    expect(
      isSpotlightOnWorktree(
        { running: true, listen_addr: "127.0.0.1:3000", target: { slug: "feat-ui", branch: "feat-ui", target_url: "http://127.0.0.1:3001", port: 3001 } },
        { slug: "feat-ui", branch: "feat-ui" },
      ),
    ).toBe(true);
    expect(
      isSpotlightOnWorktree(
        { running: false, listen_addr: "127.0.0.1:3000", target: { slug: "feat-ui", branch: "feat-ui", target_url: "http://127.0.0.1:3001", port: 3001 } },
        { slug: "feat-ui", branch: "feat-ui" },
      ),
    ).toBe(false);
  });
});
