// 泳道运行期错误门禁的显式放行项（见 ADR 0050、ADR 0054）。只放行有约定语义的响应，其余 >= 400 照常计错。

/** 本机程序图标路由；与 internal/appicon.RoutePath 保持一致。 */
export const APP_ICON_ROUTE = "/_berth/icon";

const FAILED_RESOURCE_PREFIX = "Failed to load resource";

function isAppIconURL(rawURL: string): boolean {
  try {
    return new URL(rawURL).pathname === APP_ICON_ROUTE;
  } catch {
    return false;
  }
}

/**
 * 图标路由的 404 表示“该程序没有可用图标”，前端回退占位图标，属于约定行为。
 * 400 表示前端传了非法路径，仍按错误处理。
 */
export function isExpectedHttpMiss(status: number, rawURL: string): boolean {
  return status === 404 && isAppIconURL(rawURL);
}

/**
 * Chromium 会把加载失败的子资源记成 console.error（文本不含 URL，URL 在 location 里），
 * 与 isExpectedHttpMiss 对应的 404 一并放行。
 */
export function isExpectedConsoleMiss(text: string, locationURL: string): boolean {
  return text.startsWith(FAILED_RESOURCE_PREFIX) && /\b404\b/.test(text) && isAppIconURL(locationURL);
}
