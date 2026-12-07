#!/usr/bin/env python3
"""Berth 热更新开发环境：vite 热更新 + 沙箱守护进程，Go 改动后自动重编重启。

用法：task dev（或 python scripts/dev_sandbox.py）

- 前端：vite 固定端口 --strictPort，沙箱构建通过 FRONTEND_DEVSERVER_URL 代理到 vite，改前端即时生效。
- 后端：监听 internal/ cmd/ plugins/ builtin/ 下的 .go/.toml/.m/.h/.c 变化（跳过 _test.go 与 testdata），防抖后先编到暂存目录；
  编译成功才停掉本脚本拉起的旧实例、替换产物并重启，编译失败旧实例继续运行。
- 数据：固定 BERTH_DATA_DIR（默认 bin/dev-data，git 忽略），重启沿用同一份夹具；沙箱构建自己拒绝正式数据目录。
- 窗口：以 --tray 启动后用 __sandbox-show-window 不激活显示，不抢当前窗口焦点。
- 调试：BERTH_DEVTOOLS_PORT 固定，Agent 通过同一实例的 CDP 截图测量。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
WATCH_DIRS = ("internal", "cmd", "plugins", "builtin")
WATCH_SUFFIXES = {".go", ".toml", ".m", ".h", ".c"}
WATCH_SKIP = (Path("cmd") / "berth-gui" / "assets",)
IS_WINDOWS = os.name == "nt"
EXE_SUFFIX = ".exe" if IS_WINDOWS else ""
CLI_SUFFIX = ".com" if IS_WINDOWS else "-cli"


def log(msg: str) -> None:
    print(f"[dev {time.strftime('%H:%M:%S')}] {msg}", flush=True)


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Berth 热更新开发环境")
    p.add_argument("--vite-port", type=int, default=5273)
    p.add_argument("--devtools-port", type=int, default=9273)
    p.add_argument("--data-dir", default=os.environ.get("BERTH_DEV_DATA_DIR", str(REPO / "bin" / "dev-data")))
    p.add_argument("--debounce", type=float, default=0.8, help="Go 改动防抖秒数")
    return p.parse_args()


class Paths:
    def __init__(self, data_dir: str) -> None:
        self.bin = REPO / "bin" / "dev"
        self.stage = self.bin / "stage"
        self.gui = self.bin / f"berth-sandbox{EXE_SUFFIX}"
        self.cli = self.bin / f"berth-sandbox{CLI_SUFFIX}"
        self.state = self.bin / "dev-sandbox.json"
        self.data = Path(data_dir).resolve()
        self.logs = self.data / "logs"


def port_listening(port: int) -> bool:
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) == 0


def http_ok(url: str) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=1.5) as resp:
            return resp.status < 500
    except (urllib.error.URLError, OSError):
        return False


def process_image(pid: int) -> str | None:
    """返回进程可执行文件路径；进程不存在返回 None。"""
    if pid <= 0:
        return None
    if IS_WINDOWS:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return None
        try:
            buf = ctypes.create_unicode_buffer(32768)
            size = wintypes.DWORD(len(buf))
            if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
                return None
            return buf.value
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except OSError:
        return None
    try:
        return os.readlink(f"/proc/{pid}/exe")
    except OSError:
        return ""


def same_file(a: str, b: Path) -> bool:
    try:
        return os.path.normcase(os.path.abspath(a)) == os.path.normcase(str(b.resolve()))
    except OSError:
        return False


def kill_tree(pid: int) -> None:
    if IS_WINDOWS:
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], capture_output=True)
    else:
        try:
            os.killpg(os.getpgid(pid), signal.SIGTERM)
        except OSError:
            pass


class DevSandbox:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.paths = Paths(args.data_dir)
        self.vite: subprocess.Popen[bytes] | None = None
        self.daemon: subprocess.Popen[bytes] | None = None
        self.env = dict(os.environ)
        self.env.setdefault("GOTOOLCHAIN", "auto")

    # ---------- 状态记录：只结束本脚本拉起、且可执行文件路径匹配的进程 ----------
    def read_state(self) -> dict[str, int]:
        try:
            raw = json.loads(self.paths.state.read_text(encoding="utf-8"))
            return {k: int(v) for k, v in raw.items() if isinstance(v, int)}
        except (OSError, ValueError):
            return {}

    def write_state(self) -> None:
        state = {
            "daemon_pid": self.daemon.pid if self.daemon else 0,
            "vite_pid": self.vite.pid if self.vite else 0,
        }
        self.paths.state.write_text(json.dumps(state), encoding="utf-8")

    def reap_stale(self) -> None:
        state = self.read_state()
        pid = state.get("daemon_pid", 0)
        image = process_image(pid)
        if image and same_file(image, self.paths.gui):
            log(f"结束上次残留的开发沙箱 PID {pid}")
            kill_tree(pid)
        vpid = state.get("vite_pid", 0)
        vimage = (process_image(vpid) or "").lower()
        if vpid and ("node" in vimage or "pnpm" in vimage) and port_listening(self.args.vite_port):
            log(f"结束上次残留的 vite 进程树 PID {vpid}")
            kill_tree(vpid)
            time.sleep(0.5)

    # ---------- vite ----------
    def start_vite(self) -> None:
        port = self.args.vite_port
        if port_listening(port):
            raise SystemExit(f"vite 固定端口 {port} 已被占用，请先核实占用者（不自动换端口）")
        pnpm = shutil.which("pnpm")
        if not pnpm:
            raise SystemExit("找不到 pnpm")
        log(f"启动 vite：http://127.0.0.1:{port}")
        kwargs: dict[str, object] = {}
        if not IS_WINDOWS:
            kwargs["start_new_session"] = True
        self.vite = subprocess.Popen(
            [pnpm, "--filter", "@berth/frontend", "exec", "vite", "--host", "127.0.0.1", "--port", str(port), "--strictPort"],
            cwd=REPO,
            env=self.env,
            **kwargs,  # type: ignore[arg-type]
        )
        deadline = time.time() + 60
        while time.time() < deadline:
            if self.vite.poll() is not None:
                raise SystemExit(f"vite 启动失败，退出码 {self.vite.returncode}")
            if http_ok(f"http://127.0.0.1:{port}/"):
                log("vite 就绪")
                return
            time.sleep(0.4)
        raise SystemExit("vite 60 秒内未就绪")

    # ---------- 构建 ----------
    def build(self) -> bool:
        stage = self.paths.stage
        stage.mkdir(parents=True, exist_ok=True)
        gui_out = stage / self.paths.gui.name
        cli_out = stage / self.paths.cli.name
        gui_cmd = ["go", "build", "-tags", "berth_devtools berth_sandbox"]
        if IS_WINDOWS:
            gui_cmd += ["-ldflags", "-H=windowsgui"]
        gui_cmd += ["-o", str(gui_out), "./cmd/berth-gui"]
        cli_cmd = ["go", "build", "-tags", "berth_sandbox", "-o", str(cli_out), "./cmd/berth-cli"]
        started = time.time()
        for cmd in (gui_cmd, cli_cmd):
            res = subprocess.run(cmd, cwd=REPO, env=self.env, capture_output=True, text=True, encoding="utf-8", errors="replace")
            if res.returncode != 0:
                log("Go 编译失败，旧实例继续运行：")
                print((res.stdout + res.stderr).strip(), flush=True)
                return False
        log(f"Go 编译通过（{time.time() - started:.1f}s）")
        return True

    def install_stage(self) -> None:
        for name in (self.paths.gui.name, self.paths.cli.name):
            os.replace(self.paths.stage / name, self.paths.bin / name)

    # ---------- 守护进程 ----------
    def cli(self, *args: str, timeout: float = 10) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [str(self.paths.cli), *args],
            cwd=REPO,
            env=self.daemon_env(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )

    def daemon_env(self) -> dict[str, str]:
        env = dict(self.env)
        env["FRONTEND_DEVSERVER_URL"] = f"http://127.0.0.1:{self.args.vite_port}"
        env["BERTH_DATA_DIR"] = str(self.paths.data)
        env["BERTH_DEVTOOLS_PORT"] = str(self.args.devtools_port)
        env.pop("BERTH_SANDBOX_FAIL_STEP", None)
        return env

    def start_daemon(self) -> None:
        if port_listening(self.args.devtools_port):
            raise SystemExit(f"CDP 固定端口 {self.args.devtools_port} 已被占用，请先核实占用者")
        self.paths.logs.mkdir(parents=True, exist_ok=True)
        log_file = open(self.paths.logs / "dev-daemon.log", "ab")
        self.daemon = subprocess.Popen(
            [str(self.paths.gui), "--tray"],
            cwd=REPO,
            env=self.daemon_env(),
            stdout=log_file,
            stderr=log_file,
        )
        log_file.close()
        self.write_state()
        deadline = time.time() + 45
        while time.time() < deadline:
            if self.daemon.poll() is not None:
                raise SystemExit(f"沙箱守护进程退出，退出码 {self.daemon.returncode}，日志：{self.paths.logs / 'dev-daemon.log'}")
            try:
                if self.cli("__sandbox-ping", timeout=5).returncode == 0:
                    break
            except subprocess.TimeoutExpired:
                pass
            time.sleep(0.3)
        else:
            raise SystemExit("沙箱守护进程 45 秒内未响应 ping")
        last = ""
        while time.time() < deadline + 15:
            res = self.cli("__sandbox-show-window", timeout=10)
            if res.returncode == 0:
                log(f"沙箱窗口已显示（PID {self.daemon.pid}，CDP 127.0.0.1:{self.args.devtools_port}）")
                return
            last = (res.stdout + res.stderr).strip()
            time.sleep(0.3)
        log(f"窗口显示未生效：{last}")

    def stop_daemon(self) -> None:
        if not self.daemon:
            return
        if self.daemon.poll() is None:
            kill_tree(self.daemon.pid)
            try:
                self.daemon.wait(timeout=10)
            except subprocess.TimeoutExpired:
                log(f"沙箱 PID {self.daemon.pid} 10 秒内未退出")
        self.daemon = None
        deadline = time.time() + 10
        while port_listening(self.args.devtools_port) and time.time() < deadline:
            time.sleep(0.2)

    # ---------- 监听 ----------
    def snapshot(self) -> dict[str, float]:
        snap: dict[str, float] = {}
        for top in WATCH_DIRS:
            root = REPO / top
            if not root.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(root):
                rel = Path(dirpath).relative_to(REPO)
                if rel.name == "testdata" or any(rel == s or s in rel.parents for s in WATCH_SKIP):
                    dirnames[:] = []
                    continue
                for name in filenames:
                    # 测试文件与 testdata 不进产物，改动不触发重编重启。
                    if Path(name).suffix in WATCH_SUFFIXES and not name.endswith("_test.go"):
                        full = os.path.join(dirpath, name)
                        try:
                            snap[full] = os.stat(full).st_mtime
                        except OSError:
                            pass
        return snap

    def watch(self) -> None:
        log("监听 Go 改动中，Ctrl+C 退出")
        prev = self.snapshot()
        pending_since = 0.0
        while True:
            time.sleep(0.5)
            if self.vite and self.vite.poll() is not None:
                raise SystemExit(f"vite 意外退出，退出码 {self.vite.returncode}")
            if self.daemon and self.daemon.poll() is not None:
                log(f"沙箱守护进程退出（退出码 {self.daemon.returncode}），等待下次 Go 改动后重启")
                self.daemon = None
            cur = self.snapshot()
            if cur != prev:
                changed = [p for p in set(cur) | set(prev) if cur.get(p) != prev.get(p)]
                prev = cur
                pending_since = time.time()
                log(f"检测到 {len(changed)} 个文件改动：{os.path.relpath(changed[0], REPO)}{' 等' if len(changed) > 1 else ''}")
                continue
            if pending_since and time.time() - pending_since >= self.args.debounce:
                pending_since = 0.0
                if self.build():
                    self.stop_daemon()
                    self.install_stage()
                    self.start_daemon()

    def shutdown(self) -> None:
        log("关闭开发环境")
        self.stop_daemon()
        if self.vite and self.vite.poll() is None:
            kill_tree(self.vite.pid)
        try:
            self.paths.state.unlink()
        except OSError:
            pass

    def run(self) -> None:
        self.paths.bin.mkdir(parents=True, exist_ok=True)
        self.paths.data.mkdir(parents=True, exist_ok=True)
        log(f"数据目录：{self.paths.data}")
        self.reap_stale()
        try:
            self.start_vite()
            self.write_state()
            if not self.build():
                raise SystemExit("首次 Go 编译失败")
            self.install_stage()
            self.start_daemon()
            self.watch()
        except KeyboardInterrupt:
            pass
        finally:
            self.shutdown()


def main() -> None:
    DevSandbox(parse_args()).run()


if __name__ == "__main__":
    main()
