#!/usr/bin/env node
// 连接 `task dev` 拉起的开发沙箱（CDP 固定端口 9273），做截图、求值与窗口尺寸调整。
// 与用户看到的是同一个实例；只读操作不改数据，resize 只改窗口外框。
//
// 用法：
//   node frontend/scripts/dev-cdp.mjs shot <输出.png> [--width 1599 --height 861] [--view machine]
//   node frontend/scripts/dev-cdp.mjs eval "<表达式>"
//   node frontend/scripts/dev-cdp.mjs info
//   node frontend/scripts/dev-cdp.mjs boxes <输出.json> --selectors ".a,.b" [--query gallery]
//   node frontend/scripts/dev-cdp.mjs boxes-diff <前.json> <后.json> [--tolerance 0.5]
// boxes 采样每个选择器命中元素的盒模型与关键计算样式（--query 时临时打开该查询串页面，采样后回到原页面），
// boxes-diff 逐项对比两次采样，用于重构公共组件前后核对零位移；有差异时退出码为 1。
// 环境变量 BERTH_DEVTOOLS_PORT 可覆盖端口。
import { chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const port = Number(process.env.BERTH_DEVTOOLS_PORT || 9273);
const [cmd, ...rest] = process.argv.slice(2);

function flag(name) {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}

async function mainPage(browser) {
  for (const ctx of browser.contexts()) {
    for (const page of ctx.pages()) {
      const url = page.url();
      if (!url.includes("view=")) return page;
    }
  }
  throw new Error("没有找到主窗口页面");
}

async function resize(browser, page, width, height) {
  const session = await page.context().newCDPSession(page);
  const { windowId } = await session.send("Browser.getWindowForTarget");
  await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
  await session.send("Browser.setWindowBounds", { windowId, bounds: { width, height } });
  await page.waitForFunction(
    (w) => Math.abs(window.outerWidth - w) <= 2 || Math.abs(window.innerWidth - w) <= 40,
    width,
    { timeout: 5000 },
  ).catch(() => undefined);
}

const BOX_PROPS = [
  "display",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderLeftWidth",
  "backgroundColor",
  "color",
  "textAlign",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "cursor",
];

function boxesDiff(beforeFile, afterFile, tolerance) {
  const before = JSON.parse(fs.readFileSync(beforeFile, "utf8"));
  const after = JSON.parse(fs.readFileSync(afterFile, "utf8"));
  const diffs = [];
  for (const [selector, items] of Object.entries(before)) {
    const next = after[selector] ?? [];
    if (next.length !== items.length) diffs.push(`${selector}: 命中数 ${items.length} → ${next.length}`);
    items.forEach((item, i) => {
      const other = next[i];
      if (!other) return;
      for (const key of ["x", "y", "w", "h"]) {
        if (Math.abs(item[key] - other[key]) > tolerance) diffs.push(`${selector}[${i}] ${key}: ${item[key]} → ${other[key]}`);
      }
      for (const key of BOX_PROPS) {
        if (item.style[key] !== other.style[key]) diffs.push(`${selector}[${i}] ${key}: ${item.style[key]} → ${other.style[key]}`);
      }
    });
  }
  if (diffs.length) {
    for (const d of diffs) console.log(d);
    process.exitCode = 1;
  } else {
    console.log(`零差异：${Object.keys(before).length} 个选择器`);
  }
}

async function run() {
  if (cmd === "boxes-diff") {
    boxesDiff(rest[0], rest[1], Number(flag("tolerance") ?? 0.5));
    return;
  }
  if (!cmd || !["shot", "eval", "info", "boxes"].includes(cmd)) {
    console.error("用法：dev-cdp.mjs shot <out.png> [--width W --height H] | eval <expr> | info | boxes <out.json> --selectors <css,...> [--query q] | boxes-diff <a.json> <b.json>");
    process.exit(2);
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    const page = await mainPage(browser);
    if (cmd === "info") {
      const info = await page.evaluate(() => ({
        url: location.href,
        title: document.title,
        inner: [window.innerWidth, window.innerHeight],
        viteClient: Boolean(document.querySelector('script[src*="@vite/client"]')),
        scripts: [...document.scripts].map((s) => s.src).filter(Boolean).slice(0, 5),
      }));
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    if (cmd === "eval") {
      const result = await page.evaluate((expr) => {
        // eslint-disable-next-line no-new-func
        return Promise.resolve(new Function(`return (${expr});`)());
      }, rest.join(" "));
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (cmd === "boxes") {
      const out = rest[0];
      const selectors = (flag("selectors") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      if (!out || out.startsWith("--") || selectors.length === 0) throw new Error("boxes 需要输出路径与 --selectors");
      const query = flag("query");
      const original = page.url();
      if (query) {
        await page.goto(`${new URL(original).origin}/?${query}`, { waitUntil: "load" });
        await page.waitForTimeout(800);
      }
      try {
        // 懒加载页面需等目标挂载后再采样，避免两次都采到加载占位（R1-03）。
        await Promise.all(selectors.map((sel) => page.waitForSelector(sel, { state: "attached", timeout: 8000 }).catch(() => undefined)));
        const result = await page.evaluate(
          ({ selectors, props }) => {
            const out = {};
            for (const sel of selectors) {
              out[sel] = [...document.querySelectorAll(sel)].map((el) => {
                const r = el.getBoundingClientRect();
                const cs = getComputedStyle(el);
                const style = {};
                for (const p of props) style[p] = cs[p];
                return { x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, style };
              });
            }
            return out;
          },
          { selectors, props: BOX_PROPS },
        );
        // 零命中的采样不能算作「零差异」：两次都空时 boxes-diff 会误判通过（R1-03）。
        const empty = Object.entries(result).filter(([, v]) => v.length === 0).map(([k]) => k);
        if (empty.length) throw new Error(`以下选择器没有命中任何元素，采样无效：${empty.join(", ")}`);
        fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
        fs.writeFileSync(path.resolve(out), JSON.stringify(result, null, 2));
        const counts = Object.entries(result).map(([k, v]) => `${k}=${v.length}`).join(" ");
        console.log(`${path.resolve(out)}  ${counts}`);
      } finally {
        if (query) await page.goto(original, { waitUntil: "load" });
      }
      return;
    }
    const out = rest[0];
    if (!out || out.startsWith("--")) throw new Error("shot 需要输出路径");
    const width = flag("width");
    const height = flag("height");
    if (width) await resize(browser, page, Number(width), Number(height || 861));
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: path.resolve(out) });
    console.log(path.resolve(out));
  } finally {
    await browser.close().catch(() => undefined);
  }
}

run().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
