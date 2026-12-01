"""Manage the local Berth Windows acceptance guest and its disk overlays."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[1]
LABEL = "dev.berth.windows-vm"
OWNER = hashlib.sha256(os.path.normcase(str(PROJECT)).encode()).hexdigest()[:12]
IMAGE_KEY = hashlib.sha256((HERE / "Dockerfile").read_bytes() + (HERE / "boot.sh").read_bytes()).hexdigest()[:12]
IMAGE = f"berth-windows-vm:{IMAGE_KEY}"


def docker(*args, capture=True, check=True, **kwargs):
    return subprocess.run(
        ["docker", *args], capture_output=capture, check=check, text=True,
        encoding="utf-8", errors="replace", **kwargs,
    )


def mount(source, target, readonly=False):
    if "," in str(source):
        raise ValueError("Docker 挂载源的路径不能包含英文逗号")
    return f"type=bind,source={source},target={target}" + (",readonly" if readonly else "")


def inspect(name):
    result = docker("container", "inspect", name, check=False)
    if result.returncode:
        if "No such container" in result.stderr or "No such object" in result.stderr:
            return None
        raise ValueError(result.stderr.strip())
    record = json.loads(result.stdout)[0]
    if (record["Config"]["Labels"] or {}).get(LABEL) != OWNER:
        raise ValueError(f"容器不属于当前 Berth 工作区：{name}")
    return record


def qmp(name, command):
    payload = "\n".join(json.dumps({"execute": item}) for item in ("qmp_capabilities", command)) + "\n"
    result = docker("exec", "-i", name, "socat", "-t", "1", "-", "unix-connect:/tmp/qmp.sock",
                    check=False, input=payload)
    if result.returncode:
        return []
    return [json.loads(line) for line in result.stdout.splitlines()]


def status(name, run):
    record = inspect(name)
    if record is None:
        print(json.dumps({"run": run, "state": "stopped"}))
        return
    ports = record["NetworkSettings"]["Ports"] or {}
    vnc = next(iter(ports.get("5900/tcp") or []), {})
    print(json.dumps({
        "run": run, "container": name, "id": record["Id"], "state": record["State"]["Status"],
        "accelerator": record["Config"]["Cmd"][1], "vnc": vnc,
    }))


def evidence(run, root):
    log = root / "runs" / run / "guest-serial.log"
    if not log.is_file():
        raise ValueError(f"还没有客体串口日志：{log}")
    with log.open(encoding="utf-8", errors="replace") as reader:
        for line in reader:
            if not line.startswith("{"):
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(record, dict) and "check" in record:
                print(json.dumps(record))


def stop(name):
    record = inspect(name)
    if record is None:
        return
    container_id = record["Id"]
    if record["State"]["Running"]:
        qmp(container_id, "system_powerdown")
        for _ in range(30):
            current = inspect(container_id)
            if current is None:
                return
            if not current["State"]["Running"]:
                break
            time.sleep(1)
        else:
            docker("stop", "--time", "10", container_id)
    docker("rm", container_id)


def start(args, name, root):
    installing = args.action == "install"
    if inspect(name) is not None:
        raise ValueError(f"{args.run} 已存在，请先查询或停止该实例")
    base = root / "base"
    if not installing and not (base / "sealed").is_file():
        raise ValueError("缺少已封存的基盘，请先执行 install 和 seal")
    if installing and (base / "sealed").exists():
        raise ValueError("当前基盘已封存。重建基盘时请使用新的 BERTH_VM_HOME")
    disk = base if installing else root / "runs" / args.run
    mounts = ["--mount", mount(disk, "/run-disk")]
    if installing:
        iso = args.iso.resolve(strict=True)
        if not iso.is_file():
            raise ValueError("--iso 必须指向 Windows 评估镜像文件")
        mounts += ["--mount", mount(iso, "/installer.iso", True)]
    else:
        mounts += ["--mount", mount(base, "/base", True)]
    if args.media is not None:
        media = args.media.resolve(strict=True)
        if not media.is_dir() or disk.is_relative_to(media) or base.is_relative_to(media):
            raise ValueError("--media 必须是单独的测试文件目录")
        if not installing and not all((media / binary).is_file() for binary in ("berth.exe", "berth.com")):
            raise ValueError("--media 缺少 berth.exe 或 berth.com")
        mounts += ["--mount", mount(media, "/media", True)]

    if docker("image", "inspect", IMAGE, check=False).returncode:
        docker("build", "-t", IMAGE, str(HERE), capture=False)
    kvm = False
    if args.accel != "tcg":
        probe = docker(
            "run", "--rm", "--network", "none", "--device", "/dev/kvm", "--entrypoint", "/bin/sh", IMAGE,
            "-c", "timeout 2 qemu-system-x86_64 -machine q35,accel=kvm -cpu max -nodefaults -display none -S; test $? = 124",
            check=False,
        )
        kvm = probe.returncode == 0
    if args.accel == "kvm" and not kvm:
        raise ValueError("Docker 的 /dev/kvm 不可用")
    device = ["--device", "/dev/kvm"] if kvm else []
    disk.mkdir(parents=True, exist_ok=installing)
    result = docker("run", "-d", "--name", name, "--label", f"{LABEL}={OWNER}", "--init",
                    "-p", "127.0.0.1::5900", *device, *mounts, IMAGE,
                    args.action, "kvm" if kvm else "tcg")
    container_id = result.stdout.strip()
    for _ in range(25):
        record = inspect(container_id)
        if record is None:
            raise ValueError(f"实例在启动期间被移除：{args.run}")
        if not record["State"]["Running"]:
            log = docker("logs", container_id)
            raise ValueError(f"虚拟机启动失败\n{log.stdout}{log.stderr}")
        if any(reply.get("return", {}).get("running") for reply in qmp(container_id, "query-status")):
            status(name, args.run)
            return
        time.sleep(1)
    raise ValueError(f"虚拟机尚未响应 QMP，可用 status 查询或 stop 停止：{args.run}")


def seal(name, root):
    record = inspect(name)
    if record is None or record["State"]["Running"] or record["State"]["ExitCode"] != 0:
        raise ValueError("先在 Windows 客体内正常关机，再封存基盘")
    base = root / "base"
    if not all((base / item).exists() for item in ("system.qcow2", "uefi.fd", "tpm")):
        raise ValueError("基盘文件不完整")
    (base / "sealed").touch(exist_ok=True)
    docker("rm", record["Id"])


def run_id(value):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,31}", value):
        raise argparse.ArgumentTypeError("实例名称须为 1–32 位小写字母、数字或连字符")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    install = commands.add_parser("install")
    install.add_argument("--iso", required=True, type=Path)
    install.add_argument("--media", type=Path)
    start_run = commands.add_parser("start")
    start_run.add_argument("run", type=run_id)
    start_run.add_argument("--media", required=True, type=Path)
    for command in (install, start_run):
        command.add_argument("--accel", choices=("auto", "kvm", "tcg"), default="auto")
    commands.add_parser("seal")
    for action in ("status", "stop", "evidence"):
        commands.add_parser(action).add_argument("run", type=run_id)
    args = parser.parse_args()
    if args.action == "start" and args.run == "base":
        parser.error("base 保留给基盘")
    if args.action in ("install", "seal"):
        args.run = "base"
    name = f"berth-windows-{OWNER}-{args.run}"
    try:
        default = Path(os.environ.get("LOCALAPPDATA", tempfile.gettempdir()))
        root = Path(os.environ.get("BERTH_VM_HOME", default / "dev-cache" / "berth-windows-vm")).resolve()
        if root.is_relative_to(PROJECT):
            raise ValueError("虚拟机数据目录必须在 Berth 工作区之外")
        if args.action == "status":
            status(name, args.run)
        elif args.action == "evidence":
            evidence(args.run, root)
        elif args.action == "stop":
            stop(name)
        elif args.action == "seal":
            seal(name, root)
        else:
            start(args, name, root)
    except subprocess.CalledProcessError as error:
        print(error.stderr or str(error), file=sys.stderr)
        return 1
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
