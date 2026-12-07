import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, type Browser, type CDPSession, type Page } from "@playwright/test";
import {
  allocateFreePort,
  assertNoPersistentNoActivate,
  captureVerifiedProcessCreateMs,
  isPidAlive,
  killVerifiedSandboxDaemonSync,
  killVerifiedWildFixtureSync,
  probeMainWindowRect,
} from "./sandboxWinProbe";
import { isExpectedConsoleMiss, isExpectedHttpMiss } from "./sandboxExpectedErrors";
import {
  createTelemetryHelpers,
  type AuditRecord,
  type CorrelatedTraceCriteria,
  type CorrelatedTraceResult,
  type JournalRecord,
  type TraceSpanSummary,
} from "./sandboxTelemetry";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const SANDBOX_GUI_EXE = path.join(REPO_ROOT, "bin", "berth-sandbox.exe");
export const SANDBOX_CLI_EXE = path.join(REPO_ROOT, "bin", "berth-sandbox.com");
export const LANE_TEMP_ROOT = path.join(os.tmpdir(), "berth-lane-884ac3de");

export type { AuditRecord, JournalRecord, TraceSpanSummary };

export interface SandboxFixtures {
  generated?: boolean;
  git_available?: boolean;
  service_port: number;
  wild_port: number;
  wild_pid: number;
  wild_create_ms?: number;
  ssh_prod_port: number;
  ssh_target_port: number;
}

export interface CLICallResult<T = unknown> {
  ok: boolean;
  exit_code: number;
  code: number;
  trace_id?: string;
  result: T;
  data: T;
  error?: string;
}

export interface SandboxSession {
  dataDir: string;
  devtoolsPort: number;
  daemonPid: number;
  daemonCreateMs: number;
  browser: Browser;
  page: Page;
  cdp: CDPSession;
  fixtures: SandboxFixtures;
  cli: <T = unknown>(args: string[], opts?: { allowFailure?: boolean }) => CLICallResult<T>;
  readFixtures: () => SandboxFixtures;
  flushTelemetry: () => { auditRecords: AuditRecord[]; traceFiles: string[] };
  listJournals: () => JournalRecord[];
  readTraceSpans: (traceId: string) => TraceSpanSummary[];
  expectCorrelatedTrace: (opts: CorrelatedTraceCriteria) => CorrelatedTraceResult;
  setWindowSize: (width: number, height: number) => Promise<void>;
  /** pos 为 DIP 坐标，传入时同时把窗口左上角移到该处（用于贴边测锚点平移）。 */
  resizeNativeWindow: (width: number, height: number, pos?: { x: number; y: number }) => Promise<void>;
  getMainWindowRect: () => { x: number; y: number; width: number; height: number; visible: boolean };
  findToolPage: (predicate: (url: string) => boolean, timeoutMs?: number) => Promise<Page>;
  assertNoPersistentNoActivate: () => void;
  expectBackendRejection: <T>(fn: () => Promise<T>) => Promise<T>;
  assertCleanRuntime: () => Promise<void>;
  close: () => Promise<void>;
}

