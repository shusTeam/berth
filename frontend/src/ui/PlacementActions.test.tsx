/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlacementItem } from "../api/types";
import { BerthStoreProvider, useBerthStore } from "../state/BerthStore";
import { SpaceRightPane, SpaceWorkspace } from "../workspaces/StorageWorkspace";

type Store = ReturnType<typeof useBerthStore>;

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const items: PlacementItem[] = [
  {
    id: "npm-cache",
    label: "npm 缓存",
    kind: "env",
    current_path: "E:\\npm-cache",
    real_path: "E:\\npm-cache",
    target_path: "D:\\dev-cache\\npm",
    media: "hdd",
    problem: true,
  },
  {
    id: "wslconfig",
    label: ".wslconfig 有 1 项实验设置写错段落",
    kind: "wslconfig",
    current_path: "C:\\Users\\demo\\.wslconfig",
    media: "-",
    problem: true,
    details: ["autoMemoryReclaim"],
  },
  {
    id: "link:gradle",
    label: "Gradle 目录",
    kind: "link",
    current_path: "E:\\gradle",
    real_path: "E:\\gradle",
    media: "hdd",
    problem: true,
  },
  {
    id: "dir:E:\\dev\\uv-tools",
    label: "机械盘开发目录 uv-tools",
    kind: "runtime",
    current_path: "E:\\dev\\uv-tools",
    real_path: "E:\\dev\\uv-tools",
    target_path: "D:\\dev-cache\\uv-tools",
    media: "hdd",
    problem: true,
  },
];

const storageRaw = {
  placement: {
    status: "ask",
    message: "",
    hot_root: "D:\\dev-cache",
    hot_free_gb: 200,
    min_free_gb: 20,
    disks: [{ mount: "D:\\", media: "ssd", total_gb: 500, free_gb: 200, used_gb: 300, used_pct: 60, low_space: false }],
    items,
  },
};

const call = vi.fn(async (method: string, _args: unknown[]) => {
  switch (method) {
    case "GetStorageWorkspace":
    case "ApplyPlacement":
      return method === "ApplyPlacement" ? storageRaw.placement : storageRaw;
    case "FixWSLConfig":
      return { changed: true, moved: ["autoMemoryReclaim"] };
    case "PlanRelocation": {
      const [source, destination] = _args as [string, string];
      return { source, destination, backup: `${source}.berth-old`, id: "plan0001", digest: "d".repeat(64) };
    }
    case "GetHeaderSummary":
      return { version: "1.0.0-rc", platform: "windows", running_count: 0, unreg_count: 0, conflict_count: 0, hot_free_gb: 200, config_error_cnt: 0 };
    case "GetFleetWorkspace":
      return { projects: [], agents: [], scan_roots: [] };
    case "GetServiceStates":
    case "GetPlugins":
    case "GetProjectActionRuns":
    case "ListPendingApprovals":
    case "GetRemoteRecipes":
    case "GetIgnoredProcessPatterns":
    case "ListSSHHosts":
    case "GetDetectedAgents":
    case "ListManagedGitHubRepos":
    case "ListStarredGitHubRepos":
      return [];
    default:
      return {};
  }
});

const callsOf = (name: string) => call.mock.calls.filter(([method]) => method === name).map(([, args]) => args);

let current: Store | null = null;
function SpaceWithRightPaneHarness() {
  const s = useBerthStore();
  current = s;
  const focus = s.rightDockFocus;
  const paneMode =
    focus?.entityType === "space-placement"
      ? "placement"
      : focus?.entityType === "space-relocate"
        ? "relocate"
        : focus?.entityType === "space-category"
          ? "category"
          : null;
  return (
    <div>
      <div data-testid="space-main">
        <SpaceWorkspace />
      </div>
      {paneMode && focus ? (
        <div data-testid="space-right-pane">
          <SpaceRightPane mode={paneMode} targetId={focus.entityId} mountFilter={focus.extra?.mount} />
        </div>
      ) : null}
    </div>
  );
}

function store(): Store {
  if (!current) throw new Error("store 尚未挂载");
  return current;
}

let host: HTMLDivElement;
let root: Root;

function rowOf(idOrLabel: string): HTMLElement {
  const main = host.querySelector<HTMLElement>('[data-testid="space-main"]')!;
  const row = Array.from(main.querySelectorAll<HTMLElement>("[data-placement-row]")).find(
    (el) => el.getAttribute("data-placement-row") === idOrLabel || el.textContent?.includes(idOrLabel),
  );
  if (!row) throw new Error(`找不到放置行：${idOrLabel}`);
  return row;
}

