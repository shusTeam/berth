// 前端结构门禁（ADR 0055）：文件行数、原生控件、内联样式、五层依赖、跨桶 index、入口可达性、
// 死 CSS 类与工作区样式纯净度。判定口径与 prune-dead-css.mjs 共用 scripts/lib/frontendGraph.mjs。
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  collectClassTokens,
  deadClassesIn,
  moduleExports,
  moduleSpecifiers,
  parseCssRules,
  reachableFrom,
  rel,
  resolveRelative,
  sourceFile,
  srcDir,
  walk,
} from "./lib/frontendGraph.mjs";

const nativeTags = new Set(["table", "button", "select", "input", "textarea", "details"]);
const workspacePrefixRe = /\.(?:hs|mc|pj|sp|ev|set|plg|act)-[a-zA-Z0-9-]+/;

/**
 * 原生控件的唯一封装文件：每种原生标签只允许出现在对应底座里，其余代码（含 ui/ 其他组件）一律组合这些底座。
 * "role=button" 只给 ListRow：整行可激活且内含次级按钮，不能嵌套原生 button。
 */
const NATIVE_CONTROL_OWNERS = new Map([
  ["ui/buttons/Pressable.tsx", new Set(["button"])],
  ["ui/buttons/ActionButton.tsx", new Set(["button"])],
  ["ui/buttons/IconButton.tsx", new Set(["button"])],
  ["ui/form/fields.tsx", new Set(["input", "textarea"])],
  ["ui/form/pickers.tsx", new Set(["input"])],
  ["ui/form/ColorSwatchPicker.tsx", new Set(["input"])],
  ["ui/data/ListRow.tsx", new Set(["role=button"])],
]);

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function propertyNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression)) return name.expression.text;
  return "";
}

function customPropertiesOnly(obj) {
  return obj.properties.every((prop) => ts.isPropertyAssignment(prop) && propertyNameText(prop.name).startsWith("--"));
}

function isTest(name) {
  return /\.test\.tsx?$/.test(name) || name.startsWith("test/");
}

/** 组件演示页（gallery/ 与各桶 Gallery.tsx）只在开发入口加载，不参与分层。 */
function isGallery(name) {
  return name.startsWith("gallery/") || /\/Gallery\.tsx$/.test(name);
}

/**
 * 五层单向依赖：tokens/i18n/api → ui → state → features → workspaces → app/入口。
 * 返回模块所属层；跨层只能向下依赖。
 */
function layerOf(name) {
  if (name.startsWith("ui/tokens/")) return { area: "tokens", rank: 0 };
  if (name.startsWith("i18n/")) return { area: "i18n", rank: 0 };
  if (name.startsWith("api/")) return { area: "api", rank: 0 };
  if (name.startsWith("ui/")) return { area: "ui", rank: 1, bucket: name.split("/")[1] };
  if (name.startsWith("state/")) return { area: "state", rank: 2 };
  if (name.startsWith("features/")) return { area: "features", rank: 3 };
  if (name.startsWith("workspaces/")) return { area: "workspaces", rank: 4, workspace: name.split("/")[1] };
  if (name.startsWith("styles/")) return { area: "styles", rank: 0 };
  return { area: "entry", rank: 9 };
}

function checkDependency(from, to, typeOnly) {
  const a = layerOf(from);
  const b = layerOf(to);
  if (a.area === "entry" || isTest(from) || isGallery(from)) return null;
  if (b.area === "styles") return null;
  if (a.area === "workspaces" && b.area === "workspaces" && a.workspace !== b.workspace) {
    return `工作区 ${a.workspace} 不能引用工作区 ${b.workspace}；共享的业务件放 features/`;
  }
  // 只导入类型不产生运行时耦合（如界面层取状态层的子页签联合类型），不受层级方向约束。
  if (b.rank > a.rank && !typeOnly) {
    return `${a.area} 层不能依赖上层 ${b.area}（${to}）`;
  }
  if (a.area === "ui" && b.area === "ui" && a.bucket !== b.bucket) {
    if (to !== `ui/${b.bucket}/index.ts`) return `跨桶引用 ui/${b.bucket} 只能经 index.ts（当前指向 ${to}）`;
  }
  return null;
}

