import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(rootDir, "src");
const messagesDir = path.join(srcDir, "i18n", "messages");
const CJK_RE = /[\u4e00-\u9fff]/;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

function extractPlaceholders(text) {
  const out = new Set();
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    out.add(m[1]);
  }
  return Array.from(out).sort();
}

function readObjectExport(sf, exportName) {
  const map = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== exportName || !decl.initializer) continue;
      let expr = decl.initializer;
      while (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) {
        expr = expr.expression;
      }
      if (!ts.isObjectLiteralExpression(expr)) continue;
      for (const prop of expr.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        let keyName = "";
        if (ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name) || ts.isIdentifier(prop.name)) {
          keyName = prop.name.text;
        }
        if (!keyName) continue;
        let valExpr = prop.initializer;
        if (ts.isStringLiteral(valExpr) || ts.isNoSubstitutionTemplateLiteral(valExpr)) {
          map.set(keyName, valExpr.text);
        }
      }
    }
  }
  return map;
}

const errors = [];
const allKeys = new Map();
const domainFiles = fs
  .readdirSync(messagesDir, { withFileTypes: true })
  .filter((ent) => ent.isFile() && ent.name.endsWith(".ts") && ent.name !== "index.ts")
  .map((ent) => path.join(messagesDir, ent.name))
  .sort();

for (const file of domainFiles) {
  const rel = path.relative(rootDir, file);
  const raw = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const zhMap = readObjectExport(sf, "zh");
  const enMap = readObjectExport(sf, "en");

  for (const [k, zhVal] of zhMap.entries()) {
    if (allKeys.has(k)) {
      errors.push(`${rel}: duplicate i18n key "${k}" (already defined in ${allKeys.get(k)})`);
    } else {
      allKeys.set(k, rel);
    }
    if (!zhVal.trim()) {
      errors.push(`${rel}: empty zh translation for "${k}"`);
    }
    if (!enMap.has(k)) {
      errors.push(`${rel}: missing en translation for "${k}"`);
      continue;
    }
    const enVal = enMap.get(k);
    if (!enVal.trim()) {
      errors.push(`${rel}: empty en translation for "${k}"`);
    }
    const zhParams = extractPlaceholders(zhVal).join(",");
    const enParams = extractPlaceholders(enVal).join(",");
    if (zhParams !== enParams) {
      errors.push(`${rel}: placeholder mismatch for "${k}" (zh: [${zhParams}] vs en: [${enParams}])`);
    }
  }

  for (const k of enMap.keys()) {
    if (!zhMap.has(k)) {
      errors.push(`${rel}: extra en key "${k}" missing in zh`);
    }
  }
}

function walkSource(dir) {
  const out = [];
  const skipDirs = new Set([
    path.resolve(path.join(srcDir, "i18n")),
    path.resolve(path.join(srcDir, "test")),
    path.resolve(path.join(srcDir, "gallery")),
  ]);
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (skipDirs.has(path.resolve(full))) continue;
      out.push(...walkSource(full));
    } else if (
      /\.(ts|tsx)$/.test(ent.name) &&
      ent.name !== "Gallery.tsx" &&
      !ent.name.endsWith(".test.ts") &&
      !ent.name.endsWith(".test.tsx") &&
      !ent.name.endsWith(".d.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

const args = process.argv.slice(2);
const targetFiles = args.length > 0 ? args.map((p) => path.resolve(rootDir, p)) : walkSource(srcDir);

function scanNodeStrings(file) {
  const rel = path.relative(rootDir, file);
  const raw = fs.readFileSync(file, "utf8");
  const lines = raw.split(/\r?\n/);
  const scriptKind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true, scriptKind);

  function visit(node) {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      const text = node.text ?? "";
      if (CJK_RE.test(text)) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const lineText = lines[pos.line] ?? "";
        if (!lineText.includes("i18n-ignore")) {
          const snippet = text.trim().replace(/\s+/g, " ").slice(0, 48);
          errors.push(`${rel}:${pos.line + 1}: hard-coded CJK text "${snippet}"`);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

for (const file of targetFiles) {
  if (fs.existsSync(file)) scanNodeStrings(file);
}

if (errors.length > 0) {
  console.error("i18n check failed:\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log(`check-i18n passed: ${allKeys.size} keys verified across ${domainFiles.length} catalogs and ${targetFiles.length} source files.`);
