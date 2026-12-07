import { describe, expect, it } from "vitest";
import { APP_ICON_ROUTE, isExpectedConsoleMiss, isExpectedHttpMiss } from "../../e2e/sandboxExpectedErrors";

const iconURL = `http://wails.localhost${APP_ICON_ROUTE}?p=${encodeURIComponent("C:\\Program Files\\应用 目录\\app.exe")}`;

describe("泳道门禁放行项", () => {
  it("只放行图标路由的 404", () => {
    expect(isExpectedHttpMiss(404, iconURL)).toBe(true);
    expect(isExpectedHttpMiss(400, iconURL)).toBe(false);
    expect(isExpectedHttpMiss(500, iconURL)).toBe(false);
    expect(isExpectedHttpMiss(404, "http://wails.localhost/wails/runtime")).toBe(false);
    expect(isExpectedHttpMiss(404, `http://wails.localhost${APP_ICON_ROUTE}/x?p=a`)).toBe(false);
    expect(isExpectedHttpMiss(404, `http://wails.localhost/assets/x.png?next=${APP_ICON_ROUTE}`)).toBe(false);
    expect(isExpectedHttpMiss(404, "")).toBe(false);
    expect(isExpectedHttpMiss(404, "not a url")).toBe(false);
  });

  it("只放行图标路由 404 对应的 Chromium 资源加载报错", () => {
    const text = "Failed to load resource: the server responded with a status of 404 (Not Found)";
    expect(isExpectedConsoleMiss(text, iconURL)).toBe(true);
    expect(isExpectedConsoleMiss(text.replace("404 (Not Found)", "400 (Bad Request)"), iconURL)).toBe(false);
    expect(isExpectedConsoleMiss(text, "http://wails.localhost/assets/app.js")).toBe(false);
    expect(isExpectedConsoleMiss("Uncaught TypeError: x is undefined", iconURL)).toBe(false);
    expect(isExpectedConsoleMiss(text, "")).toBe(false);
  });
});