function runSandboxCLIProcess(
  dataDir: string,
  args: string[],
  timeoutMs = 20_000,
): { exitCode: number; stdout: string; stderr: string } {
  const res = spawnSync(SANDBOX_CLI_EXE, args, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      BERTH_DATA_DIR: dataDir,
      NO_COLOR: "1",
    },
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    exitCode: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function waitTick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJSON<T>(url: string, timeoutMs = 2_000): Promise<T | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: ac.signal });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function installRuntimeIpcHook(targetPage: Page): Promise<void> {
  const patchScript = () => {
    const win = window as Window & {
      __berthIpcHookInstalled?: boolean;
      __berthIpcUndefinedViolations?: string[];
      _wails?: {
        invoke?: (...args: unknown[]) => unknown;
        setResizable?: (value: boolean) => void;
      };
      wails?: {
        Call?: {
          ByName?: (method: string, ...args: unknown[]) => Promise<unknown>;
        };
      };
    };
    if (win.__berthIpcHookInstalled) return;
    win.__berthIpcHookInstalled = true;
    win.__berthIpcUndefinedViolations = win.__berthIpcUndefinedViolations ?? [];

    const checkPlainObjects = (val: unknown, label: string, depth = 0): void => {
      if (depth > 5 || val === null || typeof val !== "object") return;
      if (Array.isArray(val)) {
        val.forEach((item, idx) => checkPlainObjects(item, `${label}[${idx}]`, depth + 1));
        return;
      }
      const proto = Object.getPrototypeOf(val);
      if (proto !== Object.prototype && proto !== null) return;
      for (const key of Object.keys(val)) {
        const entry = (val as Record<string, unknown>)[key];
        if (entry === undefined) {
          win.__berthIpcUndefinedViolations!.push(`${label}.${key}`);
        } else {
          checkPlainObjects(entry, `${label}.${key}`, depth + 1);
        }
      }
    };

    if (typeof win.wails?.Call?.ByName === "function") {
      const origByName = win.wails.Call.ByName.bind(win.wails.Call);
      win.wails.Call.ByName = (method: string, ...args: unknown[]) => {
        args.forEach((arg, idx) => checkPlainObjects(arg, `${method}#arg${idx}`));
        return origByName(method, ...args);
      };
    }

    if (typeof win._wails?.invoke === "function") {
      const origInvoke = win._wails.invoke.bind(win._wails);
      win._wails.invoke = (...args: unknown[]) => {
        if (typeof args[0] === "string" && args[0].startsWith("{")) {
          try {
            const parsed = JSON.parse(args[0]) as unknown;
            checkPlainObjects(parsed, "wails.invoke");
          } catch {
            // ignore non-json invoke payload
          }
        } else {
          args.forEach((arg, idx) => checkPlainObjects(arg, `wails.invoke#arg${idx}`));
        }
        return origInvoke(...args);
      };
    }
  };
  await targetPage.addInitScript(patchScript).catch(() => undefined);
  await targetPage.evaluate(patchScript).catch(() => undefined);
}

export { assertViewportGeometry, selectSubTab } from "./sandboxUiHelpers";

