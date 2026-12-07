import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectClassTokens, deadClassesIn, isClassUsed, parseCssRules, pruneSelector, splitSelectorList } from "./frontendGraph.mjs";

const tokens = { exact: new Set(["ui-icon-svg", "ui-icon-btn", "nav-item", "titlebar"]), prefixes: ["ui-tone-"] };
const used = (c: string) => isClassUsed(c, tokens);

describe("frontendGraph 死 CSS 判定", () => {
  it("精确类、模板前缀与第三方前缀都算使用", () => {
    expect(used("nav-item")).toBe(true);
    expect(used("ui-tone-warn")).toBe(true);
    expect(used("xterm-viewport")).toBe(true);
    expect(used("icon-svg")).toBe(false);
  });

  it(":is() 是或关系：去掉失效备选，只剩单个复合选择器时展开", () => {
    expect(pruneSelector(".titlebar :is(.icon-btn, .ui-icon-btn)", used)).toBe(".titlebar .ui-icon-btn");
    expect(pruneSelector(".titlebar :is(.icon-btn, .rail-brand)", used)).toBeNull();
    expect(pruneSelector(".titlebar :is(.ui-icon-btn, .nav-item)", used)).toBe(".titlebar :is(.ui-icon-btn, .nav-item)");
  });

  it(":where() 只去掉失效备选，不展开（会改变优先级）", () => {
    expect(pruneSelector(":where(.icon-svg, .ui-icon-svg)", used)).toBe(":where(.ui-icon-svg)");
  });

  it(":not(.死类) 恒为真，可以删掉；:not 里的活类保留", () => {
    expect(pruneSelector(".nav-item:not(.selectable)", used)).toBe(".nav-item");
    expect(pruneSelector(".nav-item:not(.titlebar)", used)).toBe(".nav-item:not(.titlebar)");
  });

  it("任何必需类失效则整个选择器失效", () => {
    expect(pruneSelector(".rail-brand .ui-icon-svg", used)).toBeNull();
    expect(pruneSelector(".nav-item:has(> .rail-brand)", used)).toBeNull();
  });

  it("逗号拆分不切开括号与属性选择器里的逗号", () => {
    expect(splitSelectorList('.a:is(.b, .c), [data-x="1,2"] .d')).toEqual([".a:is(.b, .c)", '[data-x="1,2"] .d']);
  });

  it("解析保留原文选择器里的字符串，并进入 @media 分组", () => {
    const css = '/* 注释 { } */\n:root[data-render="low"] .nav-item { color: red; }\n@media (max-width: 751px) {\n  .rail-brand { display: none; }\n}\n';
    const rules = parseCssRules(css);
    expect(rules[0].raw).toBe(':root[data-render="low"] .nav-item');
    expect(rules[1].nested?.[0].selector).toBe(".rail-brand");
    expect([...deadClassesIn(css, tokens).keys()]).toEqual(["rail-brand"]);
  });

  it("行 ID 模板（key: `row-${i}`）不产生类名前缀，真正的类名模板仍然收集（R1-01）", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fg-"));
    try {
      const file = path.join(dir, "fixture.tsx");
      fs.writeFileSync(
        file,
        "const rows = xs.map((v, i) => ({ key: `row-${i}`, values: v }));\n" +
          "const cls = `ui-tone-${tone}`;\n" +
          'export const el = <div className="nav-item" />;\n',
      );
      const collected = collectClassTokens([file]);
      expect(isClassUsed("row-hover-actions", collected)).toBe(false);
      expect(isClassUsed("ui-tone-warn", collected)).toBe(true);
      expect(isClassUsed("nav-item", collected)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
