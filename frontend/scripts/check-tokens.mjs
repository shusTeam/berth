import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(rootDir, "src");
const tokensFile = path.join(srcDir, "styles", "tokens.css");

function walk(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full));
    else if (/\.(css|ts|tsx)$/.test(ent.name) && !ent.name.endsWith(".test.ts") && !ent.name.endsWith(".test.tsx")) out.push(full);
  }
  return out;
}

const REMOVED_VARS = [
  "font-2xs", "font-xs", "font-sm", "font-md", "font-lg", "font-xl", "font-2xl",
  "wide-font-2xs", "wide-font-xs", "wide-font-sm", "wide-font-md", "device-code-font",
  "color-text-secondary", "color-border-strong", "color-border-subtle", "color-panel-subtle",
  "color-accent-text", "color-danger-text", "color-drift", "color-drift-text", "color-drift-soft",
  "color-warn-text", "color-ok-text", "color-pill", "color-pill-hover", "color-sunken", "color-raised",
  "color-rail", "color-mark", "color-seg-thumb", "color-specular", "color-glass",
  "color-hover", "color-active", "color-focus-ring", "color-on-accent", "color-win-close",
  "color-unknown", "color-info", "color-info-soft", "color-teal", "color-strip-dark", "color-strip-ink", "color-strip-chip",
  "activity-log-max-h", "activity-track-w", "att-icon-box", "db-preview-max-h", "db-side-w", "diff-max-h", "drawer-w",
  "font-body-step-wide", "font-display-step-wide", "font-heading-step-wide", "font-title-step-wide", "form-input-max-w",
  "git-diff-max-h", "git-graph-row-h", "git-wb-list-w-wide", "git-wb-side-w-wide", "kpi-min-w", "log-split-w",
  "mat-bezel-bg", "mat-bezel-primary-bg", "mat-highlight-top", "mat-seg-thumb", "mat-shadow-bezel", "mat-shadow-primary",
  "mat-specular-soft", "mat-stripe-incomplete", "menu-min-w", "min-runtime-card-w", "palette-bezel-bottom", "palette-bezel-top",
  "palette-specular-soft", "plugin-tile-min-w", "right-pane-inspector-w", "right-pane-min-w", "sheet-wide-max-w",
  "sheet-workbench-max-w", "spark-h", "spark-sm-w", "ssh-tile-min-h", "ssh-vault-card-h", "storage-cat-icon",
  "task-vital-min-w", "tray-w", "wb-launcher-max-w", "wb-tab-h", "wb-tab-max-w", "wb-tabbar-h", "wide-side-w",
  "wide-space-gap", "wide-space-gap-sm", "wide-space-gutter", "z-popover",
];
const REMOVED_RE = new RegExp("--(" + REMOVED_VARS.join("|") + ")(?![a-zA-Z0-9-])");
const DISABLED_OPACITY_LITERAL = /opacity:\s*["']?0?\.(36|4|42|45|48)\b/;

const errors = [];
const tokensRaw = fs.readFileSync(tokensFile, "utf8");
const definedVars = new Set();
for (const m of tokensRaw.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
  definedVars.add(m[1]);
}

// 1. 校验 tokens.css 中所有定义的 px 尺寸必须为奇数（0px 除外）
const tokenLines = tokensRaw.split(/\r?\n/);
tokenLines.forEach((line, idx) => {
  if (line.trim().startsWith("/*")) return;
  for (const m of line.matchAll(/(?<![0-9.])([0-9]+)px\b/g)) {
    const val = Number(m[1]);
    if (val > 0 && val % 2 === 0) {
      errors.push(`tokens.css:${idx + 1} 发现偶数像素刻度 ${val}px（规范要求写死尺寸一律使用奇数刻度）`);
    }
  }
});

// 2. 扫描业务与组件文件：禁止 !important、禁止直接引用 --palette-*、禁止未定义变量、CSS 中禁止写死色值与偶数 px
for (const file of walk(srcDir)) {
  const rel = path.relative(srcDir, file);
  const raw = fs.readFileSync(file, "utf8");
  const lines = raw.split(/\r?\n/);
  if (/^(?:(?:App|main)\.tsx|workspaces[\\/].*\.tsx)$/.test(rel)) {
    lines.forEach((line, idx) => {
      if (/<(?:input|textarea)\b|className=["'](?:inline-confirm-row|toast-pill|feedback-banner|verify-code)(?:[ "'-]|$)/.test(line)) {
        errors.push(`${rel}:${idx + 1} 请复用公共输入、确认、反馈或验证码组件`);
      }
      if (/className=["'](?:empty-state|command-palette-empty)(?:[ "']|$)/.test(line)) {
        errors.push(`${rel}:${idx + 1} 空态请用 EmptyState，加载中请用 SkeletonRows / InlineActivity`);
      }
    });
  }


  for (const m of raw.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
    if (!definedVars.has(m[1])) {
      errors.push(`${rel} 引用了未定义的 CSS 变量 ${m[1]}`);
    }
  }

  if (path.resolve(file) === path.resolve(tokensFile)) continue;

  lines.forEach((line, idx) => {
    if (line.includes("!important")) {
      errors.push(`${rel}:${idx + 1} 禁止使用 !important`);
    }
    if (line.includes("--palette-")) {
      errors.push(`${rel}:${idx + 1} 组件层禁止直接引用色板层变量 --palette-*，请使用语义层或材质层变量`);
    }
    if (/\bas\s+unknown\b/.test(line)) {
      errors.push(`${rel}:${idx + 1} 禁止使用 as unknown 掩盖类型`);
    }
    if (REMOVED_RE.test(line)) {
      errors.push(`${rel}:${idx + 1} 引用了已删除的变量 ${line.match(REMOVED_RE)[0]}，请改用收敛后的变量`);
    }
    if (DISABLED_OPACITY_LITERAL.test(line)) {
      errors.push(`${rel}:${idx + 1} 禁止写死禁用/弱化透明度，请使用 var(--opacity-disabled) 或 var(--opacity-dim)`);
    }
    if (/\bscale\(0?\.9[78]\)/.test(line)) {
      errors.push(`${rel}:${idx + 1} 禁止写死按压缩放，请使用 var(--scale-press)`);
    }
    if (/\bfont-?[wW]eight\s*[:=]\s*["']?[0-9]{3}\b/.test(line) && !rel.endsWith("designTokens.ts")) {
      errors.push(`${rel}:${idx + 1} 禁止写死字重数字，请使用 --weight-regular / --weight-strong（画布图表用 FONT_WEIGHT）`);
    }
    if (/\bz-?[iI]ndex\s*[:=]\s*["']?-?[1-9][0-9]*\b/.test(line)) {
      errors.push(`${rel}:${idx + 1} 禁止写死 z-index 数字，请使用 --z-* 层级变量`);
    }
    if (file.endsWith(".css")) {
      if (/#[0-9a-fA-F]{3,8}\b/.test(line) || /\brgba?\(/.test(line) || /\bhsla?\(/.test(line)) {
        errors.push(`${rel}:${idx + 1} 样式文件禁止硬编码颜色值，必须走变量`);
      }
      for (const pm of line.matchAll(/(?<![0-9.])([0-9]+)px\b/g)) {
        const val = Number(pm[1]);
        if (val > 0) {
          if (line.trim().startsWith("@media") || line.trim().startsWith("@container")) {
            if (val % 2 === 0) {
              errors.push(`${rel}:${idx + 1} @media/@container 断点禁止使用偶数 ${val}px`);
            }
          } else {
            errors.push(`${rel}:${idx + 1} 样式文件禁止硬编码 ${val}px，必须使用 tokens.css 中的刻度变量`);
          }
        }
      }
    }
  });
}

if (errors.length > 0) {
  console.error("前端静态设计规范检查未通过：\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log(`check-tokens passed: ${definedVars.size} tokens verified across ${walk(srcDir).length} files.`);
