import { spawnSync, type ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";

export function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate loopback port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function captureVerifiedProcessCreateMs(pid: number, sandboxGuiExe: string): number {
  if (!pid || pid <= 0 || process.platform !== "win32") return 0;
  const expectedExe = path.resolve(sandboxGuiExe).toLowerCase();
  const script = `
$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue
if (-not $p -or -not $p.CreationDate -or -not $p.ExecutablePath) { exit 0 }
[pscustomobject]@{
  exe = [string]$p.ExecutablePath
  ms = ([DateTimeOffset]$p.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()
} | ConvertTo-Json -Compress
`;
  const res = spawnSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 6_000,
  });
  try {
    const parsed = JSON.parse((res.stdout ?? "").trim() || "{}") as { exe?: string; ms?: number };
    if (!parsed.exe || !parsed.ms) return 0;
    if (path.resolve(parsed.exe).toLowerCase() !== expectedExe) return 0;
    return Math.trunc(parsed.ms);
  } catch {
    return 0;
  }
}

export function killVerifiedSandboxDaemonSync(
  child: ChildProcess,
  pid: number,
  expectedCreateMs: number,
  sandboxGuiExe: string,
): void {
  try {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
  } catch {
    // ignore
  }
  if (!pid || pid <= 0 || process.platform !== "win32") return;
  const expectedExe = path.resolve(sandboxGuiExe).replace(/'/g, "''");
  const expectedMs = Math.trunc(expectedCreateMs);
  const script = `
$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue
if (-not $p -or -not $p.ExecutablePath) { exit 0 }
if ([string]::Compare($p.ExecutablePath, '${expectedExe}', $true) -ne 0) { exit 0 }
if (${expectedMs} -gt 0 -and $p.CreationDate) {
  $actualMs = ([DateTimeOffset]$p.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()
  if ([Math]::Abs($actualMs - ${expectedMs}) -gt 2000) { exit 0 }
}
taskkill /F /T /PID ${pid} | Out-Null
`;
  spawnSync("powershell", ["-NoProfile", "-Command", script], {
    windowsHide: true,
    stdio: "ignore",
    timeout: 8_000,
  });
}

export function killVerifiedWildFixtureSync(
  pid: number,
  sandboxCliExe: string,
  expectedCreateMs?: number,
): void {
  if (!pid || pid <= 0) return;
  const expectedMs = Math.trunc(expectedCreateMs ?? 0);
  if (expectedMs <= 0) return;
  if (process.platform !== "win32") {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
    return;
  }
  const expectedCliExe = path.resolve(sandboxCliExe).replace(/'/g, "''");
  const script = `
$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue
if (-not $p -or -not $p.CreationDate -or -not $p.ExecutablePath) { exit 0 }
$cmd = [string]$p.CommandLine
if ($cmd -notmatch '__fixture-serve') { exit 0 }
if ([string]::Compare($p.ExecutablePath, '${expectedCliExe}', $true) -ne 0) { exit 0 }
$actualMs = ([DateTimeOffset]$p.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()
if ([Math]::Abs($actualMs - ${expectedMs}) -gt 1000) { exit 0 }
taskkill /F /T /PID ${pid} | Out-Null
`;
  spawnSync("powershell", ["-NoProfile", "-Command", script], {
    windowsHide: true,
    stdio: "ignore",
    timeout: 8_000,
  });
}

export function probeMainWindowRect(targetPid: number): {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
} {
  if (process.platform !== "win32" || !targetPid) {
    return { x: 0, y: 0, width: 0, height: 0, visible: true };
  }
  const script = `
Add-Type -TypeDefinition '
using System;
using System.Runtime.InteropServices;
public static class WinRectProbe {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  public static string FindLargest(uint targetPid) {
    long bestArea = -1;
    RECT best = new RECT();
    bool any = false;
    EnumWindows((hWnd, lParam) => {
      uint pid = 0;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pid == targetPid && IsWindowVisible(hWnd)) {
        RECT r;
        if (GetWindowRect(hWnd, out r)) {
          long w = (long)r.Right - r.Left;
          long h = (long)r.Bottom - r.Top;
          if (w > 50 && h > 50 && w * h > bestArea) {
            bestArea = w * h;
            best = r;
            any = true;
          }
        }
      }
      return true;
    }, IntPtr.Zero);
    if (!any) return "{}";
    return "{\\"x\\":" + best.Left + ",\\"y\\":" + best.Top + ",\\"width\\":" + (best.Right - best.Left) + ",\\"height\\":" + (best.Bottom - best.Top) + ",\\"visible\\":true}";
  }
}';
[WinRectProbe]::FindLargest(${targetPid})
`;
  const res = spawnSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 8_000,
  });
  try {
    const parsed = JSON.parse((res.stdout ?? "").trim() || "{}") as {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      visible?: boolean;
    };
    return {
      x: parsed.x ?? 0,
      y: parsed.y ?? 0,
      width: parsed.width ?? 0,
      height: parsed.height ?? 0,
      visible: Boolean(parsed.visible),
    };
  } catch {
    return { x: 0, y: 0, width: 0, height: 0, visible: false };
  }
}

export function assertNoPersistentNoActivate(daemonPid: number): void {
  if (process.platform !== "win32" || !daemonPid) return;
  // 只检查主窗（与 probeMainWindowRect 相同：该进程面积最大的可见窗口）。
  // 任务栏监视条等弹层按设计就是 WS_EX_NOACTIVATE，不在本断言范围内。
  const script = `
Add-Type -TypeDefinition '
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class WinStyleProbe {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder buf, int max);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
  public static string MainWindowNoActivate(uint targetPid) {
    long bestArea = -1;
    IntPtr best = IntPtr.Zero;
    EnumWindows((hWnd, lParam) => {
      uint pid = 0;
      GetWindowThreadProcessId(hWnd, out pid);
      RECT r;
      if (pid == targetPid && IsWindowVisible(hWnd) && GetWindowRect(hWnd, out r)) {
        long area = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
        if (area > bestArea) { bestArea = area; best = hWnd; }
      }
      return true;
    }, IntPtr.Zero);
    if (best == IntPtr.Zero) return "none";
    long ex = GetWindowLongPtr(best, -20).ToInt64();
    if ((ex & 0x08000000L) == 0) return "ok";
    StringBuilder cls = new StringBuilder(256);
    GetClassName(best, cls, 256);
    return "bad:" + cls.ToString();
  }
}';
[WinStyleProbe]::MainWindowNoActivate(${daemonPid})
`;
  const probe = spawnSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 8_000,
  });
  const verdict = (probe.stdout ?? "").trim();
  if (verdict.startsWith("bad:")) {
    throw new Error(
      `Sandbox daemon PID ${daemonPid} left persistent WS_EX_NOACTIVATE (0x08000000) on main window (class ${verdict.slice(4)})`,
    );
  }
}