function rightPane(): HTMLElement {
  const pane = host.querySelector<HTMLElement>('[data-testid="space-right-pane"]');
  if (!pane) throw new Error("右侧操作区未打开");
  return pane;
}

function buttonsIn(el: Element): string[] {
  return Array.from(el.querySelectorAll("button")).map((b) => (b.textContent ?? "").trim()).filter(Boolean);
}

function button(el: Element, text: string): HTMLButtonElement {
  const btn = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((b) => (b.textContent ?? "").trim() === text);
  if (!btn) throw new Error(`找不到按钮：${text}（现有：${buttonsIn(el).join(" / ")}）`);
  return btn;
}

function confirmRow(): HTMLElement {
  const row = host.querySelector<HTMLElement>(".inline-confirm-row");
  if (!row) throw new Error("确认区未出现");
  return row;
}

async function click(btn: HTMLButtonElement) {
  await act(async () => {
    btn.click();
    await flushMicrotasks();
  });
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal("__berthBridgeCall", call);
  vi.stubGlobal("__berthBridgeOn", () => () => undefined);
  call.mockClear();
  current = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <BerthStoreProvider>
        <SpaceWithRightPaneHarness />
      </BerthStoreProvider>,
    );
  });
  await act(async () => {
    await store().refreshStorage(true);
    await flushMicrotasks();
  });
  expect(store().storage?.placement.items.length).toBe(4);
  call.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("存储页一级目录放置行与右侧具体操作区动作", () => {
  it("环境变量行点击「去治理」打开右侧面板，「改到固态盘」确认后提交且沿用已保存的热盘根目录", async () => {
    await click(button(rowOf("npm 缓存"), "去治理"));
    expect(callsOf("ApplyPlacement")).toEqual([]);

    await click(button(rightPane(), "改到固态盘"));
    expect(callsOf("ApplyPlacement")).toEqual([]);
    expect(confirmRow().textContent).toContain("D:\\dev-cache\\npm");

    await click(button(confirmRow(), "改到固态盘"));
    expect(callsOf("ApplyPlacement")).toEqual([[["npm-cache"], [], "", 0]]);
    expect(callsOf("GetStorageWorkspace").length).toBeGreaterThan(0);
    expect(host.querySelector(".inline-confirm-row")?.getAttribute("data-stage")).toBe("exit");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 160));
    });
    expect(host.querySelector(".inline-confirm-row")).toBeNull();
  });

  it("右侧面板中「不迁」只记录拒绝，不改热盘根目录和阈值", async () => {
    await click(button(rowOf("npm 缓存"), "去治理"));
    await click(button(rightPane(), "不迁"));
    await click(button(confirmRow(), "保持原位"));
    expect(callsOf("ApplyPlacement")).toEqual([[[], ["npm-cache"], "", 0]]);
  });

  it("取消确认不发请求", async () => {
    await click(button(rowOf("npm 缓存"), "去治理"));
    await click(button(rightPane(), "不迁"));
    await click(button(confirmRow(), "取消"));
    expect(host.querySelector(".inline-confirm-row")?.getAttribute("data-stage")).toBe("exit");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 160));
    });
    expect(host.querySelector(".inline-confirm-row")).toBeNull();
    expect(callsOf("ApplyPlacement")).toEqual([]);
  });

  it(".wslconfig 行打开右侧修复面板，确认后调用修复接口而非放置策略", async () => {
    const row = rowOf(".wslconfig 有 1 项实验设置写错段落");
    await click(button(row, "去修复"));
    await click(button(rightPane(), "修复"));
    expect(confirmRow().textContent).toContain("autoMemoryReclaim");
    await click(button(confirmRow(), "修复"));
    expect(callsOf("FixWSLConfig")).toEqual([[]]);
    expect(callsOf("ApplyPlacement")).toEqual([]);
  });

  it("联接目录行打开右侧面板保留迁移预检，并可选择不迁", async () => {
    await click(button(rowOf("Gradle 目录"), "迁移预检"));
    expect(buttonsIn(rightPane())).toEqual(expect.arrayContaining(["迁移预检", "不迁"]));
  });

  it("机械盘运行时目录预检使用后端给出的 target_path，不拼 item.id", async () => {
    await click(button(rowOf("机械盘开发目录 uv-tools"), "迁移预检"));
    await click(button(rightPane(), "迁移预检"));
    expect(callsOf("PlanRelocation")).toEqual([["E:\\dev\\uv-tools", "D:\\dev-cache\\uv-tools"]]);
  });
});
