// 前端源码图：模块导入图（入口可达性）与 CSS 类用量。
// check-structure.mjs（门禁）与 prune-dead-css.mjs（清理）共用同一套判定，避免两处口径漂移。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const srcDir = path.join(rootDir, "src");

export function walk(dir, filter, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, filter, out);
    else if (filter(full)) out.push(full);
  }
  return out;
}

export function rel(file) {
  return path.relative(srcDir, file).split(path.sep).join("/");
}

const sourceCache = new Map();
export function sourceFile(file) {
  let sf = sourceCache.get(file);
  if (!sf) {
    const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, kind);
    sourceCache.set(file, sf);
  }
  return sf;
}

/** 文件里所有模块说明符：import/export from、动态 import()、vi.mock 系列。返回 { spec, node, typeOnly }。 */
export function moduleSpecifiers(sf) {
  const found = [];
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly = ts.isImportDeclaration(node) ? Boolean(node.importClause?.isTypeOnly) : Boolean(node.isTypeOnly);
      found.push({ spec: node.moduleSpecifier.text, node: node.moduleSpecifier, typeOnly });
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
      const callee = node.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isViHelper =
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "vi" &&
        ["mock", "doMock", "importActual", "unmock"].includes(callee.name.text);
      if (isImport || isViHelper) found.push({ spec: node.arguments[0].text, node: node.arguments[0], typeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const resolveExts = ["", ".ts", ".tsx", ".mts", ".mjs", ".js", ".css", "/index.ts", "/index.tsx"];
export function resolveRelative(importer, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(importer), spec);
  for (const ext of resolveExts) {
    const cand = path.normalize(base + ext);
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  return null;
}

function cssImports(file) {
  const text = fs.readFileSync(file, "utf8");
  const out = [];
  for (const m of text.matchAll(/@import\s+(?:url\()?["']([^"']+)["']/g)) {
    const target = resolveRelative(file, m[1]);
    if (target) out.push(target);
  }
  return out;
}

/** 从入口出发沿相对导入（含 CSS @import）可达的全部文件。 */
export function reachableFrom(entries) {
  const seen = new Set();
  const stack = [...entries];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith(".css")) {
      stack.push(...cssImports(file));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(file)) continue;
    for (const { spec } of moduleSpecifiers(sourceFile(file))) {
      const target = resolveRelative(file, spec);
      if (target) stack.push(target);
    }
  }
  return seen;
}

// ===== CSS 类用量 =====

/** 第三方库或运行时注入的类名前缀：由库自身生成，不出现在本仓 TS 字面量里。 */
export const EXTERNAL_CLASS_PREFIXES = ["xterm"];

const ID_PROP_RE = /^(key|id|htmlFor|ref)$|(Id|Key|ID)$/;
const ID_CALL_RE = /(RowId|getKey|keyOf|getId)$/i;
// 只穿透表达式包装层（三元、拼接、数组、括号等），到达直接容器才判定标识位。
const WRAPPER_KINDS = new Set([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.BinaryExpression,
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.TemplateExpression,
  ts.SyntaxKind.TemplateSpan,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.NonNullExpression,
]);

/**
 * 字符串字面量是否可能产生类名。直接落在标识位（key、id、*Id、*Key、htmlFor、ref）上的，
 * 或作为行 ID 工厂（*RowId、getKey 等）的参数时，只是标识符，不收集前缀（R1-01）。
 * 其余位置照常收集：宁可多收，也不漏收导致误删仍在用的样式。
 */
export function isClassContext(node) {
  let child = node;
  for (let cur = node.parent; cur && !ts.isSourceFile(cur); child = cur, cur = cur.parent) {
    if (WRAPPER_KINDS.has(cur.kind)) continue;
    if (ts.isCallExpression(cur)) {
      if (!cur.arguments.includes(child)) return true;
      const callee = cur.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      return !ID_CALL_RE.test(name);
    }
    if (ts.isPropertyAssignment(cur) || ts.isJsxAttribute(cur) || ts.isPropertyDeclaration(cur) || ts.isVariableDeclaration(cur)) {
      const named = cur.name && ts.isIdentifier(cur.name) ? cur.name.text : "";
      return !ID_PROP_RE.test(named);
    }
    return true;
  }
  return true;
}

/**
 * TS 源码里出现过的类名记号：字符串字面量与模板片段按「非类名字符」切分，
 * 因此 className、选择器字符串（".ui-pressable"）与 HTML 片段（class="sp-chart-tip-title"）都能识别。
 * 模板片段末尾紧贴 `${` 的记号（如 `ui-tone-${tone}`）记为前缀，匹配所有以它开头的类；
 * 以 "-" 结尾的普通字面量（"ui-tone-" + tone）同样记为前缀。宁可漏报，不误报。
 */
export function collectClassTokens(tsFiles) {
  const exact = new Set();
  const prefixes = new Set();
  const splitRe = /[^A-Za-z0-9_-]+/;
  const addText = (text, beforeSubstitution, classContext) => {
    const parts = text.split(splitRe);
    parts.forEach((p, i) => {
      if (!p) return;
      const touchesSubstitution = beforeSubstitution && i === parts.length - 1;
      if (p.endsWith("-") || touchesSubstitution) {
        // 前缀只在产生类名的位置收集：行 ID、键名等 `row-${i}` 不得让同名前缀的死类判活。
        if (classContext) prefixes.add(p);
      } else exact.add(p);
    });
  };
  for (const file of tsFiles) {
    const visit = (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) addText(node.text, false, isClassContext(node));
      else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) addText(node.text, true, isClassContext(node));
      else if (ts.isTemplateTail(node)) addText(node.text, false, isClassContext(node));
      ts.forEachChild(node, visit);
    };
    visit(sourceFile(file));
  }
  return { exact, prefixes: [...prefixes].filter((p) => p.length >= 3) };
}

