import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FONT_WEIGHT, MOTION_MS } from "./designTokens";

const tokens = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../styles/tokens.css"),
  "utf8",
);

function tokenNumber(name: string, unit: string): number {
  const m = tokens.match(new RegExp(`${name}:\\s*([0-9.]+)${unit}\\s*;`));
  if (!m) throw new Error(`tokens.css 缺少 ${name}`);
  return Number(m[1]);
}

describe("JS 常量与 tokens.css 一致", () => {
  it.each(Object.entries(MOTION_MS))("--motion-%s 与 MOTION_MS 相等", (key, ms) => {
    expect(tokenNumber(`--motion-${key}`, "ms")).toBe(ms);
  });

  it("字重只有 regular / strong 两档且与 FONT_WEIGHT 相等", () => {
    expect(tokenNumber("--weight-regular", "")).toBe(FONT_WEIGHT.regular);
    expect(tokenNumber("--weight-strong", "")).toBe(FONT_WEIGHT.strong);
  });

  it("循环动画时长、层级、禁用透明度和按压缩放都有变量", () => {
    for (const name of [
      "--motion-spin",
      "--motion-pulse",
      "--motion-shimmer",
      "--opacity-disabled",
      "--opacity-dim",
      "--scale-press",
      "--z-behind",
      "--z-raised",
      "--z-lifted",
      "--z-sticky",
      "--z-popover",
      "--z-overlay",
      "--z-toast",
      "--z-menu",
      "--z-tooltip",
    ]) {
      expect(tokens).toContain(`${name}:`);
    }
  });

  it("字号只有三档加一档数字展示", () => {
    const sizes = [...tokens.matchAll(/--font-([a-z]+):\s*calc/g)].map((m) => m[1]).sort();
    expect(sizes).toEqual(["body", "display", "heading", "title"]);
  });
});