export async function startSandboxSession(
  laneName: string,
  opts: {
    failStep?: string;
    seedExtraEnv?: Record<string, string>;
  } = {},
): Promise<SandboxSession> {
  if (!fs.existsSync(SANDBOX_GUI_EXE) || !fs.existsSync(SANDBOX_CLI_EXE)) {
    throw new Error(`Sandbox binaries missing. Build first via task build:sandbox (${SANDBOX_GUI_EXE})`);
  }

  fs.mkdirSync(LANE_TEMP_ROOT, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(LANE_TEMP_ROOT, `${laneName}-`));
  const logsDir = path.join(dataDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const devtoolsPort = await allocateFreePort();

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BERTH_DATA_DIR: dataDir,
    BERTH_DEVTOOLS_PORT: String(devtoolsPort),
    NO_COLOR: "1",
    ...(opts.seedExtraEnv ?? {}),
  };
  if (opts.failStep) {
    env.BERTH_SANDBOX_FAIL_STEP = opts.failStep;
  } else {
    delete env.BERTH_SANDBOX_FAIL_STEP;
  }

  const daemonLog = path.join(logsDir, "daemon-e2e.log");
  const logFd = fs.openSync(daemonLog, "a");
  const child: ChildProcess = spawn(SANDBOX_GUI_EXE, ["--tray"], {
    cwd: REPO_ROOT,
    env,
    detached: false,
    windowsHide: false,
    stdio: ["ignore", logFd, logFd],
  });
  const daemonPid = child.pid ?? 0;
  const daemonCreateMs = captureVerifiedProcessCreateMs(daemonPid, SANDBOX_GUI_EXE);

  let browser: Browser | null = null;
  const runtimeErrors: string[] = [];
  const monitoredPages = new Set<Page>();
  let expectedRejectDepth = 0;
  let seenExpected422InScope = 0;
  const attachRuntimeMonitors = async (targetPage: Page) => {
    if (!monitoredPages.has(targetPage)) {
      monitoredPages.add(targetPage);
      targetPage.on("pageerror", (err) => {
        runtimeErrors.push(`[pageerror ${targetPage.url()}] ${err.message}`);
      });
      targetPage.on("console", (msg) => {
        if (msg.type() === "error") {
          if (expectedRejectDepth > 0 && /status of 422\b/.test(msg.text())) {
            return;
          }
          if (isExpectedConsoleMiss(msg.text(), msg.location().url)) {
            return;
          }
          runtimeErrors.push(`[console.error ${targetPage.url()}] ${msg.text()}`);
        }
      });
      targetPage.on("response", (res) => {
        if (res.status() === 422 && res.url().includes("/wails/runtime") && expectedRejectDepth > 0) {
          seenExpected422InScope += 1;
          return;
        }
        if (res.status() >= 400 && !isExpectedHttpMiss(res.status(), res.url())) {
          runtimeErrors.push(`[http-${res.status()} ${targetPage.url()}] ${res.url()}`);
        }
      });
    }
    await installRuntimeIpcHook(targetPage);
  };

  const readFixturesSafe = (): SandboxFixtures => {
    const p = path.join(dataDir, "sandbox-state", "fixtures.json");
    if (!fs.existsSync(p)) {
      return { service_port: 0, wild_port: 0, wild_pid: 0, ssh_prod_port: 0, ssh_target_port: 0 };
    }
    return JSON.parse(fs.readFileSync(p, "utf8")) as SandboxFixtures;
  };

  try {
    const ipcDeadline = Date.now() + 25_000;
    let ipcReady = false;
    let lastStatusErr = "";
    while (Date.now() < ipcDeadline) {
      if (child.exitCode !== null) {
        const logText = fs.existsSync(daemonLog) ? fs.readFileSync(daemonLog, "utf8") : "";
        throw new Error(`berth-sandbox.exe exited prematurely (${child.exitCode}). Log (${daemonLog}): ${logText}`);
      }
      const st = runSandboxCLIProcess(dataDir, ["__sandbox-ping"], 5_000);
      if (st.exitCode === 0) {
        try {
          const envJson = JSON.parse(st.stdout) as { ok?: boolean; exit_code?: number };
          if (envJson.ok === true && envJson.exit_code === 0) {
            ipcReady = true;
            break;
          }
        } catch {
          // ignore partial JSON
        }
      }
      lastStatusErr = st.stderr || st.stdout;
      await waitTick(150);
    }
    if (!ipcReady) {
      throw new Error(`Timed out waiting for berth-sandbox IPC ping: ${lastStatusErr}`);
    }

    const showDeadline = Date.now() + 15_000;
    let windowShown = false;
    let lastShowErr = "";
    while (Date.now() < showDeadline) {
      const showRes = runSandboxCLIProcess(dataDir, ["__sandbox-show-window"], 10_000);
      if (showRes.exitCode === 0) {
        try {
          const parsed = JSON.parse(showRes.stdout) as { ok?: boolean };
          if (parsed.ok === true && probeMainWindowRect(daemonPid).visible) {
            windowShown = true;
            break;
          }
        } catch {
          // retry until ready
        }
      }
      lastShowErr = `${showRes.stdout} ${showRes.stderr}`.trim();
      await waitTick(150);
    }
    if (!windowShown) {
      throw new Error(`__sandbox-show-window never yielded a visible HWND within 15s: ${lastShowErr}`);
    }

    const cdpDeadline = Date.now() + 20_000;
    const versionUrl = `http://127.0.0.1:${devtoolsPort}/json/version`;
    const listUrl = `http://127.0.0.1:${devtoolsPort}/json/list`;
    let cdpReady = false;
    while (Date.now() < cdpDeadline) {
      const ver = await fetchJSON<Record<string, unknown>>(versionUrl);
      const targets = await fetchJSON<Array<{ type?: string; url?: string }>>(listUrl);
      if (ver && Array.isArray(targets) && targets.some((t) => t.type === "page" && !(t.url ?? "").includes("view=tray"))) {
        cdpReady = true;
        break;
      }
      await waitTick(150);
    }
    if (!cdpReady) {
      throw new Error(`WebView2 CDP did not expose page target on port ${devtoolsPort}. Log: ${daemonLog}`);
    }

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${devtoolsPort}`);
    const contexts = browser.contexts();
    for (const ctx of contexts) {
      ctx.on("page", (newPage) => {
        void attachRuntimeMonitors(newPage);
      });
    }
    const pages = contexts.flatMap((c) => c.pages());
    const mainPage = pages.find((p) => !p.url().includes("view=tray")) ?? pages[0];
    if (!mainPage) {
      throw new Error("Connected via CDP but no WebView2 page found.");
    }

    await mainPage.waitForSelector(".nav-rail", { timeout: 15_000 });
    await attachRuntimeMonitors(mainPage);
    const cdp = await mainPage.context().newCDPSession(mainPage);
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

    const cli = <T = unknown>(args: string[], callOpts: { allowFailure?: boolean } = {}): CLICallResult<T> => {
      const res = runSandboxCLIProcess(dataDir, args, 25_000);
      let raw: { ok?: boolean; exit_code?: number; trace_id?: string; result?: T; error?: string };
      try {
        raw = JSON.parse(res.stdout) as { ok?: boolean; exit_code?: number; trace_id?: string; result?: T; error?: string };
      } catch {
        throw new Error(`Failed parsing CLI JSON for args [${args.join(" ")}]: stdout=${res.stdout} stderr=${res.stderr}`);
      }
      const exitCode = raw.exit_code ?? res.exitCode;
      const parsed: CLICallResult<T> = {
        ok: Boolean(raw.ok),
        exit_code: exitCode,
        code: exitCode,
        trace_id: raw.trace_id,
        result: raw.result as T,
        data: raw.result as T,
        error: raw.error,
      };
      if (!callOpts.allowFailure && (res.exitCode !== 0 || !parsed.ok || parsed.exit_code !== 0)) {
        throw new Error(`CLI [${args.join(" ")}] failed (exit=${res.exitCode}, exit_code=${parsed.exit_code}): ${parsed.error || res.stderr || res.stdout}`);
      }
      return parsed;
    };

    const telemetry = createTelemetryHelpers(dataDir, (args, timeoutMs) =>
      runSandboxCLIProcess(dataDir, args, timeoutMs),
    );

    const setWindowSize = async (width: number, height: number) => {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await mainPage.evaluate(
        ({ w, h }) => {
          window.dispatchEvent(new Event("resize"));
          document.documentElement.style.setProperty("--test-vw", `${w}px`);
          document.documentElement.style.setProperty("--test-vh", `${h}px`);
        },
        { w: width, h: height },
      );
      await expect
        .poll(() => mainPage.evaluate(() => window.innerWidth), { timeout: 3_000 })
        .toBe(width);
    };

    const resizeNativeWindow = async (width: number, height: number, pos?: { x: number; y: number }) => {
      await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
      await mainPage.evaluate(() => {
        document.documentElement.style.removeProperty("--test-vw");
        document.documentElement.style.removeProperty("--test-vh");
      });
      const args = ["__sandbox-resize-window", String(width), String(height)];
      if (pos) args.push(String(Math.round(pos.x)), String(Math.round(pos.y)));
      const res = runSandboxCLIProcess(dataDir, args, 10_000);
      let parsed: { ok?: boolean; error?: string } = {};
      try {
        parsed = JSON.parse(res.stdout || "{}") as { ok?: boolean; error?: string };
      } catch {
        // handled below
      }
      if (res.exitCode !== 0 || parsed.ok !== true) {
        throw new Error(`__sandbox-resize-window(${width}x${height}) failed: ${res.stdout} ${res.stderr}`);
      }
      await expect
        .poll(async () => {
          const rect = probeMainWindowRect(daemonPid);
          const [inner, screenX] = await mainPage.evaluate(() => [window.innerWidth, window.screenX] as const);
          const posReady = !pos || Math.abs(screenX - Math.round(pos.x)) <= 4;
          return rect.visible && Math.abs(rect.width - width) <= 32 && Math.abs(inner - width) <= 48 && posReady;
        }, { timeout: 5_000 })
        .toBe(true);
      await mainPage.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
    };

    const findToolPage = async (predicate: (url: string) => boolean, timeoutMs = 10_000): Promise<Page> => {
      let matched: Page | undefined;
      await expect
        .poll(() => {
          const all = browser!.contexts().flatMap((c) => c.pages());
          matched = all.find((p) => predicate(p.url()));
          return Boolean(matched);
        }, { timeout: timeoutMs })
        .toBe(true);
      const toolCdp = await matched!.context().newCDPSession(matched!);
      await toolCdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
      await attachRuntimeMonitors(matched!);
      return matched!;
    };

    const expectBackendRejection = async <T>(fn: () => Promise<T>): Promise<T> => {
      const prevSeen = seenExpected422InScope;
      expectedRejectDepth += 1;
      try {
        const result = await fn();
        await expect.poll(() => seenExpected422InScope, { timeout: 3_000 }).toBeGreaterThan(prevSeen);
        return result;
      } finally {
        expectedRejectDepth -= 1;
      }
    };

    const assertCleanRuntime = async () => {
      const ipcViolations: string[] = [];
      for (const p of monitoredPages) {
        if (p.isClosed()) continue;
        const hits = await p
          .evaluate(() => {
            const win = window as Window & { __berthIpcUndefinedViolations?: string[] };
            return win.__berthIpcUndefinedViolations ?? [];
          })
          .catch(() => [] as string[]);
        for (const h of hits) {
          ipcViolations.push(`[ipc-undefined ${p.url()}] ${h}`);
        }
      }
      const all = [...runtimeErrors, ...ipcViolations];
      if (all.length > 0) {
        throw new Error(`Runtime cleanliness violations detected:\n${all.join("\n")}`);
      }
    };

    const close = async () => {
      let cleanErr: unknown = null;
      try {
        await assertCleanRuntime();
      } catch (err) {
        cleanErr = err;
      }
      const fixBefore = readFixturesSafe();
      try {
        await cdp.detach().catch(() => undefined);
      } catch {
        // ignore
      }
      killVerifiedSandboxDaemonSync(child, daemonPid, daemonCreateMs, SANDBOX_GUI_EXE);
      if (fixBefore.wild_pid > 0) {
        killVerifiedWildFixtureSync(fixBefore.wild_pid, SANDBOX_CLI_EXE, fixBefore.wild_create_ms);
      }
      try {
        await Promise.race([browser?.close(), waitTick(1_500)]);
      } catch {
        // ignore CDP teardown errors
      }
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
      await waitTick(200);
      if (daemonPid > 0 && isPidAlive(daemonPid)) {
        throw new Error(`Daemon PID ${daemonPid} survived sandbox teardown`);
      }
      if (fixBefore.wild_pid > 0 && isPidAlive(fixBefore.wild_pid)) {
        throw new Error(`Wild fixture PID ${fixBefore.wild_pid} survived sandbox teardown`);
      }
      if (cleanErr) throw cleanErr;
    };

    return {
      dataDir,
      devtoolsPort,
      daemonPid,
      daemonCreateMs,
      browser,
      page: mainPage,
      cdp,
      fixtures: readFixturesSafe(),
      cli,
      readFixtures: readFixturesSafe,
      ...telemetry,
      setWindowSize,
      resizeNativeWindow,
      getMainWindowRect: () => probeMainWindowRect(daemonPid),
      findToolPage,
      assertNoPersistentNoActivate: () => assertNoPersistentNoActivate(daemonPid),
      expectBackendRejection,
      assertCleanRuntime,
      close,
    };
  } catch (err) {
    try {
      await browser?.close();
    } catch {
      // ignore
    }
    const fixBefore = readFixturesSafe();
    killVerifiedSandboxDaemonSync(child, daemonPid, daemonCreateMs, SANDBOX_GUI_EXE);
    if (fixBefore.wild_pid > 0) {
      killVerifiedWildFixtureSync(fixBefore.wild_pid, SANDBOX_CLI_EXE, fixBefore.wild_create_ms);
    }
    try {
      fs.closeSync(logFd);
    } catch {
      // ignore
    }
    throw err;
  }
}
