#!/usr/bin/env node
// 把跨桶深导入改写为经桶 index 导入：import { X } from "../ui/overlays/AuthCard" → from "../ui/overlays"。
// 先核对 index 确实导出了全部名字（含 export * 递归），缺导出时报告并跳过，不猜测；
// 同一文件已有指向该 index 的同类导入（同为值导入或同为 type 导入、只含具名绑定）时合并为一条。
//
// 用法（在 frontend/ 下）：node scripts/fix-bucket-imports.mjs [--dry]
// 判定口径与 check-structure.mjs 的「跨桶引用只能经 index.ts」一致：gallery 与测试文件不改。
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { moduleExports, rel, resolveRelative, sourceFile, srcDir, walk } from "./lib/frontendGraph.mjs";

const dry = process.argv.includes("--dry");

function exportedNames(file) {
  const { values, types } = moduleExports(file);
  return new Set([...values, ...types]);
}

function bucketOf(relPath) {
  const m = /^ui\/([^/]+)\//.exec(relPath);
  return m ? m[1] : null;
}

function isExempt(name) {
  return name.startsWith("gallery/") || /\/Gallery\.tsx$/.test(name) || /\.test\.tsx?$/.test(name) || name.startsWith("test/");
}

function namedOnly(decl) {
  const clause = decl.importClause;
  return Boolean(clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings));
}

let rewrites = 0;
let skipped = 0;
for (const file of walk(srcDir, (f) => /\.(ts|tsx)$/.test(f) && !f.endsWith(".d.ts"))) {
  const name = rel(file);
  if (isExempt(name)) continue;
  const sf = sourceFile(file);
  const text = sf.getFullText();
  const decls = sf.statements.filter((s) => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier));
  const edits = [];
  const indexTargets = new Map(); // index 绝对路径 + typeOnly → 文件里原本就指向该 index 的导入声明
  const mergeInto = new Map(); // 原有 index 导入声明 → 合并后的具名绑定文本
  for (const decl of decls) {
    const target = resolveRelative(file, decl.moduleSpecifier.text);
    if (target && path.basename(target).startsWith("index.") && bucketOf(rel(target))) {
      indexTargets.set(`${target}|${Boolean(decl.importClause?.isTypeOnly)}`, decl);
    }
  }
  for (const decl of decls) {
    const spec = decl.moduleSpecifier.text;
    const target = resolveRelative(file, spec);
    if (!target) continue;
    const to = rel(target);
    const bucket = bucketOf(to);
    if (!bucket || name.startsWith(`ui/${bucket}/`) || path.basename(target).startsWith("index.")) continue;
    const indexFile = path.join(srcDir, "ui", bucket, "index.ts");
    if (!fs.existsSync(indexFile) || !namedOnly(decl)) {
      console.log(`跳过 ${name}: ${spec}（无 index 或非具名导入）`);
      skipped++;
      continue;
    }
    const exported = exportedNames(indexFile);
    const elements = decl.importClause.namedBindings.elements;
    const missing = elements.map((el) => (el.propertyName ?? el.name).text).filter((n) => !exported.has(n));
    if (missing.length) {
      console.log(`跳过 ${name}: ${spec}（ui/${bucket}/index.ts 未导出 ${missing.join(", ")}）`);
      skipped++;
      continue;
    }
    let indexSpec = path.relative(path.dirname(file), path.dirname(indexFile)).split(path.sep).join("/");
    if (!indexSpec.startsWith(".")) indexSpec = `./${indexSpec}`;
    const typeOnly = Boolean(decl.importClause.isTypeOnly);
    const existing = indexTargets.get(`${indexFile}|${typeOnly}`);
    if (existing && namedOnly(existing)) {
      // 并入文件里原本就指向该 index 的导入；多条深导入并入同一条时累积，最后一次生成。
      const acc = mergeInto.get(existing) ?? existing.importClause.namedBindings.elements.map((el) => el.getText(sf));
      acc.push(...elements.map((el) => el.getText(sf)));
      mergeInto.set(existing, acc);
      let end = decl.getEnd();
      if (text.charCodeAt(end) === 13) end++; // CR
      if (text.charCodeAt(end) === 10) end++; // LF
      edits.push({ start: decl.getStart(sf), end, next: "" });
    } else {
      edits.push({ start: decl.moduleSpecifier.getStart(sf) + 1, end: decl.moduleSpecifier.getEnd() - 1, next: indexSpec });
    }
    console.log(`${name}: ${spec} -> ${indexSpec}`);
    rewrites++;
  }
  for (const [existing, acc] of mergeInto) {
    const typeKw = existing.importClause.isTypeOnly ? "type " : "";
    edits.push({
      start: existing.getStart(sf),
      end: existing.getEnd(),
      next: `import ${typeKw}{ ${[...new Set(acc)].join(", ")} } from "${existing.moduleSpecifier.text}";`,
    });
  }
  if (edits.length === 0) continue;
  const ordered = edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of ordered) out = out.slice(0, e.start) + e.next + out.slice(e.end);
  if (!dry) fs.writeFileSync(file, out);
}
console.log(`${dry ? "计划" : "完成"}：${rewrites} 处改写，${skipped} 处跳过`);
if (skipped > 0) process.exitCode = 1;
