import { getEffectiveLocale, t } from "../i18n";

declare global {
  interface Window {
    wails?: {
      Call?: {
        ByName<T>(method: string, ...args: never[]): Promise<T>;
      };
    };
    _wails?: {
      setResizable?: (value: boolean) => void;
      environment?: { OS?: string };
    };
    chrome?: {
      webview?: { postMessage?: (msg: string) => void };
    };
    __berthBridgeOn?: (name: string, callback: (data: unknown) => void) => () => void;
    __berthBridgeCall?: <T>(method: string, args: ReadonlyArray<string | number | boolean | object | null>) => Promise<T>;
  }
}

export type UIErrorKind = "network" | "parse" | "blocked" | "business" | "info" | "success";

export interface StructuredUIError {
  kind: UIErrorKind;
  message: string;
  /** 后端分类码，如 gh_unauthenticated；没有分类时为空。 */
  code?: string;
  /** 底层原文（常为英文），只作悬停排错用，不直接作为提示文案。 */
  detail?: string;
}

const CJK = /[\u4e00-\u9fff]/; /* i18n-ignore */

// 常见的系统、网络英文底层错误：按类别换成可读说明和下一步。顺序即优先级。
const LOW_LEVEL_ERRORS: Array<{ pattern: RegExp; kind: UIErrorKind; hint: (m: RegExpExecArray) => string }> = [
  {
    pattern: /exec: "?([^":]+)"?: executable file not found|'([^']+)' is not recognized as an internal or external command/i,
    kind: "business",
    hint: (m) => t("err.cmdMissing", { cmd: m[1] ?? m[2] ?? "" }),
  },
  {
    pattern: /connection refused|actively refused/i,
    kind: "network",
    hint: () => t("err.connRefused"),
  },
  {
    pattern: /i\/o timeout|deadline exceeded|timed? ?out/i,
    kind: "network",
    hint: () => t("err.timeout"),
  },
  {
    pattern: /no such host|network is unreachable|no route to host|connection reset|broken pipe|EOF$/i,
    kind: "network",
    hint: () => t("err.networkUnreachable"),
  },
  {
    pattern: /access is denied|permission denied|operation not permitted/i,
    kind: "blocked",
    hint: () => t("err.permissionDenied"),
  },
  {
    pattern: /context canceled/i,
    kind: "info",
    hint: () => t("err.canceled"),
  },
];

function translateLowLevel(raw: string): StructuredUIError | null {
  for (const rule of LOW_LEVEL_ERRORS) {
    const m = rule.pattern.exec(raw);
    if (!m) continue;
    // 保留后端加的中文前缀（如“测连失败”），只替换后面的英文原因。
    const prefix = raw.slice(0, m.index);
    const lastCJK = Math.max(...Array.from(prefix.matchAll(/[\u4e00-\u9fff]/g), (c) => c.index ?? -1), -1); /* i18n-ignore */
    const lead = lastCJK >= 0 ? prefix.slice(0, lastCJK + 1).trim() : "";
    const hint = rule.hint(m);
    return { kind: rule.kind, message: lead ? t("err.withLead", { lead, hint }) : hint, detail: raw };
  }
  return null;
}

const GH_ERROR_CODE = /\[(gh_(?:missing|unauthenticated|missing_delete_scope|timeout|failed|parse))\]\s*/;

const SERVICE_PREFIX = "berth/internal/desktop.Service.";

type WailsEventsOn = (name: string, callback: (event: { data: unknown }) => void) => () => void;
let wailsEventsOn: WailsEventsOn | null = null;

type WailsCallFn = (method: string, ...args: Array<string | number | boolean | object | null>) => Promise<never>;

let runtimeLoaded = false;
let wailsModCallByName: WailsCallFn | null = null;

/** 在 Windows 无边框桌面窗中同步启用边缘缩放（排除不可调大小的托盘弹窗）。 */
export function syncFramelessWindowResizable(): void {
  if (typeof window === "undefined") return;
  if (new URLSearchParams(window.location.search).get("view") === "tray") return;
  window._wails?.setResizable?.(true);
}

async function ensureWailsRuntime(): Promise<void> {
  if (runtimeLoaded || wailsModCallByName || window.wails?.Call?.ByName || window.__berthBridgeCall) {
    runtimeLoaded = true;
    syncFramelessWindowResizable();
    return;
  }
  try {
    const rtPath = "/wails/runtime.js";
    const mod = (await import(/* @vite-ignore */ rtPath)) as {
      Call?: { ByName?: WailsCallFn };
      Events?: { On?: WailsEventsOn };
    };
    if (mod?.Events?.On) wailsEventsOn = mod.Events.On;
    if (mod?.Call?.ByName) {
      wailsModCallByName = mod.Call.ByName;
    }
    runtimeLoaded = true;
  } catch {
    runtimeLoaded = true;
  } finally {
    syncFramelessWindowResizable();
  }
}

if (
  typeof window !== "undefined" &&
  (Boolean(window._wails) || Boolean(window.chrome?.webview)) &&
  new URLSearchParams(window.location.search).get("view") !== "tray"
) {
  window.addEventListener("wails:runtime-config-ready", () => {
    syncFramelessWindowResizable();
  });
  void ensureWailsRuntime();
}