function crossBucketDeepImport(from, to) {
  if (!to.startsWith("ui/") || isGallery(from) || isTest(from)) return null;
  const bucket = to.split("/")[1];
  if (from.startsWith(`ui/${bucket}/`)) return null;
  if (to === `ui/${bucket}/index.ts`) return null;
  if (from.startsWith("ui/")) return null; // ui 内部跨桶由 checkDependency 报告
  return `引用 ui/${bucket} 只能经 index.ts（当前指向 ${to}）`;
}

const errors = [];
const tsFiles = walk(srcDir, (file) => /\.(ts|tsx)$/.test(file) && !file.endsWith(".d.ts"));
const cssFiles = walk(srcDir, (file) => file.endsWith(".css"));

for (const file of tsFiles) {
  const name = rel(file);
  const sf = sourceFile(file);
  const lineCount = sf.getLineStarts().length;
  if (!name.startsWith("api/") && lineCount > 600) errors.push(`${name}: ${lineCount} 行，超过 600 行上限`);
  if (name.startsWith("charts/")) {
    errors.push(`${name}: charts/ 已废弃移除，图表与数据可视化请按归属放 ui/ 或对应工作区`);
  }

  for (const { spec, node, typeOnly } of moduleSpecifiers(sf)) {
    const target = resolveRelative(file, spec);
    if (!target || !target.startsWith(srcDir)) continue;
    const to = rel(target);
    const problem = checkDependency(name, to, typeOnly) ?? crossBucketDeepImport(name, to);
    if (problem) errors.push(`${name}:${lineOf(sf, node)} ${problem}`);
  }

  if (!file.endsWith(".tsx") || isTest(name) || isGallery(name)) continue;
  const allowedNative = NATIVE_CONTROL_OWNERS.get(name) ?? new Set();
  // 内联 style 规则只管页面代码；ui/ 原语自己负责按数据计算的几何（图标路径、进度、虚拟滚动偏移）。
  const checkInlineStyle = !name.startsWith("ui/");
  const visit = (node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ts.isIdentifier(node.tagName)) {
      const tag = node.tagName.text;
      if (nativeTags.has(tag) && !allowedNative.has(tag)) {
        errors.push(`${name}:${lineOf(sf, node)} 原生 <${tag}> 请改用公共组件（button 用 Pressable/ActionButton/IconButton）`);
      }
    }
    if (ts.isJsxAttribute(node) && node.name.text === "role" && node.initializer && !allowedNative.has("role=button")) {
      const init = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (init && ts.isStringLiteral(init) && init.text === "button") {
        errors.push(`${name}:${lineOf(sf, node)} 禁止手写 role="button"，请改用 ui/buttons 的 Pressable 或 ActionButton/IconButton/ListRow`);
      }
    }
    if (checkInlineStyle && ts.isJsxAttribute(node) && node.name.text === "style" && node.initializer && ts.isJsxExpression(node.initializer)) {
      const expr = node.initializer.expression;
      if (expr && ts.isObjectLiteralExpression(expr) && !customPropertiesOnly(expr)) {
        errors.push(`${name}:${lineOf(sf, node)} 禁止内联 style 普通属性；只允许 "--xxx" CSS 自定义属性`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

// ===== 入口可达性：没有任何入口引用的文件就是死文件 =====
// COMPONENT_CATALOG.ts 的消费者是本门禁（下方目录与导出对账），不经界面入口加载。
const CATALOG_FILE = path.join(srcDir, "ui", "COMPONENT_CATALOG.ts");
const entries = tsFiles.filter((file) => {
  const name = rel(file);
  return name === "main.tsx" || isTest(name);
});
const reachable = reachableFrom([...entries, CATALOG_FILE]);
for (const file of [...tsFiles, ...cssFiles]) {
  if (!reachable.has(file)) errors.push(`${rel(file)}: 入口不可达的死文件，删除或接入正式入口`);
}

// ===== 组件目录与桶导出对账：每个公共组件/钩子都登记，目录里没有已删除的名字 =====
{
  const sf = sourceFile(CATALOG_FILE);
  const catalog = new Map();
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && ts.isArrayLiteralExpression(node.initializer)) {
      const bucket = propertyNameText(node.name);
      catalog.set(
        bucket,
        node.initializer.elements.filter(ts.isStringLiteral).map((el) => el.text),
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const [bucket, listed] of catalog) {
    const indexFile = path.join(srcDir, "ui", bucket, "index.ts");
    if (!fs.existsSync(indexFile)) {
      errors.push(`ui/COMPONENT_CATALOG.ts: 登记了不存在的桶 ui/${bucket}`);
      continue;
    }
    const exported = [...moduleExports(indexFile).values].filter((n) => /^(?:[A-Z]|use[A-Z])/.test(n) && !/^[A-Z0-9_]+$/.test(n));
    for (const n of listed) {
      if (!exported.includes(n)) errors.push(`ui/COMPONENT_CATALOG.ts: ${bucket}.${n} 不是 ui/${bucket}/index.ts 的导出，删除登记或补导出`);
    }
    for (const n of exported) {
      if (!listed.includes(n)) errors.push(`ui/${bucket}/index.ts: 公共组件 ${n} 未登记到 COMPONENT_CATALOG.ts 的 ${bucket}`);
    }
  }
}

// ===== 样式：工作区前缀归属、死类、纯净度 =====
const tokens = collectClassTokens(tsFiles);
for (const file of cssFiles) {
  const name = rel(file);
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const isWs = name.startsWith("styles/ws-");

  if (name.startsWith("styles/") && !isWs) {
    lines.forEach((line, idx) => {
      const match = line.match(workspacePrefixRe);
      if (match) errors.push(`${name}:${idx + 1} 工作区前缀类 ${match[0]} 只能出现在对应 ws-*.css`);
    });
  }

  for (const [cls, line] of deadClassesIn(text, tokens)) {
    errors.push(`${name}:${line} 类 .${cls} 没有任何组件使用；运行 node scripts/prune-dead-css.mjs --write 清理`);
  }

  const visitRules = (rules) => {
    for (const rule of rules) {
      if (rule.nested) {
        visitRules(rule.nested);
        continue;
      }
      const body = text.slice(rule.bodyStart, rule.end - 1);
      const selectorOffset = rule.start + Math.max(0, text.slice(rule.start, rule.bodyStart).search(/\S/));
      const line = text.slice(0, selectorOffset).split("\n").length;
      if (/cursor\s*:\s*pointer/.test(body)) {
        const anchorsOnly = rule.selector.split(",").every((s) => /(^|[\s>+~])a(\[|:|$)/.test(s.trim()));
        if (!anchorsOnly) errors.push(`${name}:${line} 桌面端只给超链接用 cursor: pointer，其余可点区域保持默认指针`);
      }
      if (isWs) {
        for (const m of body.matchAll(/box-shadow\s*:\s*([^;]+)/g)) {
          const value = m[1].trim();
          if (!/^(none|inset\b.*|var\(--mat-shadow-floating\)|var\(--mat-shadow-inset\))$/.test(value)) {
            errors.push(`${name}:${line} 工作区样式的 box-shadow 只允许 none、inset 与 --mat-shadow-floating（当前 ${value}）`);
          }
        }
        if (/var\(--radius-(lg|xl)\)/.test(body)) {
          errors.push(`${name}:${line} 工作区样式禁用 --radius-lg/xl，页面容器用 --radius-md 及以下`);
        }
      }
    }
  };
  visitRules(parseCssRules(text));
}

if (errors.length) {
  console.error(`前端结构规范检查未通过（${errors.length} 项）：\n` + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log(`check-structure passed: ${tsFiles.length} TypeScript files and ${cssFiles.length} stylesheets verified.`);