export function isClassUsed(name, tokens) {
  if (tokens.exact.has(name)) return true;
  if (EXTERNAL_CLASS_PREFIXES.some((p) => name.startsWith(p))) return true;
  return tokens.prefixes.some((p) => name.startsWith(p));
}

/** 去掉注释与字符串，保留偏移，便于按位置报告行号。 */
function stripCss(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(["'])(?:\\.|(?!\1).)*\1/g, (m) => m.replace(/[^\n]/g, " "));
}

/**
 * 把 CSS 解析成规则块（递归进入 @media/@supports/@container 等分组）。
 * 每块 { selector, start, end, bodyStart, nested }，start/end 为原文偏移（end 含右花括号）。
 */
export function parseCssRules(text) {
  const clean = stripCss(text);
  const parse = (from, to) => {
    const rules = [];
    let i = from;
    let selStart = from;
    while (i < to) {
      const ch = clean[i];
      if (ch === ";" ) {
        selStart = i + 1;
      } else if (ch === "{") {
        let depth = 1;
        let j = i + 1;
        while (j < to && depth > 0) {
          if (clean[j] === "{") depth++;
          else if (clean[j] === "}") depth--;
          j++;
        }
        const selector = clean.slice(selStart, i).trim();
        // raw 保留原文里的字符串（如 [data-render="low"]），只去掉注释，用于改写选择器。
        const raw = text.slice(selStart, i).replace(/\/\*[\s\S]*?\*\//g, "").trim();
        const rule = { selector, raw, start: selStart, end: j, bodyStart: i + 1, nested: null };
        if (selector.startsWith("@") && !/^@(font-face|keyframes|-webkit-keyframes|property|page)\b/.test(selector)) {
          rule.nested = parse(i + 1, j - 1);
        }
        rules.push(rule);
        i = j;
        selStart = j;
        continue;
      } else if (ch === "}") {
        selStart = i + 1;
      }
      i++;
    }
    return rules;
  };
  return parse(0, clean.length);
}

/** 选择器里「必须存在」的类：:is()/:where() 是或关系、:not() 不要求存在，均不计入，交给 selectorAlive 判定。 */
export function selectorClasses(selector) {
  const flat = stripPseudoGroups(selector, () => "");
  return [...flat.matchAll(/\.(-?[_a-zA-Z][_a-zA-Z0-9-]*)/g)].map((m) => m[1]);
}

/** 所有出现的类（含 :is/:where/:not/:has 参数内），用于逐类报告。 */
export function allSelectorClasses(selector) {
  return [...selector.matchAll(/\.(-?[_a-zA-Z][_a-zA-Z0-9-]*)/g)].map((m) => m[1]);
}

const PSEUDO_GROUP_RE = /:(is|where|not|has)\(/g;

/** 把选择器里的 :is()/:where()/:not()/:has() 参数组交给 replacer 处理（支持一层括号嵌套）。 */
function stripPseudoGroups(selector, replacer) {
  let out = "";
  let last = 0;
  PSEUDO_GROUP_RE.lastIndex = 0;
  for (let m = PSEUDO_GROUP_RE.exec(selector); m; m = PSEUDO_GROUP_RE.exec(selector)) {
    let depth = 1;
    let k = m.index + m[0].length;
    while (k < selector.length && depth > 0) {
      if (selector[k] === "(") depth++;
      else if (selector[k] === ")") depth--;
      k++;
    }
    const inner = selector.slice(m.index + m[0].length, k - 1);
    out += selector.slice(last, m.index) + replacer(m[1], inner, selector.slice(m.index, k));
    last = k;
    PSEUDO_GROUP_RE.lastIndex = k;
  }
  return out + selector.slice(last);
}

/**
 * 精简单个选择器：:is()/:where() 去掉失效的备选，全部失效则整个选择器失效；
 * :has() 的参数全部失效时选择器失效；:not() 不影响存活。返回精简后的选择器，失效返回 null。
 */
export function pruneSelector(selector, isUsed) {
  let dead = false;
  const rewritten = stripPseudoGroups(selector, (kind, inner, whole) => {
    const options = splitSelectorList(inner);
    const kept = options.map((o) => pruneSelector(o, isUsed)).filter((o) => o !== null);
    if (kind === "not") {
      // :not(.死类) 恒为真：去掉失效备选，全部失效时整个 :not() 可删。
      if (kept.length === options.length) return whole;
      return kept.length === 0 ? "" : `:not(${kept.join(", ")})`;
    }
    if (kept.length === 0) {
      dead = true;
      return whole;
    }
    if (kind === "has") return whole;
    // 只剩一个不含组合符的复合选择器时，:is(x) 与 x 等价（优先级相同）；:where 会清零优先级，保留。
    if (kind === "is" && kept.length === 1 && !/[\s>+~]/.test(kept[0])) return kept[0];
    return kept.length === options.length ? whole : `:${kind}(${kept.join(", ")})`;
  });
  if (dead) return null;
  const result = rewritten.trim() || "*";
  return selectorClasses(result).every(isUsed) ? result : null;
}

/** 选择器列表中按逗号拆分后，每一项是否因引用了未使用的类而永远不会命中。 */
export function splitSelectorList(selector) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of selector) {
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** 扫描一份 CSS，返回未使用的类及其首次出现的行号。 */
export function deadClassesIn(text, tokens) {
  const dead = new Map();
  const lineOf = (offset) => text.slice(0, offset).split("\n").length;
  const visitRules = (rules) => {
    for (const rule of rules) {
      if (rule.nested) {
        visitRules(rule.nested);
        continue;
      }
      if (rule.selector.startsWith("@")) continue;
      for (const name of allSelectorClasses(rule.selector)) {
        if (!isClassUsed(name, tokens) && !dead.has(name)) dead.set(name, lineOf(rule.start + (rule.selector.length ? text.slice(rule.start).search(/\S/) : 0)));
      }
    }
  };
  visitRules(parseCssRules(text));
  return dead;
}

// ===== 模块导出 =====

const exportCache = new Map();
/** 模块的运行时导出名（values）与类型导出名（types），递归展开 export *。 */
export function moduleExports(file) {
  if (exportCache.has(file)) return exportCache.get(file);
  const result = { values: new Set(), types: new Set() };
  exportCache.set(file, result);
  const sf = sourceFile(file);
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          (stmt.isTypeOnly || el.isTypeOnly ? result.types : result.values).add(el.name.text);
        }
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolveRelative(file, stmt.moduleSpecifier.text);
        if (target) {
          const inner = moduleExports(target);
          for (const n of inner.values) result.values.add(n);
          for (const n of inner.types) result.types.add(n);
        }
      }
      continue;
    }
    const exported = ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) if (ts.isIdentifier(d.name)) result.values.add(d.name.text);
    } else if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
      result.types.add(stmt.name.text);
    } else if ("name" in stmt && stmt.name && ts.isIdentifier(stmt.name)) {
      result.values.add(stmt.name.text);
    }
  }
  return result;
}
