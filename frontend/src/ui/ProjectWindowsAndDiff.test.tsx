/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { BerthStoreProvider } from "../state/BerthStore";
import { buildSideBySideRows, GitDiffView } from "./GitDiffView";
import { CompactWindowBar } from "./primitives";
import { VirtualList } from "./VirtualList";

describe("GitDiffView & Side-by-Side mode", () => {
  it("pairs deleted and added lines cleanly into side-by-side rows", () => {
    const rows = buildSideBySideRows([
      "diff --git a/a.ts b/a.ts",
      "@@ -10,2 +10,3 @@",
      " const keep = 1;",
      "-const oldVal = 2;",
      "+const newVal = 3;",
      "+const extra = 4;",
    ]);
    expect(rows[0]).toMatchObject({ kind: "meta" });
    expect(rows[1]).toMatchObject({ kind: "hunk" });
    expect(rows[2]).toMatchObject({ kind: "pair", leftNo: 10, rightNo: 10, leftKind: "ctx", rightKind: "ctx" });
    expect(rows[3]).toMatchObject({ kind: "pair", leftNo: 11, leftKind: "del", rightNo: 11, rightKind: "add" });
    expect(rows[4]).toMatchObject({ kind: "pair", leftKind: "empty", rightNo: 12, rightKind: "add" });
  });

  it("defaults detached GitDiffView to split mode and toggles cleanly", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(() =>
        root.render(
          <BerthStoreProvider>
            <GitDiffView
              projectDir="/repo"
              detached
              diff={{
                path: "src/app.ts",
                staged: false,
                untracked: false,
                binary: false,
                patch: "@@ -1,1 +1,1 @@\n-old\n+new",
              }}
            />
          </BerthStoreProvider>,
        ),
      );
      expect(host.querySelector(".git-diff-pane")?.getAttribute("data-detached")).toBe("true");
      expect(host.querySelector('[aria-label="src/app.ts 并排 Diff"]')).toBeTruthy();

      const unifiedTab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        (btn) => btn.textContent?.trim() === "统一",
      );
      expect(unifiedTab).toBeTruthy();
      await act(() => {
        unifiedTab?.click();
      });
      expect(host.querySelector('[aria-label="src/app.ts Diff"]')).toBeTruthy();
    } finally {
      await act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe("CompactWindowBar unified slots", () => {
  it("renders leading and center slots and marks data-has-center", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.history.replaceState(null, "", "/?view=project");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(() =>
        root.render(
          <CompactWindowBar
            title="Berth"
            leading={<span data-testid="lead-icon">L</span>}
            center={<span data-testid="center-tabs">Tabs</span>}
          />,
        ),
      );
      expect(host.querySelector('[data-testid="lead-icon"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="center-tabs"]')).toBeTruthy();
      expect(host.querySelector(".compact-winbar")?.getAttribute("data-has-center")).toBe("true");
    } finally {
      await act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe("VirtualList windowing and infinite scroll", () => {
  it("renders only a windowed slice of 1000 items and triggers onEndReached near bottom", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const items = Array.from({ length: 1000 }, (_, i) => `row-${i}`);
    const onEndReached = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(() =>
        root.render(
          <VirtualList
            className="test-vlist"
            items={items}
            itemHeight={31}
            overscan={5}
            hasMore
            onEndReached={onEndReached}
            getKey={(item) => item}
            renderItem={(item) => <div data-vrow={item}>{item}</div>}
          />,
        ),
      );
      const rendered = host.querySelectorAll("[data-vrow]").length;
      expect(rendered).toBeGreaterThan(10);
      expect(rendered).toBeLessThan(60);

      const scroller = host.querySelector<HTMLDivElement>(".test-vlist");
      expect(scroller).toBeTruthy();
      if (scroller) {
        scroller.scrollTop = 990 * 31;
        await act(() => {
          scroller.dispatchEvent(new Event("scroll"));
        });
      }
      expect(onEndReached).toHaveBeenCalledTimes(1);
    } finally {
      await act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
