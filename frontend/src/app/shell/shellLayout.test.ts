import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { maxShellPaneWidth, resolveShellSides } from "./shellLayout";

interface Fixture {
  schema: number;
  cases: { name: string; total: number; rail: number; pane: number; want: { rail: number; pane: number; main: number } }[];
}

const fixture = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../../../../internal/desktop/testdata/shell_sides_cases.json"), "utf8"),
) as Fixture;

describe("resolveShellSides 与 Go 共用用例", () => {
  it("用例表可读", () => {
    expect(fixture.schema).toBe(1);
    expect(fixture.cases.length).toBeGreaterThan(0);
  });
  for (const c of fixture.cases) {
    it(c.name, () => {
      expect(resolveShellSides(c.total, c.rail, c.pane)).toEqual({ railW: c.want.rail, paneW: c.want.pane, mainW: c.want.main });
    });
  }
});

describe("maxShellPaneWidth", () => {
  it("主区停在 641 且取奇数", () => {
    expect(maxShellPaneWidth(1599, 175)).toBe(783);
    expect(maxShellPaneWidth(1600, 57)).toBe(901);
  });
  it("空间不足时不低于 381", () => {
    expect(maxShellPaneWidth(900, 175)).toBe(381);
  });
});
