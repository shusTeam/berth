#!/usr/bin/env node
// 搬迁前端模块并改写全部相对导入（TS AST 定位模块说明符，不做文本猜测）。
//
// 用法（路径相对 frontend/）：
//   node scripts/move-modules.mjs src/ui/AuthCard.tsx=src/ui/overlays/AuthCard.tsx [更多 from=to ...] [--dry]
// 目标为目录时以 "/" 结尾，文件名保持不变：src/ui/useCopy.ts=src/ui/readouts/
// 覆盖 import/export from、动态 import()、vi.mock()/vi.importActual() 与 CSS 副作用导入；
// 改写后用 git mv 搬迁，保留历史。--dry 只打印改写计划。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const dry = args.includes("--dry");
const pairs = args.filter((a) => a.includes("="));
if (pairs.length === 0) {
  console.error("用法：move-modules.mjs <from>=<to> [...] [--dry]");
  process.exit(2);
}

const moves = new Map();
for (const pair of pairs) {
  const [fromRel, toRel] = pair.split("=");
  const from = path.resolve(rootDir, fromRel);
  if (!fs.existsSync(from) || fs.statSync(from).isDirectory()) {
    console.error(`源文件不存在或是目录：${fromRel}`);
    process.exit(2);
  }
  const to = toRel.endsWith("/") ? path.resolve(rootDir, toRel, path.basename(from)) : path.resolve(rootDir, toRel);
  if (fs.existsSync(to)) {
    console.error(`目标已存在：${toRel}`);
    process.exit(2);
  }
  moves.set(from, to);
}

const scanDirs = ["src", "e2e", "scripts"].map((d) => path.join(rootDir, d)).filter((d) => fs.existsSync(d));
function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mts|mjs)$/.test(ent.name)) out.push(full);
  }
  return out;
}

const resolveExts = ["", ".ts", ".tsx", ".mts", ".mjs", ".js", "/index.ts", "/index.tsx"];
function resolveSpecifier(importer, spec) {
  const base = path.resolve(path.dirname(importer), spec);
  for (const ext of resolveExts) {
    const cand = base + ext;
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return { file: cand, ext };
  }
  return null;
}

function toSpecifier(fromFile, targetFile, ext) {
  let target = targetFile;
  // 保留原写法：原来省略扩展名或 /index 的，新说明符同样省略。
  if (ext && target.endsWith(ext)) target = target.slice(0, -ext.length);
  let relPath = path.relative(path.dirname(fromFile), target).split(path.sep).join("/");
  if (!relPath.startsWith(".")) relPath = `./${relPath}`;
  return relPath;
}

function moduleSpecifiers(sf) {
  const found = [];
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push(node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
      const callee = node.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isViHelper =
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "vi" &&
        ["mock", "doMock", "importActual", "unmock"].includes(callee.name.text);
      if (isImport || isViHelper) found.push(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

let rewrites = 0;
for (const file of scanDirs.flatMap((d) => walk(d))) {
  const text = fs.readFileSync(file, "utf8");
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const newHome = moves.get(file) ?? file;
  const edits = [];
  for (const lit of moduleSpecifiers(sf)) {
    const spec = lit.text;
    if (!spec.startsWith(".")) continue;
    const resolved = resolveSpecifier(file, spec);
    if (!resolved) continue;
    const targetHome = moves.get(resolved.file) ?? resolved.file;
    if (newHome === file && targetHome === resolved.file) continue;
    const next = toSpecifier(newHome, targetHome, resolved.ext);
    if (next !== spec) edits.push({ start: lit.getStart(sf) + 1, end: lit.getEnd() - 1, next, spec });
  }
  if (edits.length === 0) continue;
  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.next + out.slice(e.end);
  rewrites += edits.length;
  const relName = path.relative(rootDir, file).split(path.sep).join("/");
  for (const e of edits) console.log(`${relName}: ${e.spec} -> ${e.next}`);
  if (!dry) fs.writeFileSync(file, out);
}

for (const [from, to] of moves) {
  const relFrom = path.relative(rootDir, from).split(path.sep).join("/");
  const relTo = path.relative(rootDir, to).split(path.sep).join("/");
  console.log(`move ${relFrom} -> ${relTo}`);
  if (dry) continue;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  execFileSync("git", ["mv", from, to], { cwd: rootDir, stdio: "inherit" });
}
console.log(`${dry ? "计划" : "完成"}：${moves.size} 个文件，${rewrites} 处导入改写`);