export function classifyError(err: Error | string | object | null | undefined): StructuredUIError {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err ?? t("err.unknown"));
  const gh = GH_ERROR_CODE.exec(raw);
  if (gh) {
    const code = gh[1];
    const kind: UIErrorKind =
      code === "gh_parse"
        ? "parse"
        : code === "gh_timeout"
          ? "network"
          : code === "gh_unauthenticated" || code === "gh_missing_delete_scope"
            ? "blocked"
            : "business";
    return { kind, message: raw.replace(gh[0], ""), code };
  }
  if (/SyntaxError|JSON/i.test(raw)) {
    return { kind: "parse", message: t("err.jsonParse"), detail: raw };
  }
  const lowLevel = translateLowLevel(raw);
  if (lowLevel) return lowLevel;
  if (/无法连接|IPC|runtime|not available/i.test(raw)) { /* i18n-ignore */
    return { kind: "network", message: t("err.daemonConn", { raw }) };
  }
  if (/拦截|拒绝|需要.*确认|正在使用|未提交|未推送|冲突|复用|门禁/.test(raw)) { /* i18n-ignore */
    return { kind: "blocked", message: raw };
  }
  if (getEffectiveLocale() === "en-US") {
    return { kind: "business", message: raw.slice(0, 160), detail: raw.length > 160 ? raw : undefined };
  }
  // 没有中文说明的未知错误：给出中文结论，原文留作排错详情。
  if (!CJK.test(raw)) return { kind: "business", message: t("err.actionFailed", { raw: raw.slice(0, 120) }), detail: raw };
  return { kind: "business", message: raw };
}

export async function callDesktop<T>(
  method: string,
  ...args: Array<string | number | boolean | object | null>
): Promise<T> {
  await ensureWailsRuntime();
  if (window.__berthBridgeCall) {
    return window.__berthBridgeCall<T>(method, args);
  }
  const fn = (wailsModCallByName ?? window.wails?.Call?.ByName) as
    | ((m: string, ...a: Array<string | number | boolean | object | null>) => Promise<T>)
    | undefined;
  if (!fn) {
    throw new Error(t("err.noDesktopContainer"));
  }
  return fn(SERVICE_PREFIX + method, ...args);
}

export function detectClientPlatform(): "windows" | "darwin" {
  if (typeof navigator !== "undefined") {
    const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
    if (/Mac|iPhone|iPad|Darwin/i.test(ua)) return "darwin";
  }
  return "windows";
}

export type ToolWindowState = { pinned: boolean; maximised: boolean };
export type WindowSizeTier = "compact" | "normal" | "large" | "xlarge";

export interface DockBackPayload {
  workspace: string;
  entity_type?:
    | "host"
    | "project"
    | "service"
    | "space"
    | "machine"
    | "run"
    | "tool"
    | "project-import"
    | "host-vault-extras"
    | "host-batch"
    | "ssh-backup-create"
    | "ssh-backup-snaps"
    | "ssh-migrate"
    | "space-placement"
    | "space-relocate"
    | "space-category"
    | "";
  entity_id?: string;
  tab?: string;
  title?: string;
}

export function currentToolSession(): string | null {
  return new URLSearchParams(window.location.search).get("toolSession");
}

export const closeToolWindow = (session: string) =>
  callDesktop<void>("CloseToolWindow", session);

export const getToolWindowState = (session: string) =>
  callDesktop<ToolWindowState>("GetToolWindowState", session);

export const setToolWindowPinned = (session: string, pinned: boolean) =>
  callDesktop<boolean>("SetToolWindowPinned", session, pinned);

export const minimiseToolWindow = (session: string) =>
  callDesktop<void>("MinimiseToolWindow", session);

export const toggleToolWindowMaximise = (session: string) =>
  callDesktop<boolean>("ToggleToolWindowMaximise", session);

export const dockToolWindowToMain = (session: string | null, payload: DockBackPayload) =>
  callDesktop<void>("DockToolWindowToMain", session ?? "", payload);

export function getWindowSessionKey(): string {
  if (typeof window === "undefined") return "main";
  const qs = new URLSearchParams(window.location.search);
  if (qs.get("view") === "tray" || qs.get("tray") === "1") return "popover";
  const toolSession = qs.get("toolSession") || qs.get("session");
  return toolSession ? `tool/${toolSession}` : "main";
}

export const consumePendingDockBackForWindow = (sessionKey = getWindowSessionKey()) =>
  callDesktop<DockBackPayload | null>("ConsumePendingDockBackForWindow", sessionKey);

/** Subscribes to a state push from the daemon; returns the unsubscribe function. */
export function onDesktopEvent<T>(name: string, callback: (data: T) => void): () => void {
  let active = true;
  let off: (() => void) | undefined;
  void ensureWailsRuntime().then(() => {
    if (!active) return;
    if (window.__berthBridgeOn) off = window.__berthBridgeOn(name, (data) => callback(data as T));
    else if (wailsEventsOn) off = wailsEventsOn(name, (event) => callback(event.data as T));
  });
  return () => { active = false; off?.(); };
}
