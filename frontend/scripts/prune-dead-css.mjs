#!/usr/bin/env node
// 清理没有任何组件使用的 CSS 规则，判定与 check-structure.mjs 的「死 CSS 类」完全一致（scripts/lib/frontendGraph.mjs）。
// 规则的每个逗号选择器都引用了死类时删除整条规则（连同紧贴其上的说明注释）；
// 只有部分选择器失效时只删这些选择器；分组（@media 等）被清空时一并删除。
//
// 用法（在 frontend/ 下）：node scripts/prune-dead-css.mjs [--write]
// 不带 --write 只打印计划。
import fs from "node:fs";
import {
  collectClassTokens,
  isClassUsed,
  parseCssRules,
  pruneSelector,
  rel,
  splitSelectorList,
  srcDir,
  walk,
} from "./lib/frontendGraph.mjs";

const write = process.argv.includes("--write");
const tsFiles = walk(srcDir, (f) => /\.(ts|tsx)$/.test(f) && !f.endsWith(".d.ts"));
const tokens = collectClassTokens(tsFiles);

const isUsed = (c) => isClassUsed(c, tokens);

/** 规则前缀区（上一条规则结束到选择器开头）里紧贴选择器的注释起点；没有则返回选择器起点。 */
function removalStart(text, rule) {
  const prefix = text.slice(rule.start, rule.bodyStart);
  const selOffset = rule.start + prefix.search(/\S/);
  const lead = text.slice(rule.start, selOffset);
  const m = /\/\*[\s\S]*?\*\/[ \t]*\r?\n?[ \t]*$/.exec(lead);
  let start = m ? rule.start + m.index : selOffset;
  while (start > 0 && (text[start - 1] === " " || text[start - 1] === "\t")) start--;
  return start;
}

function removalEnd(text, rule) {
  let end = rule.end;
  while (text[end] === " " || text[end] === "\t") end++;
  if (text.charCodeAt(end) === 13) end++;
  if (text.charCodeAt(end) === 10) end++;
  return end;
}

let removedRules = 0;
let trimmedSelectors = 0;
const cssFiles = walk(srcDir, (f) => f.endsWith(".css"));
for (const file of cssFiles) {
  const text = fs.readFileSync(file, "utf8");
  const edits = [];
  const report = [];

  /** 处理一组规则，返回这组里是否还有存活的规则。 */
  const visit = (rules) => {
    let anyAlive = false;
    for (const rule of rules) {
      if (rule.nested) {
        const mark = edits.length;
        const reportMark = report.length;
        const alive = visit(rule.nested);
        if (!alive && rule.nested.length > 0) {
          // 整组删除时丢弃组内逐条编辑，避免重叠区间。
          edits.length = mark;
          report.length = reportMark;
          edits.push({ start: removalStart(text, rule), end: removalEnd(text, rule), next: "" });
          report.push(`删除空分组 ${rule.selector}`);
        } else anyAlive = true;
        continue;
      }
      if (rule.selector.startsWith("@") || rule.selector === "") {
        anyAlive = true;
        continue;
      }
      const parts = splitSelectorList(rule.raw);
      const pruned = parts.map((p) => pruneSelector(p, isUsed));
      const kept = pruned.filter((p) => p !== null);
      if (pruned.every((p, idx) => p === parts[idx])) {
        anyAlive = true;
        continue;
      }
      if (kept.length === 0) {
        edits.push({ start: removalStart(text, rule), end: removalEnd(text, rule), next: "" });
        report.push(`删除规则 ${rule.raw.replace(/\s+/g, " ")}`);
        removedRules++;
        continue;
      }
      const prefix = text.slice(rule.start, rule.bodyStart);
      const selStart = rule.start + prefix.search(/\S/);
      const indent = text.slice(text.lastIndexOf("\n", selStart) + 1, selStart);
      edits.push({ start: selStart, end: rule.bodyStart - 1, next: `${kept.join(`,\n${indent}`)} ` });
      report.push(`精简选择器 ${parts.filter((p, idx) => pruned[idx] !== p).join(" | ")}`);
      trimmedSelectors += parts.filter((p, idx) => pruned[idx] !== p).length;
      anyAlive = true;
    }
    return anyAlive;
  };
  visit(parseCssRules(text));
  if (edits.length === 0) continue;

  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.next + out.slice(e.end);
  out = out.replace(/(\r?\n){3,}/g, (m) => (m.includes("\r") ? "\r\n\r\n" : "\n\n"));
  console.log(`${rel(file)}:\n  ${report.join("\n  ")}`);
  if (write) fs.writeFileSync(file, out);
}
console.log(`${write ? "完成" : "计划"}：删除 ${removedRules} 条规则，精简 ${trimmedSelectors} 个选择器${write ? "" : "（加 --write 执行）"}`);
